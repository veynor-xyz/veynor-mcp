/**
 * db.ts — SQLite database layer
 *
 * Replaces the JSON file store in auth.ts.
 * Uses better-sqlite3: synchronous API, but orders of magnitude faster
 * than readFileSync/writeFileSync on a full JSON blob — single-row reads,
 * no full-file parse/stringify, and WAL mode allows concurrent reads.
 *
 * WAL (Write-Ahead Logging): allows readers to proceed concurrently with
 * a writer, which matters when multiple SSE sessions query the DB at once.
 */

import Database from "better-sqlite3";
import { mkdirSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join } from "path";

const __dirname = dirname(fileURLToPath(import.meta.url));
// Use DB_PATH env var if set (recommended for production), otherwise fall back
// to a path relative to the project root so tsx and compiled JS agree.
const DATA_DIR  = process.env.DB_PATH
  ? dirname(process.env.DB_PATH)
  : join(__dirname, "../../data");
const DB_PATH   = process.env.DB_PATH ?? join(DATA_DIR, "veynor.db");

// Ensure the data directory exists before opening the DB
mkdirSync(DATA_DIR, { recursive: true });

const db = new Database(DB_PATH);

// ── Pragmas ───────────────────────────────────────────────────────────────────

db.pragma("journal_mode = WAL");   // concurrent reads during writes
db.pragma("foreign_keys = ON");
db.pragma("synchronous = NORMAL"); // safe with WAL; faster than FULL

// ── Schema ────────────────────────────────────────────────────────────────────

