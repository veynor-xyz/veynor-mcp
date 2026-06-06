/**
 * auth.ts — API key management, credit tracking, and rate limiting
 *
 * Storage:     SQLite via src/db.ts  (WAL mode, prepared statements)
 * Key format:  vey_sk_<32 hex chars>
 *
 * Credit model (monthly, resets 1st of month UTC):
 *   free:     100  credits / month
 *   advanced: 2,000  credits / month  ($29)
 *   pro:      10,000 credits / month  ($89)
 *   internal: unlimited
 *
 * Rate limits (per API key, sliding 1-minute window, in-memory):
 *   free:     10  req / min
 *   advanced: 60  req / min
 *   pro:      200 req / min
 *   internal: unlimited
 */

import { randomBytes } from "crypto";
import { stmts } from "./db.js";

// ── Types ─────────────────────────────────────────────────────────────────────

export type Tier = "free" | "advanced" | "pro" | "internal";

export interface ApiKey {
  key: string;
  email: string;
  name?: string;
  tier: Tier;
  active: boolean;
  credits_used: number;
  credits_reset_month: string; // "YYYY-MM"
  total_calls: number;
  created_at: string;
  last_used: string | null;
}

// ── Limits ────────────────────────────────────────────────────────────────────

const CREDIT_LIMITS: Record<Tier, number> = {
  free:     100,
  advanced: 2_000,
  pro:      10_000,
  internal: Infinity,
};

// Requests per 60-second sliding window per API key
const RATE_LIMITS: Record<Tier, number> = {
  free:     10,
  advanced: 60,
  pro:      200,
  internal: Infinity,
};

// ── In-memory rate limiter (sliding window) ───────────────────────────────────
// Stores timestamps of recent requests per key.
// Cleaned up every 5 minutes to prevent unbounded growth.

const _requestLog = new Map<string, number[]>();

setInterval(() => {
  const cutoff = Date.now() - 60_000;
  for (const [key, timestamps] of _requestLog.entries()) {
    const trimmed = timestamps.filter(t => t > cutoff);
    if (trimmed.length === 0) _requestLog.delete(key);
    else _requestLog.set(key, trimmed);
  }
}, 5 * 60_000).unref(); // .unref() so this doesn't keep the process alive

// ── Helpers ───────────────────────────────────────────────────────────────────

function currentMonth(): string {
  const now = new Date();
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
}

