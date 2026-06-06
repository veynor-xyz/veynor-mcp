/**
 * Veynor MCP Server — hardened for production
 *
 * Transport:  HTTP + SSE  (remote agents connect from anywhere)
 * Port:       3001         (Next.js app runs on 3000)
 *
 * Public endpoints (no auth):
 *   GET  /                      — server info
 *   GET  /health                — uptime + active sessions
 *   POST /keys/register         — self-serve key registration (rate-limited: 5/hr/IP)
 *
 * MCP endpoints (api_key required):
 *   GET  /sse?api_key=<key>     — open SSE stream (max 3 concurrent per key)
 *   POST /messages?sessionId=   — send tool calls
 *
 * Stripe endpoints:
 *   GET  /stripe/plans          — available plans
 *   POST /stripe/checkout       — create checkout session
 *   POST /stripe/webhook        — Stripe event webhook (raw body)
 *
 * Admin endpoints (x-admin-secret header + localhost only):
 *   GET    /admin/keys          — list all keys + usage
 *   POST   /admin/keys          — create key manually
 *   DELETE /admin/keys/:key     — revoke a key
 *   PATCH  /admin/keys/:key     — update tier
 *   GET    /admin/sessions      — live session list
 *
 * Security hardening applied:
 *   - Admin routes: localhost-only (127.0.0.1 / ::1)
 *   - Registration: 5 req/hr/IP rate limit (express-rate-limit)
 *   - Per-key sliding window rate limit (10/60/200 req/min by tier)
 *   - SSE sessions capped at MAX_SESSIONS_PER_KEY per API key
 *   - SSE keepalive ping every 30s (prevents Cloudflare 100s timeout)
 *   - Stale session sweep every 5 minutes
 *   - trust proxy for Cloudflare IP pass-through
 */

import express from "express";
import rateLimit from "express-rate-limit";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import {
  validateKey,
  checkRateLimit,
  deductCredits,
  createKey,
  revokeKey,
  upgradeTier,
  listKeys,
  getKeyStats,
  AuthError,
  type Tier,
} from "./auth.js";
import { TOOLS, TOOL_MAP } from "./tools.js";
import { createStripeRouter } from "./stripe.js";
import { createRestRouter } from "./rest.js";
import { notifyNewSignup } from "./notify.js";

// ── Config ────────────────────────────────────────────────────────────────────

const PORT             = Number(process.env.MCP_PORT ?? 3001);
const ADMIN_SECRET     = process.env.MCP_ADMIN_SECRET ?? "change-me-in-production";
const MAX_SESSIONS_PER_KEY = 3;
const KEEPALIVE_MS         = 30_000;  // 30 s — beats Cloudflare's 100 s idle timeout
const SESSION_SWEEP_MS     = 5 * 60_000; // sweep stale sessions every 5 min

if (ADMIN_SECRET === "change-me-in-production") {
  console.warn("[MCP] ⚠️  Set MCP_ADMIN_SECRET in .env before going live.");
}

// ── Session store ─────────────────────────────────────────────────────────────

interface Session {
  apiKey:    string;
  transport: SSEServerTransport;
  server:    Server;
  res:       express.Response;
  connectedAt: number;
}

const sessions = new Map<string, Session>();

// Sweep dead sessions (connections that closed without triggering 'close' event)
setInterval(() => {
  for (const [id, session] of sessions.entries()) {
    if (session.res.writableEnded || session.res.destroyed) {
      sessions.delete(id);
      console.log(`[MCP] Swept stale session=${id}`);
    }
  }
}, SESSION_SWEEP_MS).unref();

// ── MCP server factory ────────────────────────────────────────────────────────

