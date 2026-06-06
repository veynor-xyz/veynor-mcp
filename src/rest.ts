/**
 * rest.ts — Veynor REST API v1
 *
 * Mounts at /v1 in index.ts:  app.use("/v1", createRestRouter())
 *
 * Auth:    X-API-Key: <key>  or  Authorization: Bearer <key>
 * Credits: same system as MCP — deducted per call, tier-based limits
 *
 * Endpoints:
 *   GET /v1/whale-trades          → get_whale_feed    (2 credits)
 *   GET /v1/markets/top           → get_top_markets   (1 credit)
 *   GET /v1/markets/search        → search_markets    (1 credit)
 *   GET /v1/markets/:platform/:id → get_market        (1 credit)
 *   GET /v1/signals               → get_alpha_signals (3 credits)
 *   GET /v1/usage                 → get_usage         (free)
 */

import { Router, type Request, type Response, type NextFunction } from "express";
import { readFile } from "fs/promises";
import path from "path";
import {
  validateKey,
  checkRateLimit,
  deductCredits,
  getKeyStats,
  AuthError,
} from "./auth.js";
import { TOOL_MAP } from "./tools.js";
import {
  storeKalshiCreds,
  deleteKalshiCreds,
  hasKalshiCreds,
} from "./db.js";

const DATA_DIR   = path.dirname(
  process.env.WIDE_SPREADS_PATH ?? "/home/ec2-user/polshi-app/data/wide_spreads.json"
);
const HISTORY_PATH = path.join(DATA_DIR, "price_history.json");

// ── Auth middleware ────────────────────────────────────────────────────────────

function requireApiKey(req: Request, res: Response, next: NextFunction): void {
  const key =
    (req.headers["x-api-key"] as string | undefined) ??
    (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "") ??
    (req.query.api_key as string | undefined);

  if (!key) {
    res.status(401).json({
      error: "API key required.",
      hint: "Pass your key via X-API-Key header or Authorization: Bearer <key>",
      register: "https://veynor.xyz/agents",
    });
    return;
  }

  try {
    const record = validateKey(key);
    checkRateLimit(key, record.tier);
    res.locals["apiKey"]    = key;
    res.locals["apiTier"]   = record.tier;
    next();
  } catch (e) {
    const status = e instanceof AuthError ? e.status : 401;
    res.status(status).json({ error: e instanceof Error ? e.message : String(e) });
  }
}

// ── Helper: run tool handler, deduct credits, return JSON ─────────────────────

async function runTool(
  toolName: string,
  args: Record<string, unknown>,
  apiKey: string,
  res: Response
): Promise<void> {
  const tool = TOOL_MAP.get(toolName);
  if (!tool) {
    res.status(500).json({ error: `Unknown tool: ${toolName}` });
    return;
  }

  // Inject caller identity so tools can look up per-user credentials.
  // The _api_key field is internal — not exposed in the tool's input schema.
  const enrichedArgs = { ...args, _api_key: apiKey };

  try {
    const raw = await tool.handler(enrichedArgs);
    if (tool.cost > 0) deductCredits(apiKey, tool.cost);
    res.json(JSON.parse(raw));
  } catch (e) {
    console.error(`[REST] Tool "${toolName}" error:`, e);
    res.status(500).json({ error: `Tool error: ${String(e)}` });
  }
}

// ── Router ────────────────────────────────────────────────────────────────────