function rowToApiKey(row: Record<string, unknown>): ApiKey {
  return {
    key:                 row.key as string,
    email:               row.email as string,
    name:                (row.name as string | null) ?? undefined,
    tier:                row.tier as Tier,
    active:              Boolean(row.active),
    credits_used:        row.credits_used as number,
    credits_reset_month: row.credits_reset_month as string,
    total_calls:         row.total_calls as number,
    created_at:          row.created_at as string,
    last_used:           (row.last_used as string | null) ?? null,
  };
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Create a new API key and persist it to SQLite.
 * Returns the full key record — store the key safely, it isn't shown again.
 */
export function createKey(email: string, tier: Tier = "free", name?: string): ApiKey {
  const raw = randomBytes(16).toString("hex");
  const key = `vey_sk_${raw}`;

  const record: ApiKey = {
    key,
    email,
    name,
    tier,
    active: true,
    credits_used: 0,
    credits_reset_month: currentMonth(),
    total_calls: 0,
    created_at: new Date().toISOString(),
    last_used: null,
  };

  stmts.insert.run({
    ...record,
    active: 1,
    name: name ?? null,
  });

  return record;
}

/**
 * Validate a key: checks existence, active status, monthly credit limit.
 * Resets credits automatically if a new month has started.
 * Does NOT deduct credits or check rate limits — call those separately.
 * Throws AuthError on any failure.
 */
export function validateKey(key: string): ApiKey {
  if (!key || !key.startsWith("vey_sk_")) {
    throw new AuthError("Invalid API key format. Keys start with vey_sk_", 401);
  }

  const row = stmts.getByKey.get(key) as Record<string, unknown> | undefined;
  if (!row) throw new AuthError("API key not found.", 401);
  if (!row.active) throw new AuthError("API key has been revoked.", 403);

  // Monthly credit reset
  const month = currentMonth();
  if (row.credits_reset_month !== month) {
    stmts.resetCredits.run(month, key);
    row.credits_used = 0;
    row.credits_reset_month = month;
  }

  const record = rowToApiKey(row);
  const limit = CREDIT_LIMITS[record.tier];

  if (record.credits_used >= limit) {
    const hint = record.tier === "free" || record.tier === "advanced"
      ? " Upgrade at https://veynor.xyz/pricing"
      : "";
    throw new AuthError(
      `Monthly credit limit reached (${limit} credits/mo on ${record.tier} plan).${hint}`,
      429
    );
  }

  return record;
}

/**
 * Check the per-minute rate limit for a key.
 * Call this AFTER validateKey() — requires the tier from the validated record.
 * Throws AuthError(429) if the key has exceeded its per-minute request quota.
 */
export function checkRateLimit(key: string, tier: Tier): void {
  const limit = RATE_LIMITS[tier];
  if (!isFinite(limit)) return; // internal tier — unlimited

  const now = Date.now();
  const windowStart = now - 60_000;
  const timestamps = (_requestLog.get(key) ?? []).filter(t => t > windowStart);

  if (timestamps.length >= limit) {
    throw new AuthError(
      `Rate limit exceeded: ${limit} requests/min on ${tier} plan. Retry in a few seconds.`,
      429
    );
  }

  timestamps.push(now);
  _requestLog.set(key, timestamps);
}

/**
 * Deduct credits after a successful tool call and update usage stats.
 */
export function deductCredits(key: string, cost: number): void {
  stmts.deduct.run(cost, new Date().toISOString(), key);
}

/**
 * Revoke a key (soft delete — kept for audit).
 */
export function revokeKey(key: string): void {
  const row = stmts.getByKey.get(key);
  if (!row) throw new Error(`Key not found: ${key}`);
  stmts.revoke.run(key);
}

/**
 * Upgrade or change a key's tier (called by Stripe webhook).
 */
export function upgradeTier(key: string, tier: Tier): void {
  const row = stmts.getByKey.get(key);
  if (!row) throw new Error(`Key not found: ${key}`);
  stmts.setTier.run(tier, key);
}

/**
 * Find an active key by email (used by Stripe checkout flow).
 */
export function findKeyByEmail(email: string): ApiKey | undefined {
  const row = stmts.getByEmail.get(email) as Record<string, unknown> | undefined;
  return row ? rowToApiKey(row) : undefined;
}

/**
 * List all keys — admin use only.
 */
export function listKeys(): ApiKey[] {
  return (stmts.listAll.all() as Record<string, unknown>[]).map(rowToApiKey);
}

/**
 * Get usage stats for a key — used by get_usage tool.
 */
export function getKeyStats(key: string): {
  tier: Tier;
  credits_used: number;
  credits_limit: number;
  credits_remaining: number;
  total_calls: number;
  last_used: string | null;
} {
  const row = stmts.getByKey.get(key) as Record<string, unknown> | undefined;
  if (!row) throw new AuthError("Key not found", 404);

  const record = rowToApiKey(row);
  const limit = CREDIT_LIMITS[record.tier];

  return {
    tier:               record.tier,
    credits_used:       record.credits_used,
    credits_limit:      limit === Infinity ? -1 : limit,
    credits_remaining:  limit === Infinity ? -1 : Math.max(0, limit - record.credits_used),
    total_calls:        record.total_calls,
    last_used:          record.last_used,
  };
}

// ── Error class ───────────────────────────────────────────────────────────────

export class AuthError extends Error {
  constructor(
    message: string,
    public readonly status: number = 401
  ) {
    super(message);
    this.name = "AuthError";
  }
}