function createMcpServer(apiKey: string): Server {
  const server = new Server(
    { name: "veynor-mcp", version: "0.2.0" },
    { capabilities: { tools: {} } }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOLS.map(t => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args = {} } = request.params;

    const tool = TOOL_MAP.get(name);
    if (!tool) {
      return { content: [{ type: "text" as const, text: JSON.stringify({ error: `Unknown tool: ${name}` }) }], isError: true };
    }

    // get_usage is always free — inject live stats, skip credit/rate checks
    if (name === "get_usage") {
      try {
        const stats = getKeyStats(apiKey);
        return {
          content: [{
            type: "text" as const,
            text: JSON.stringify({
              summary: `${stats.tier} plan — ${stats.credits_remaining === -1 ? "unlimited" : stats.credits_remaining} credits remaining this month.`,
              tier:               stats.tier,
              credits_used:       stats.credits_used,
              credits_limit:      stats.credits_limit === -1 ? null : stats.credits_limit,
              credits_remaining:  stats.credits_remaining === -1 ? null : stats.credits_remaining,
              total_calls:        stats.total_calls,
              last_used:          stats.last_used,
              tool_costs: { get_whale_feed: 2, get_top_markets: 1, get_market: 1, get_alpha_signals: 3, search_markets: 1, get_topic_markets: 3, get_market_pulse: 5, query_intelligence: 5, place_kalshi_order: 2, submit_signed_order: 2, get_usage: 0 },
              upgrade_url: "https://veynor.xyz/agents",
            }, null, 2),
          }],
        };
      } catch (e) {
        return { content: [{ type: "text" as const, text: String(e) }], isError: true };
      }
    }

    // Validate key + credits
    let keyRecord;
    try {
      keyRecord = validateKey(apiKey);
    } catch (e) {
      const msg = e instanceof AuthError ? e.message : String(e);
      return { content: [{ type: "text" as const, text: JSON.stringify({ error: msg }) }], isError: true };
    }

    // Per-key request rate limit
    try {
      checkRateLimit(apiKey, keyRecord.tier);
    } catch (e) {
      const msg = e instanceof AuthError ? e.message : String(e);
      return { content: [{ type: "text" as const, text: JSON.stringify({ error: msg }) }], isError: true };
    }

    // Execute tool
    try {
      const result = await tool.handler(args as Record<string, unknown>);
      if (tool.cost > 0) deductCredits(apiKey, tool.cost);
      return { content: [{ type: "text" as const, text: result }] };
    } catch (e) {
      console.error(`[MCP] Tool "${name}" error:`, e);
      return {
        content: [{ type: "text" as const, text: JSON.stringify({ error: `Tool error: ${String(e)}` }) }],
        isError: true,
      };
    }
  });

  return server;
}

// ── Express app ───────────────────────────────────────────────────────────────

const app = express();

// Trust Cloudflare / reverse proxy for real IP (needed for rate limiting)
app.set("trust proxy", 1);

// Stripe webhook needs raw body — mount BEFORE express.json()
app.use("/stripe/webhook", express.raw({ type: "application/json" }));

// JSON for everything else
app.use(express.json());

// Stripe routes
app.use("/stripe", createStripeRouter());

// REST API v1
app.use("/v1", createRestRouter());

// CORS — allow browser and remote MCP clients
app.use((_req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, x-admin-secret");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, PATCH, OPTIONS");
  next();
});
app.options("*", (_req, res) => res.sendStatus(204));

// ── Middleware: admin localhost guard ─────────────────────────────────────────

function requireLocalhost(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction
): void {
  const ip = req.ip ?? req.socket.remoteAddress ?? "";
  const isLocal = ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";
  if (!isLocal) {
    res.status(403).json({ error: "Admin endpoints are only accessible from localhost." });
    return;
  }
  next();
}

function requireAdmin(req: express.Request, res: express.Response): boolean {
  const secret =
    (req.headers["x-admin-secret"] as string | undefined) ??
    (req.query.secret as string | undefined);
  if (secret !== ADMIN_SECRET) {
    res.status(403).json({ error: "Forbidden. Provide x-admin-secret header." });
    return false;
  }
  return true;
}

// All admin routes: localhost + secret
app.use("/admin", requireLocalhost);

// ── Public: server info ───────────────────────────────────────────────────────

app.get("/", (_req, res) => {
  res.json({
    name: "Veynor MCP Server",
    version: "0.2.0",
    description: "Prediction market intelligence for AI agents.",
    docs: "https://veynor.xyz/agents",
    register: "POST /keys/register  { email, name }",
    connect:  "GET  /sse?api_key=<your_key>",
    tools: TOOLS.map(t => ({ name: t.name, cost: `${t.cost} credit${t.cost !== 1 ? "s" : ""}` })),
  });
});