export function createRestRouter(): Router {
  const router = Router();

  // ── Credential management ─────────────────────────────────────────────────
  //
  // POST   /v1/credentials/kalshi   — register or update Kalshi API credentials
  // GET    /v1/credentials/kalshi   — check whether credentials are registered
  // DELETE /v1/credentials/kalshi   — remove stored credentials
  //
  // The private key is AES-256-GCM encrypted before being written to the DB.
  // The plaintext key is never logged and never returned to the caller.

  router.post("/credentials/kalshi", requireApiKey, (req, res) => {
    const { kalshi_key_id, private_key } = req.body as {
      kalshi_key_id?: string; private_key?: string;
    };
    if (!kalshi_key_id || !private_key) {
      res.status(400).json({ error: "kalshi_key_id and private_key are required." });
      return;
    }
    // Basic sanity check — must look like a PEM key
    const pem = (private_key as string).replace(/\\n/g, "\n");
    if (!pem.includes("PRIVATE KEY")) {
      res.status(400).json({ error: "private_key must be a PEM-encoded RSA private key." });
      return;
    }
    try {
      storeKalshiCreds(res.locals["apiKey"] as string, kalshi_key_id, pem);
      res.json({ success: true, message: "Kalshi credentials stored and encrypted.", kalshi_key_id });
    } catch (e) {
      res.status(500).json({ error: `Failed to store credentials: ${String(e)}` });
    }
  });

  router.get("/credentials/kalshi", requireApiKey, (req, res) => {
    const status = hasKalshiCreds(res.locals["apiKey"] as string);
    res.json(status);
  });

  router.delete("/credentials/kalshi", requireApiKey, (req, res) => {
    deleteKalshiCreds(res.locals["apiKey"] as string);
    res.json({ success: true, message: "Kalshi credentials removed." });
  });

  // ── GET /v1/whale-trades ──────────────────────────────────────────────────
  // Query params: limit, category, platform, min_notional
  router.get("/whale-trades", requireApiKey, async (req, res) => {
    const args: Record<string, unknown> = {};
    if (req.query.limit)        args.limit        = Number(req.query.limit);
    if (req.query.category)     args.category     = String(req.query.category);
    if (req.query.platform)     args.platform     = String(req.query.platform);
    if (req.query.min_notional) args.min_notional = Number(req.query.min_notional);
    await runTool("get_whale_feed", args, res.locals["apiKey"], res);
  });

  // ── GET /v1/markets/top ───────────────────────────────────────────────────
  // Query params: platform, category, limit
  router.get("/markets/top", requireApiKey, async (req, res) => {
    const args: Record<string, unknown> = {};
    if (req.query.platform) args.platform = String(req.query.platform);
    if (req.query.category) args.category = String(req.query.category);
    if (req.query.limit)    args.limit    = Number(req.query.limit);
    await runTool("get_top_markets", args, res.locals["apiKey"], res);
  });

  // ── GET /v1/markets/search ────────────────────────────────────────────────
  // Query params: q (required), platform, limit
  router.get("/markets/search", requireApiKey, async (req, res) => {
    const q = req.query.q as string | undefined;
    if (!q) {
      res.status(400).json({ error: "q query param is required. E.g. ?q=fed+rate" });
      return;
    }
    const args: Record<string, unknown> = { query: q };
    if (req.query.platform) args.platform = String(req.query.platform);
    if (req.query.limit)    args.limit    = Number(req.query.limit);
    await runTool("search_markets", args, res.locals["apiKey"], res);
  });

  // ── GET /v1/markets/topic/:tag ────────────────────────────────────────────
  // Must be registered BEFORE /:platform/:id so Express doesn't match
  // "topic" as a :platform value.
  // Active markets for a topic tag with AI synthesis. 3 credits.
  // :tag = crypto | geopolitics | trump | us_politics | macro | sports
  router.get("/markets/topic/:tag", requireApiKey, async (req, res) => {
    const { tag } = req.params;
    const validTags = ["crypto","geopolitics","trump","us_politics","macro","sports"];
    if (!validTags.includes(tag)) {
      res.status(400).json({ error: `Unknown tag "${tag}". Valid tags: ${validTags.join(", ")}` });
      return;
    }
    const args: Record<string, unknown> = { tag };
    if (req.query.limit) args.limit = Number(req.query.limit);
    await runTool("get_topic_markets", args, res.locals["apiKey"], res);
  });

  // ── GET /v1/markets/:platform/:id/history ─────────────────────────────────
  // Must be registered BEFORE /:platform/:id so Express doesn't swallow "history"
  // as the :id segment.
  router.get("/markets/:platform/:id/history", requireApiKey, async (req, res) => {
    const { platform, id } = req.params;
    if (!["polymarket", "kalshi"].includes(platform)) {
      res.status(400).json({ error: "platform must be 'polymarket' or 'kalshi'" });
      return;
    }
    await runTool("get_price_history", { platform, id }, res.locals["apiKey"], res);
  });

  // ── GET /v1/markets/:platform/:id ─────────────────────────────────────────
  // :platform = polymarket | kalshi
  // :id       = condition ID (Polymarket) or ticker (Kalshi)
  router.get("/markets/:platform/:id", requireApiKey, async (req, res) => {
    const { platform, id } = req.params;
    if (!["polymarket", "kalshi"].includes(platform)) {
      res.status(400).json({ error: "platform must be 'polymarket' or 'kalshi'" });
      return;
    }
    await runTool("get_market", { platform, id }, res.locals["apiKey"], res);
  });

  // ── GET /v1/signals ───────────────────────────────────────────────────────
  // Query params: signal_type (wide_spreads | price_movers | arb_opportunities | all), limit
  router.get("/signals", requireApiKey, async (req, res) => {
    const args: Record<string, unknown> = {};
    if (req.query.signal_type) args.signal_type = String(req.query.signal_type);
    if (req.query.limit)       args.limit       = Number(req.query.limit);
    await runTool("get_alpha_signals", args, res.locals["apiKey"], res);
  });

  // ── GET /v1/usage ─────────────────────────────────────────────────────────
  // Free — returns credit usage for the authenticated key
  router.get("/usage", requireApiKey, (req, res) => {
    try {
      const apiKey = res.locals["apiKey"] as string;
      const stats  = getKeyStats(apiKey);
      res.json({
        summary:           `${stats.tier} plan — ${stats.credits_remaining === -1 ? "unlimited" : stats.credits_remaining} credits remaining this month.`,
        tier:              stats.tier,
        credits_used:      stats.credits_used,
        credits_limit:     stats.credits_limit === -1 ? null : stats.credits_limit,
        credits_remaining: stats.credits_remaining === -1 ? null : stats.credits_remaining,
        total_calls:       stats.total_calls,
        last_used:         stats.last_used,
        tool_costs: {
          whale_trades:     2,
          markets_top:      1,
          markets_search:   1,
          market:           1,
          price_history:    1,
          signals:          3,
          topic_markets:    3,
          pulse:            5,
          intelligence:     5,
          trade_kalshi:     2,
          trade_submit:     2,   // polymarket signed-order relay
          usage:            0,
        },
        upgrade_url: "https://veynor.xyz/agents",
      });
    } catch (e) {
      res.status(401).json({ error: "Invalid or revoked API key." });
    }
  });

  // ── POST /v1/trade/kalshi ─────────────────────────────────────────────────
  // Place a Kalshi order using server-side RSA key credentials.
  // Body: { ticker, action, side?, count, price?, order_type? }
  router.post("/trade/kalshi", requireApiKey, async (req, res) => {
    const { ticker, action, side, count, price, order_type } = req.body as {
      ticker?: string; action?: string; side?: string;
      count?: number;  price?: number; order_type?: string;
    };
    if (!ticker || !action || count == null) {
      res.status(400).json({ error: "ticker, action, and count are required." });
      return;
    }
    await runTool(
      "place_kalshi_order",
      { ticker, action, side: side ?? "YES", count, price, order_type: order_type ?? "limit" },
      res.locals["apiKey"],
      res
    );
  });

  // ── POST /v1/trade/submit ─────────────────────────────────────────────────
  // No-custody signed order relay — forwards a pre-signed EIP-712 order to
  // the Polymarket CLOB with builder attribution. No private keys stored.
  // Body: { order: {...}, signature: "0x...", wallet: "0x...", order_type?: "GTC" }
  router.post("/trade/submit", requireApiKey, async (req, res) => {
    const { order, signature, wallet, order_type } = req.body as {
      order?: unknown; signature?: string; wallet?: string; order_type?: string;
    };
    if (!order || !signature || !wallet) {
      res.status(400).json({ error: "order, signature, and wallet are required." });
      return;
    }
    await runTool(
      "submit_signed_order",
      { order, signature, wallet, order_type: order_type ?? "GTC" },
      res.locals["apiKey"],
      res
    );
  });

  // ── GET /v1/pulse ─────────────────────────────────────────────────────────
  // Synthesized market briefing — wide spreads, movers, spikes, whales, top markets
  // Query params: venue (all|kalshi|polymarket), category (All|Sports|Politics|Other)
  router.get("/pulse", requireApiKey, async (req, res) => {
    const args: Record<string, unknown> = {};
    if (req.query.venue)    args.venue    = String(req.query.venue);
    if (req.query.category) args.category = String(req.query.category);
    await runTool("get_market_pulse", args, res.locals["apiKey"], res);
  });

  // ── GET /v1/intelligence ──────────────────────────────────────────────────
  // Natural-language intelligence query — search + AI synthesis. 5 credits.
  // Query params: q (required)
  //
  // Calls the Next.js SSE intelligence endpoint at localhost:3000, collects
  // all events, and returns a single JSON response with summary + markets.
  router.get("/intelligence", requireApiKey, async (req, res) => {
    const q = (req.query.q as string | undefined)?.trim();
    if (!q) {
      res.status(400).json({ error: "q query param is required. E.g. ?q=what+are+markets+saying+about+Iran" });
      return;
    }
    await runTool("query_intelligence", { query: q }, res.locals["apiKey"] as string, res);
  });

  // ── GET /v1 — API info ────────────────────────────────────────────────────
  router.get("/", (_req, res) => {
    res.json({
      name:    "Veynor REST API",
      version: "1.2.0",
      docs:    "https://github.com/veynor/veynor-python",
      auth:    "X-API-Key: <your_key>  or  Authorization: Bearer <key>",
      register: "https://veynor.xyz/agents",
      endpoints: [
        { method: "GET",    path: "/v1/whale-trades",                    credits: 2, params: "limit, category, platform, min_notional" },
        { method: "GET",    path: "/v1/markets/top",                     credits: 1, params: "platform, category, limit" },
        { method: "GET",    path: "/v1/markets/search",                  credits: 1, params: "q (required), platform, limit" },
        { method: "GET",    path: "/v1/markets/:platform/:id",           credits: 1, params: "platform = polymarket|kalshi" },
        { method: "GET",    path: "/v1/markets/:platform/:id/history",   credits: 1, params: "rolling ~1h price history (60s snapshots)" },
        { method: "GET",    path: "/v1/signals",                         credits: 3, params: "signal_type, limit" },
        { method: "POST",   path: "/v1/credentials/kalshi",              credits: 0, params: "kalshi_key_id, private_key — register Kalshi credentials (encrypted at rest)" },
        { method: "GET",    path: "/v1/credentials/kalshi",              credits: 0, params: "check if Kalshi credentials are registered" },
        { method: "DELETE", path: "/v1/credentials/kalshi",              credits: 0, params: "remove stored Kalshi credentials" },
        { method: "POST",   path: "/v1/trade/kalshi",                    credits: 2, params: "ticker, action, side, count, price — trades on your own Kalshi account" },
        { method: "POST",   path: "/v1/trade/submit",                    credits: 2, params: "order, signature, wallet — Polymarket no-custody relay" },
        { method: "GET",    path: "/v1/pulse",                           credits: 5, params: "venue (all|kalshi|polymarket), category — full market briefing with AI narrative" },
        { method: "GET",    path: "/v1/intelligence",                    credits: 5, params: "q (required) — natural-language query with AI synthesis" },
        { method: "GET",    path: "/v1/usage",                           credits: 0, params: "" },
      ],
    });
  });

  return router;
}