db.exec(`
  CREATE TABLE IF NOT EXISTS api_keys (
    key                 TEXT PRIMARY KEY,
    email               TEXT NOT NULL,
    name                TEXT,
    tier                TEXT NOT NULL DEFAULT 'free',
    active              INTEGER NOT NULL DEFAULT 1,
    credits_used        INTEGER NOT NULL DEFAULT 0,
    credits_reset_month TEXT NOT NULL,
    total_calls         INTEGER NOT NULL DEFAULT 0,
    created_at          TEXT NOT NULL,
    last_used           TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_email  ON api_keys(email);
  CREATE INDEX IF NOT EXISTS idx_active ON api_keys(active);

  -- Per-user exchange credentials (AES-256-GCM encrypted at rest)
  CREATE TABLE IF NOT EXISTS user_credentials (
    api_key       TEXT PRIMARY KEY REFERENCES api_keys(key) ON DELETE CASCADE,
    kalshi_key_id TEXT,
    kalshi_enc    TEXT,   -- base64 AES-GCM ciphertext
    kalshi_iv     TEXT,   -- base64 12-byte IV
    kalshi_tag    TEXT,   -- base64 16-byte auth tag
    updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

// ── Migration: import any existing JSON keys ───────────────────────────────────
// Runs once on first boot after switching to SQLite; safe to run on every boot.

import { existsSync, readFileSync } from "fs";
const JSON_STORE = join(DATA_DIR, "api_keys.json");
if (existsSync(JSON_STORE)) {
  try {
    const raw = JSON.parse(readFileSync(JSON_STORE, "utf-8"));
    const insert = db.prepare(`
      INSERT OR IGNORE INTO api_keys
        (key, email, name, tier, active, credits_used, credits_reset_month, total_calls, created_at, last_used)
      VALUES
        (@key, @email, @name, @tier, @active, @credits_used, @credits_reset_month, @total_calls, @created_at, @last_used)
    `);
    const migrate = db.transaction((rows: object[]) => {
      for (const row of rows) insert.run(row);
    });
    const rows = Object.values(raw).map((k: any) => ({
      key:                 k.key,
      email:               k.email,
      name:                k.name ?? null,
      tier:                k.tier ?? "free",
      active:              k.active ? 1 : 0,
      credits_used:        k.credits_used ?? 0,
      credits_reset_month: k.credits_reset_month ?? "",
      total_calls:         k.total_calls ?? 0,
      created_at:          k.created_at ?? new Date().toISOString(),
      last_used:           k.last_used ?? null,
    }));
    migrate(rows);
    console.log(`[DB] Migrated ${rows.length} keys from api_keys.json → veynor.db`);
    // Rename the old file so migration only runs once
    import("fs").then(({ renameSync }) =>
      renameSync(JSON_STORE, JSON_STORE + ".migrated")
    );
  } catch (e) {
    console.warn("[DB] JSON migration failed (non-fatal):", e);
  }
}

// ── Prepared statements (compiled once, reused on every call) ─────────────────

export const stmts = {
  getByKey: db.prepare<[string]>(
    "SELECT * FROM api_keys WHERE key = ?"
  ),

  getByEmail: db.prepare<[string]>(
    "SELECT * FROM api_keys WHERE email = ? AND active = 1 LIMIT 1"
  ),

  insert: db.prepare(`
    INSERT INTO api_keys
      (key, email, name, tier, active, credits_used, credits_reset_month, total_calls, created_at, last_used)
    VALUES
      (@key, @email, @name, @tier, @active, @credits_used, @credits_reset_month, @total_calls, @created_at, @last_used)
  `),

  resetCredits: db.prepare(
    "UPDATE api_keys SET credits_used = 0, credits_reset_month = ? WHERE key = ?"
  ),

  deduct: db.prepare(
    "UPDATE api_keys SET credits_used = credits_used + ?, total_calls = total_calls + 1, last_used = ? WHERE key = ?"
  ),

  revoke: db.prepare(
    "UPDATE api_keys SET active = 0 WHERE key = ?"
  ),

  setTier: db.prepare(
    "UPDATE api_keys SET tier = ? WHERE key = ?"
  ),

  listAll: db.prepare(
    "SELECT * FROM api_keys ORDER BY created_at DESC"
  ),
};

export default db;

// ── Credential encryption ─────────────────────────────────────────────────────
// Server-side AES-256-GCM.  Set CREDENTIAL_ENCRYPTION_KEY to a 64-char hex string.
// Generate one with: node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"

import crypto from "crypto";

function _encKey(): Buffer {
  const raw = process.env.CREDENTIAL_ENCRYPTION_KEY ?? "";
  if (raw.length !== 64) {
    throw new Error(
      "CREDENTIAL_ENCRYPTION_KEY must be a 64-char hex string (32 bytes). " +
      "Generate: node -e \"console.log(require('crypto').randomBytes(32).toString('hex'))\""
    );
  }
  return Buffer.from(raw, "hex");
}

function encryptPem(pem: string): { enc: string; iv: string; tag: string } {
  const key = _encKey();
  const iv  = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const enc  = Buffer.concat([cipher.update(pem, "utf8"), cipher.final()]);
  const tag  = cipher.getAuthTag();
  return {
    enc: enc.toString("base64"),
    iv:  iv.toString("base64"),
    tag: tag.toString("base64"),
  };
}

function decryptPem(enc: string, iv: string, tag: string): string {
  const key     = _encKey();
  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    key,
    Buffer.from(iv, "base64")
  );
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  return decipher.update(Buffer.from(enc, "base64")) + decipher.final("utf8");
}

// ── Credential statements ─────────────────────────────────────────────────────

const credStmts = {
  upsert: db.prepare(`
    INSERT INTO user_credentials (api_key, kalshi_key_id, kalshi_enc, kalshi_iv, kalshi_tag, updated_at)
    VALUES (@api_key, @kalshi_key_id, @kalshi_enc, @kalshi_iv, @kalshi_tag, datetime('now'))
    ON CONFLICT(api_key) DO UPDATE SET
      kalshi_key_id = excluded.kalshi_key_id,
      kalshi_enc    = excluded.kalshi_enc,
      kalshi_iv     = excluded.kalshi_iv,
      kalshi_tag    = excluded.kalshi_tag,
      updated_at    = datetime('now')
  `),
  get:    db.prepare("SELECT * FROM user_credentials WHERE api_key = ?"),
  delete: db.prepare("DELETE FROM user_credentials WHERE api_key = ?"),
};

export interface KalshiCreds {
  keyId:      string;
  privateKey: string;   // decrypted PEM text
}

export function storeKalshiCreds(apiKey: string, keyId: string, privateKeyPem: string): void {
  const { enc, iv, tag } = encryptPem(privateKeyPem);
  credStmts.upsert.run({ api_key: apiKey, kalshi_key_id: keyId, kalshi_enc: enc, kalshi_iv: iv, kalshi_tag: tag });
}

export function getKalshiCreds(apiKey: string): KalshiCreds | null {
  const row = credStmts.get.get(apiKey) as {
    kalshi_key_id: string; kalshi_enc: string; kalshi_iv: string; kalshi_tag: string;
  } | undefined;
  if (!row?.kalshi_key_id) return null;
  try {
    const pem = decryptPem(row.kalshi_enc, row.kalshi_iv, row.kalshi_tag);
    return { keyId: row.kalshi_key_id, privateKey: pem };
  } catch {
    return null;
  }
}

export function deleteKalshiCreds(apiKey: string): void {
  credStmts.delete.run(apiKey);
}

export function hasKalshiCreds(apiKey: string): { registered: boolean; kalshi_key_id?: string } {
  const row = credStmts.get.get(apiKey) as { kalshi_key_id: string } | undefined;
  if (!row?.kalshi_key_id) return { registered: false };
  return { registered: true, kalshi_key_id: row.kalshi_key_id };
}