// ── Public: health check ──────────────────────────────────────────────────────

app.get("/health", (_req, res) => {
  res.json({
    status:          "ok",
    uptime_seconds:  Math.round(process.uptime()),
    active_sessions: sessions.size,
    total_keys:      listKeys().length,
  });
});

// ── Public: key usage lookup ──────────────────────────────────────────────────

app.get("/keys/usage", (req, res) => {
  const apiKey = req.query.api_key as string | undefined;
  if (!apiKey) {
    res.status(400).json({ error: "api_key query param is required." });
    return;
  }
  try {
    const stats = getKeyStats(apiKey);
    res.json(stats);
  } catch {
    res.status(401).json({ error: "Invalid or revoked API key." });
  }
});

// ── Public: self-serve key registration (rate limited) ────────────────────────

const registrationLimiter = rateLimit({
  windowMs:       60 * 60 * 1_000, // 1 hour
  max:            5,                // 5 registrations per IP per hour
  standardHeaders: true,
  legacyHeaders:  false,
  message:        { error: "Too many registration attempts from this IP. Try again in an hour." },
});

app.post("/keys/register", registrationLimiter, (req, res) => {
  const { email, name } = req.body as { email?: string; name?: string };

  if (!email || !email.includes("@")) {
    res.status(400).json({ error: "Valid email is required." });
    return;
  }

  const existing = listKeys().find(k => k.email === email && k.active);
  if (existing) {
    res.status(409).json({
      error: "An active key already exists for this email.",
      hint: "Check your original registration email, or contact hello@veynor.xyz.",
      tier: existing.tier,
      created_at: existing.created_at,
    });
    return;
  }

  const key = createKey(email, "free", name);
  console.log(`[MCP] New registration: email=${email} key=${key.key.slice(0, 20)}...`);
  notifyNewSignup(email, name, "free").catch(() => {});

  res.status(201).json({
    key: key.key,
    email: key.email,
    name: key.name,
    tier: "free",
    credits_per_month: 100,
    tools_available: TOOLS.length,
    connect_url: `https://mcp.veynor.xyz/sse?api_key=${key.key}`,
    message: "Welcome to Veynor MCP! Store your key safely — it won't be shown again.",
    quickstart: {
      claude_desktop: {
        config_path: "~/Library/Application Support/Claude/claude_desktop_config.json",
        config: {
          mcpServers: {
            veynor: { url: `https://mcp.veynor.xyz/sse?api_key=${key.key}` },
          },
        },
      },
    },
  });
});

// ── MCP: SSE connection ───────────────────────────────────────────────────────

app.get("/sse", async (req, res) => {
  const apiKey =
    (req.query.api_key as string | undefined) ??
    (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");

  // Validate before opening the stream
  try {
    validateKey(apiKey);
  } catch (e) {
    const status = e instanceof AuthError ? e.status : 401;
    res.status(status).json({ error: e instanceof Error ? e.message : String(e) });
    return;
  }

  // Cap concurrent sessions per key
  const activeSessions = Array.from(sessions.values()).filter(s => s.apiKey === apiKey).length;
  if (activeSessions >= MAX_SESSIONS_PER_KEY) {
    res.status(429).json({
      error: `Max ${MAX_SESSIONS_PER_KEY} concurrent sessions reached for this key. Disconnect an existing session first.`,
    });
    return;
  }

  const transport = new SSEServerTransport("/messages", res);
  const sessionId = transport.sessionId;
  const server    = createMcpServer(apiKey);

  sessions.set(sessionId, { apiKey, transport, server, res, connectedAt: Date.now() });
  console.log(`[MCP] Connected    session=${sessionId}  key=${apiKey.slice(0, 20)}...  active=${sessions.size}`);

  // Keepalive ping — prevents Cloudflare and load balancers from killing idle SSE connections
  const keepalive = setInterval(() => {
    try {
      if (!res.writableEnded) res.write(": ping\n\n");
    } catch {
      clearInterval(keepalive);
    }
  }, KEEPALIVE_MS);

  res.on("close", () => {
    clearInterval(keepalive);
    sessions.delete(sessionId);
    console.log(`[MCP] Disconnected session=${sessionId}  active=${sessions.size}`);
  });

  await server.connect(transport);
});

// ── MCP: message handler ──────────────────────────────────────────────────────

app.post("/messages", async (req, res) => {
  const sessionId = req.query.sessionId as string;
  const session   = sessions.get(sessionId);

  if (!session) {
    res.status(404).json({
      error: "Session not found.",
      hint: "Connect first via GET /sse?api_key=<your_key>",
    });
    return;
  }

  // Pass req.body explicitly — express.json() already consumed the stream,
  // so the SDK must use the pre-parsed body instead of re-reading the request.
  await session.transport.handlePostMessage(req, res, req.body);
});

// ── Admin: key management ─────────────────────────────────────────────────────

app.get("/admin/keys", (req, res) => {
  if (!requireAdmin(req, res)) return;
  const keys   = listKeys();
  const active = keys.filter(k => k.active).length;
  res.json({
    total: keys.length,
    active,
    keys: keys.map(k => ({
      key:          k.key,
      email:        k.email,
      name:         k.name,
      tier:         k.tier,
      active:       k.active,
      credits_used: k.credits_used,
      total_calls:  k.total_calls,
      created_at:   k.created_at,
      last_used:    k.last_used,
    })),
  });
});

app.post("/admin/keys", (req, res) => {
  if (!requireAdmin(req, res)) return;
  const { email, tier = "free", name } = req.body as { email?: string; tier?: Tier; name?: string };
  if (!email) { res.status(400).json({ error: "email is required" }); return; }
  const key = createKey(email, tier, name);
  console.log(`[MCP] Admin created key: email=${email} tier=${tier} key=${key.key}`);
  res.status(201).json({ ...key, message: "Store this key safely — not shown again." });
});

app.delete("/admin/keys/:key", (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    revokeKey(req.params.key);
    console.log(`[MCP] Admin revoked key: ${req.params.key}`);
    res.json({ revoked: req.params.key });
  } catch (e) {
    res.status(404).json({ error: String(e) });
  }
});

app.patch("/admin/keys/:key", (req, res) => {
  if (!requireAdmin(req, res)) return;
  const { tier } = req.body as { tier?: Tier };
  if (!tier) { res.status(400).json({ error: "tier is required" }); return; }

  const validTiers: Tier[] = ["free", "advanced", "pro", "internal"];
  if (!validTiers.includes(tier)) {
    res.status(400).json({ error: `Invalid tier. Choose: ${validTiers.join(", ")}` });
    return;
  }

  try {
    upgradeTier(req.params.key, tier);
    res.json({ key: req.params.key, tier, updated: true });
  } catch (e) {
    res.status(404).json({ error: String(e) });
  }
});

app.get("/admin/sessions", (req, res) => {
  if (!requireAdmin(req, res)) return;
  const data = Array.from(sessions.entries()).map(([id, s]) => ({
    sessionId:    id,
    key:          s.apiKey.slice(0, 20) + "...",
    connectedAt:  new Date(s.connectedAt).toISOString(),
    ageSeconds:   Math.round((Date.now() - s.connectedAt) / 1_000),
  }));
  res.json({ active_sessions: data.length, sessions: data });
});

// ── Start ─────────────────────────────────────────────────────────────────────

app.listen(PORT, () => {
  console.log(`\n[MCP] Veynor MCP Server v0.2.0`);
  console.log(`[MCP] Port:         ${PORT}`);
  console.log(`[MCP] Register:     POST http://localhost:${PORT}/keys/register`);
  console.log(`[MCP] Connect:      GET  http://localhost:${PORT}/sse?api_key=<key>`);
  console.log(`[MCP] Health:       GET  http://localhost:${PORT}/health`);
  console.log(`[MCP] Admin:        GET  http://localhost:${PORT}/admin/keys  (localhost only)`);
  console.log(`[MCP] Tools loaded: ${TOOLS.length}`);
  console.log(`[MCP] Session cap:  ${MAX_SESSIONS_PER_KEY} per key`);
  console.log(`[MCP] Keepalive:    ${KEEPALIVE_MS / 1_000}s\n`);
});
