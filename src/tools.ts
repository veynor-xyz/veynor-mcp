/**
 * tools.ts — MCP tool definitions and handlers
 *
 * All handlers return structured JSON strings with three layers:
 *   summary  — one-sentence digest the agent can present directly to a user
 *   data     — typed, numeric fields the agent can compute over
 *   meta     — count, timestamps, filter context
 *
 * This lets agents either surface the summary verbatim or dive into
 * the data for comparisons, averages, and threshold checks — without
 * parsing human-formatted strings.
 *
 * apiFetch retries once on failure (500 ms backoff) so a brief Next.js
 * restart doesn't surface as a tool error to the agent.
 */

import { readFile } from "fs/promises";
import path from "path";
import crypto from "crypto";
import { getKalshiCreds } from "./db.js";

const BASE_URL = process.env.VEYNOR_API_URL ?? "http://localhost:3000";

// Direct file path for all_markets.json — same data dir as Next.js reads from.
// MCP server is on the same machine, so we skip HTTP and read straight from disk.
const DATA_DIR = path.dirname(
  process.env.WIDE_SPREADS_PATH ?? "/home/ec2-user/polshi-app/data/wide_spreads.json"
);
const ALL_MARKETS_PATH  = path.join(DATA_DIR, "all_markets.json");
const HISTORY_PATH      = path.join(DATA_DIR, "price_history.json");
const MOVERS_PATH       = path.join(DATA_DIR, "price_movers.json");
const SPIKES_PATH       = path.join(DATA_DIR, "volume_spikes.json");
const SPREADS_PATH      = path.join(DATA_DIR, "wide_spreads.json");

// ── Builder credentials for Polymarket signed-order relay ─────────────────────
const POLY_BUILDER_KEY        = process.env.POLY_BUILDER_API_KEY  ?? "";
const POLY_BUILDER_SECRET     = process.env.POLY_BUILDER_SECRET   ?? "";
const POLY_BUILDER_PASSPHRASE = process.env.POLY_BUILDER_PASSPHRASE ?? "";
const CLOB_BASE_URL           = "https://clob.polymarket.com";

function buildPolyHmac(secret: string, timestamp: string, method: string, reqPath: string, body = ""): string {
  const message = timestamp + method.toUpperCase() + reqPath + body;
  const key = Buffer.from(secret, "base64");
  return crypto.createHmac("sha256", key).update(message).digest("base64");
}

function polyBuilderHeaders(method: string, reqPath: string, body = ""): Record<string, string> {
  const ts  = String(Math.floor(Date.now() / 1000));
  const sig = buildPolyHmac(POLY_BUILDER_SECRET, ts, method, reqPath, body);
  return {
    "POLY-API-KEY":     POLY_BUILDER_KEY,
    "POLY-SIGNATURE":   sig,
    "POLY-TIMESTAMP":   ts,
    "POLY-PASSPHRASE":  POLY_BUILDER_PASSPHRASE,
    "Content-Type":     "application/json",
  };
}

// ── Types ─────────────────────────────────────────────────────────────────────

export interface Tool {
  name: string;
  description: string;
  inputSchema: object;
  cost: number;
  handler: (args: Record<string, unknown>) => Promise<string>;
}

// ── Fetch with retry ──────────────────────────────────────────────────────────

async function apiFetch(
  path: string,
  params?: Record<string, string>,
  retries = 1,
): Promise<unknown> {
  const url = new URL(`${BASE_URL}${path}`);
  if (params) {
    Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v));
  }

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url.toString(), {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(20_000),
      });
      if (!res.ok) {
        const body = await res.text();
        throw new Error(`API ${res.status}: ${body.slice(0, 200)}`);
      }
      return res.json();
    } catch (e) {
      if (attempt < retries) {
        await new Promise(r => setTimeout(r, 500 * (attempt + 1)));
        continue;
      }
      throw e;
    }
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function fmtUSD(n: number): string {
  if (n >= 1_000_000) return `$${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `$${Math.round(n / 1_000)}K`;
  return `$${Math.round(n)}`;
}

function asISO(ts: unknown): string {
  try {
    if (!ts) return new Date().toISOString();
    const n = Number(ts);
    if (isNaN(n)) return new Date().toISOString();
    const d = new Date(n > 1e12 ? n : n * 1_000);
    if (isNaN(d.getTime())) return new Date().toISOString();
    return d.toISOString();
  } catch {
    return new Date().toISOString();
  }
}

function out(payload: unknown): string {
  return JSON.stringify(payload, null, 2);
}

// ── Tool definitions ──────────────────────────────────────────────────────────

export const TOOLS: Tool[] = [

  // ── 1. Whale Feed ─────────────────────────────────────────────────────────
  {
    name: "get_whale_feed",
    description:
      `Returns recent large trades (≥$8,000 notional) across Polymarket and Kalshi.

WHEN TO USE: User asks about "smart money", "whale activity", "large trades", "who's buying",
"what are big traders doing", or wants to track directional conviction in any market.
WHEN NOT TO USE: For market prices or discovery — use get_top_markets or search_markets instead.

Each trade has: platform, market title, side (YES/NO), price, notional USD, category, timestamp.
Response has a 'summary' field (one sentence, safe to show directly) and a 'trades' array
(iterate for totals, filtering, ranking). Default min_notional is $8,000 — lower it to see more.

EXAMPLE PROMPTS THAT TRIGGER THIS:
- "What are whales buying right now?"
- "Show me the biggest trades in the last hour"
- "Is smart money bullish or bearish on Iran?"
- "Any unusual large trades in crypto markets?"`,
    inputSchema: {
      type: "object",
      properties: {
        limit:        { type: "number", description: "Max trades to return (1–60, default 20)", minimum: 1, maximum: 60 },
        category:     { type: "string", enum: ["All", "Sports", "Politics", "Other"], description: "Filter by category (default: All)" },
        platform:     { type: "string", enum: ["all", "polymarket", "kalshi"], description: "Filter by platform (default: all)" },
        min_notional: { type: "number", description: "Minimum trade size in USD (default 8000)" },
      },
      required: [],
    },
    cost: 2,
    handler: async (args) => {
      const raw = await apiFetch("/api/whale-feed") as Array<Record<string, unknown>>;
      let trades = raw;

      const category    = args.category as string | undefined;
      const platform    = args.platform as string | undefined;
      const minNotional = Number(args.min_notional ?? 8_000);
      const limit       = Math.min(Number(args.limit ?? 20), 60);

      if (category && category !== "All") trades = trades.filter(t => t.category === category);
      if (platform && platform !== "all")  trades = trades.filter(t => String(t.platform ?? "").toLowerCase() === platform);
      trades = trades.filter(t => Number(t.notional ?? 0) >= minNotional).slice(0, limit);

      if (trades.length === 0) {
        return out({ summary: "No whale trades found matching your filters.", trades: [], meta: { count: 0 } });
      }

      const totalNotional = trades.reduce((s, t) => s + Number(t.notional ?? 0), 0);
      const largest = trades.reduce((a, b) => Number(a.notional) >= Number(b.notional) ? a : b);
      const summary = `${trades.length} whale trade${trades.length !== 1 ? "s" : ""} — ${fmtUSD(totalNotional)} total notional. Largest: ${fmtUSD(Number(largest.notional))} ${largest.side} on "${largest.market_name}" (${largest.platform}).`;

      return out({
        summary,
        trades: trades.map((t, i) => ({
          rank:      i + 1,
          platform:  String(t.platform ?? "").toUpperCase(),
          market:    t.market_name,
          side:      String(t.side ?? "YES").toUpperCase(),
          price:     Math.round(Number(t.price ?? 0) * 100) / 100,
          price_pct: `${Math.round(Number(t.price ?? 0) * 100)}¢`,
          notional:  Number(t.notional ?? 0),
          category:  t.category,
          timestamp: asISO(t.timestamp),
          url:       t.market_url ?? null,
        })),
        meta: {
          count:          trades.length,
          total_notional: totalNotional,
          avg_notional:   Math.round(totalNotional / trades.length),
          filters: { category: category ?? "All", platform: platform ?? "all", min_notional: minNotional },
          as_of:          new Date().toISOString(),
        },
      });
    },
  },

  // ── 2. Top Markets ────────────────────────────────────────────────────────
  {
    name: "get_top_markets",
    description:
      `Returns the top 20 most actively traded prediction markets, ranked by 24-hour volume.
Covers both Kalshi and Polymarket. Each market includes title, YES price, 24h volume,
category, and direct trading URL.

WHEN TO USE: User asks "what's hot right now", "most active markets", "biggest markets
today", "what are people trading", or wants a broad overview without a specific topic.
WHEN NOT TO USE: For a specific topic or keyword — use search_markets or get_topic_markets.
For a market overview with AI narrative — use get_market_pulse (costs more but richer output).

Response has 'summary' (one sentence digest), 'kalshi' array, 'polymarket' array.

EXAMPLE PROMPTS:
- "What are the hottest markets right now?"
- "Show me top markets on Kalshi"
- "What's everyone trading today?"`,
    inputSchema: {
      type: "object",
      properties: {
        platform: { type: "string", enum: ["all", "kalshi", "polymarket"], description: "Filter by platform (default: all)" },
        category: { type: "string", enum: ["All", "Sports", "Politics", "Other"], description: "Filter by category (default: All)" },
        limit:    { type: "number", description: "Max markets per platform (1–20, default 10)", minimum: 1, maximum: 20 },
      },
      required: [],
    },
    cost: 1,
    handler: async (args) => {
      const data = await apiFetch("/api/discovery/top-markets") as {
        kalshi:       Array<Record<string, unknown>>;
        polymarket:   Array<Record<string, unknown>>;
        last_updated: string;
      };

      const platform = (args.platform as string | undefined) ?? "all";
      const category  = (args.category as string | undefined) ?? "All";
      const limit     = Math.min(Number(args.limit ?? 10), 20);

      const filter = (markets: Array<Record<string, unknown>>) => {
        let m = markets;
        if (category !== "All") m = m.filter(x => x.category === category);
        return m.slice(0, limit).map(m => ({
          title:      m.title,
          yes_price:  Math.round(Number(m.yes_price ?? 0.5) * 100) / 100,
          no_price:   Math.round((1 - Number(m.yes_price ?? 0.5)) * 100) / 100,
          yes_pct:    `${Math.round(Number(m.yes_price ?? 0.5) * 100)}¢`,
          volume_24h: Number(m.volume24h ?? 0),
          category:   m.category,
          url:        m.url ?? null,
        }));
      };

      const kalshiMarkets     = platform !== "polymarket" ? filter(data.kalshi)     : [];
      const polymarketMarkets = platform !== "kalshi"     ? filter(data.polymarket) : [];
      const allMarkets        = [...kalshiMarkets, ...polymarketMarkets];

      if (allMarkets.length === 0) {
        return out({ summary: "No markets found matching your filters.", kalshi: [], polymarket: [], meta: { count: 0 } });
      }

      const topByVolume = [...allMarkets].sort((a, b) => b.volume_24h - a.volume_24h)[0];
      const totalVol    = allMarkets.reduce((s, m) => s + m.volume_24h, 0);
      const summary     = `${allMarkets.length} markets — ${fmtUSD(totalVol)} total 24h volume. Most active: "${topByVolume.title}" at ${fmtUSD(topByVolume.volume_24h)}.`;

      return out({
        summary,
        kalshi:     kalshiMarkets,
        polymarket: polymarketMarkets,
        meta: {
          kalshi_count:     kalshiMarkets.length,
          polymarket_count: polymarketMarkets.length,
          total_volume_24h: totalVol,
          last_updated:     data.last_updated,
          filters: { platform, category },
        },
      });
    },
  },

  // ── 3. Market Details ─────────────────────────────────────────────────────
  {
    name: "get_market",
    description:
      `Fetches full details for one specific prediction market by ID.
Returns prices, volume, open interest, order book summary, and resolution rules.

WHEN TO USE: You already have a specific market ID and want full details — price, liquidity,
resolution criteria. Also use this before placing a trade to confirm the market is still open.
WHEN NOT TO USE: To find markets — use search_markets. For a list of top markets — use get_top_markets.

Polymarket: id = condition ID starting with "0x..." (e.g. "0x1234abcd...")
Kalshi: id = market ticker (e.g. "KXNBA-25JUL05-T204", "KXIRANUKE-26")

EXAMPLE PROMPTS:
- "Get me the details on Kalshi ticker KXIRANUKE-26"
- "What's the current price on Polymarket condition 0xabc...?"
- "Is this market still open and what's the spread?"`,
    inputSchema: {
      type: "object",
      properties: {
        platform: { type: "string", enum: ["polymarket", "kalshi"], description: "Which platform to query" },
        id:       { type: "string", description: "Polymarket condition ID (0x...) or Kalshi ticker" },
      },
      required: ["platform", "id"],
    },
    cost: 1,
    handler: async (args) => {
      const platform = args.platform as string;
      const id       = args.id as string;

      if (platform === "polymarket") {
        const data = await apiFetch("/api/polymarket/market", { condition_id: id }) as Record<string, unknown>;
        if (!data || Object.keys(data).length === 0) {
          return out({ summary: `No Polymarket market found for condition ID: ${id}`, market: null });
        }
        let yesPrice = 0.5;
        try { yesPrice = parseFloat(JSON.parse(data.outcomePrices as string ?? "[]")[0] ?? "0.5"); } catch {}
        return out({
          summary: `Polymarket: "${data.question}" — YES at ${Math.round(yesPrice * 100)}¢, 24h vol ${fmtUSD(Number(data.volume24hr ?? 0))}.`,
          market:  data,
          meta:    { platform: "polymarket", id },
        });
      }

      if (platform === "kalshi") {
        const data = await apiFetch(`/api/relay/markets/${encodeURIComponent(id)}`) as Record<string, unknown>;
        if (!data) return out({ summary: `No Kalshi market found for ticker: ${id}`, market: null });
        return out({
          summary: `Kalshi: "${data.title ?? id}" — retrieved successfully.`,
          market:  data,
          meta:    { platform: "kalshi", id },
        });
      }

      return out({ summary: "Unsupported platform.", market: null });
    },
  },

  // ── 4. Alpha Signals ──────────────────────────────────────────────────────
  {
    name: "get_alpha_signals",
    description:
      `Returns three categories of alpha signals across Kalshi and Polymarket.

Signal types:
- wide_spreads: markets with unusually wide bid/ask (illiquid books — entry opportunity if you have a view)
- price_movers: markets with the largest YES price moves in the last 24h (momentum or reversal setups)
- arb_opportunities: same event priced differently on Kalshi vs Polymarket simultaneously (true cross-venue edge)

IMPORTANT: wide_spreads are NOT arbitrage. They mean a thin order book, not a cross-venue price gap.
Only arb_opportunities represents a true arbitrage signal.

WHEN TO USE: User asks for "trading opportunities", "alpha", "where to trade", "arb", "momentum",
"what's moving", or wants signals beyond just market prices.
WHEN NOT TO USE: For a narrative overview — use get_market_pulse. For specific topic markets — use get_topic_markets.

Cost: 3 credits. Use signal_type param to fetch just one category and save credits.

EXAMPLE PROMPTS:
- "Show me trading opportunities right now"
- "Any arb between Kalshi and Polymarket?"
- "What markets are moving the most today?"
- "Where are there wide spreads I can fade?"`,
    inputSchema: {
      type: "object",
      properties: {
        signal_type: { type: "string", enum: ["wide_spreads", "price_movers", "arb_opportunities", "all"], description: "Which signals to fetch (default: all)" },
        limit:       { type: "number", description: "Max results per signal type (1–20, default 10)", minimum: 1, maximum: 20 },
      },
      required: [],
    },
    cost: 3,
    handler: async (args) => {
      const signalType = (args.signal_type as string | undefined) ?? "all";
      const limit      = Math.min(Number(args.limit ?? 10), 20);

      // Extract array from response — API may return { movers: [...] } or bare array
      const extractArr = (data: unknown, ...keys: string[]): Array<Record<string, unknown>> => {
        if (Array.isArray(data)) return data as Array<Record<string, unknown>>;
        if (data && typeof data === "object") {
          for (const k of keys) {
            const v = (data as Record<string, unknown>)[k];
            if (Array.isArray(v)) return v as Array<Record<string, unknown>>;
          }
        }
        return [];
      };

      const fetchSignal = async (path: string, ...keys: string[]): Promise<Array<Record<string, unknown>> | null> => {
        try {
          const data = await apiFetch(path);
          return extractArr(data, ...keys).slice(0, limit);
        } catch { return null; }
      };

      const [wideRaw, moversRaw, arbRaw] = await Promise.all([
        signalType === "all" || signalType === "wide_spreads"      ? fetchSignal("/api/alpha/volume-spikes", "spikes", "wide_spreads", "data") : Promise.resolve(null),
        signalType === "all" || signalType === "price_movers"      ? fetchSignal("/api/alpha/price-movers",  "movers", "price_movers",  "data") : Promise.resolve(null),
        signalType === "all" || signalType === "arb_opportunities"  ? fetchSignal("/api/alpha/arb",           "opportunities", "arb",  "data") : Promise.resolve(null),
      ]);

      const parts: string[] = [];
      if (wideRaw?.length)   parts.push(`${wideRaw.length} wide-spread market${wideRaw.length !== 1 ? "s" : ""}`);
      if (moversRaw?.length) parts.push(`${moversRaw.length} price mover${moversRaw.length !== 1 ? "s" : ""}`);
      if (arbRaw?.length)    parts.push(`${arbRaw.length} arb opportunit${arbRaw.length !== 1 ? "ies" : "y"}`);

      const summary = parts.length > 0 ? `Alpha signals: ${parts.join(", ")}.` : "No alpha signals available right now.";

      return out({
        summary,
        wide_spreads:      wideRaw   ?? (signalType === "all" || signalType === "wide_spreads"     ? [] : undefined),
        price_movers:      moversRaw ?? (signalType === "all" || signalType === "price_movers"     ? [] : undefined),
        arb_opportunities: arbRaw    ?? (signalType === "all" || signalType === "arb_opportunities" ? [] : undefined),
        meta: { signal_type: signalType, limit, as_of: new Date().toISOString() },
      });
    },
  },

  // ── 5. Search Markets ─────────────────────────────────────────────────────
  {
    name: "search_markets",
    description:
      `Searches prediction markets by keyword across Polymarket and Kalshi.
Returns matching markets with current YES prices, 24h volume, and direct trading URLs.

WHEN TO USE: User wants markets about a specific topic, person, event, or keyword.
Any time the user names something specific — a country, person, event, asset, sport.
WHEN NOT TO USE: For broad "what's hot" queries — use get_top_markets. For curated topic
clusters with AI summary — use get_topic_markets (e.g. "geopolitics", "crypto").

Multi-word queries work: "fed rate cut" finds "Federal Reserve rate cut" markets.
Search is cross-venue by default — use platform param to restrict to one exchange.

EXAMPLE PROMPTS:
- "Find markets about Iran"
- "Any prediction markets on Fed rate cuts?"
- "Search for NBA finals markets"
- "What markets exist on Elon Musk?"
- "Find all Taiwan markets on Kalshi"`,
    inputSchema: {
      type: "object",
      properties: {
        query:    { type: "string", description: "Search query (e.g. 'Fed rate cut', 'NBA finals', 'Iran')" },
        platform: { type: "string", enum: ["all", "polymarket", "kalshi"], description: "Filter by platform (default: all)" },
        limit:    { type: "number", description: "Max results per platform (1–20, default 10)", minimum: 1, maximum: 20 },
      },
      required: ["query"],
    },
    cost: 1,
    handler: async (args) => {
      const query    = args.query as string;
      const platform = (args.platform as string | undefined) ?? "all";
      const limit    = Math.min(Number(args.limit ?? 10), 20);

      let polyResults: object[] = [];
      let kalshiResults: object[] = [];

      // Read all_markets.json directly from disk — MCP server and Next.js share the same machine.
      // alpha_scanner writes this file every 60s with the full active market universe (1000+).
      // Direct file read avoids HTTP, caching, and route registration issues entirely.
      try {
        const raw = await readFile(ALL_MARKETS_PATH, "utf-8");
        const idx = JSON.parse(raw) as {
          markets: Array<{ id: string; title: string; yes_price: number; volume_24h: number; url: string; platform: string }>;
        };

        // Tokenized search — fixes "trump china" missing "Will Trump visit China?"
        // and "fed cuts" missing "Fed rate cut" (single-substring was the old bug).
        //
        // Strategy:
        //   1. Tokenize query; drop stop words and short tokens.
        //   2. Score each market: +2 per exact token match, +1 per stem/prefix match.
        //   3. Sort AND-matches (every token hit) before OR-matches; break ties by volume.
        //   4. Fall back to full-string substring match if tokenization yields nothing.
        const STOP = new Set([
          "the","a","an","in","of","on","at","to","for","is","are","will","would",
          "about","market","markets","how","when","where","what","who","which","does",
          "did","has","have","can","could","by","its","be","been","this","that","if",
        ]);

        const tokens = query.toLowerCase()
          .split(/[\s,]+/)
          .map(t => t.replace(/[^a-z0-9]/g, ""))
          .filter(t => t.length >= 2 && !STOP.has(t));

        function scoreTitle(title: string): number {
          const tl    = title.toLowerCase();
          // Strip punctuation from each word for clean boundary matching
          const words = tl.split(/[\s,]+/).map(w => w.replace(/[^a-z0-9]/g, "")).filter(Boolean);
          let score = 0;
          for (const tok of tokens) {
            // Tier 1: token matches a whole word exactly → strongest signal
            if (words.includes(tok)) {
              score += 4;
            // Tier 2: token is a prefix of a word or vice versa (e.g. "cut"↔"cuts") → good
            // Require both sides ≥3 chars to prevent "i".startsWith("iran") false positives
            } else if (words.some(w => w.length >= 3 && tok.length >= 3 && (w.startsWith(tok) || tok.startsWith(w)))) {
              score += 2;
            // Tier 3: token is a buried substring (e.g. "iran" in "tirante") → noise, ignore
            // (previously scored +2, causing false positives like Iran matching Tirante)
            }
            // No points for buried substring matches
          }
          return score;
        }

        const threshold = tokens.length > 0 ? 1 : 0;
        const andThreshold = tokens.length * 2;  // every token matched exactly

        const matched = (tokens.length > 0
          ? idx.markets
              .map(m => ({ m, score: scoreTitle(String(m.title ?? "")) }))
              .filter(({ score }) => score >= threshold)
              .sort((a, b) => {
                // AND-matches first, then score desc, then volume desc
                const aAnd = a.score >= andThreshold ? 1 : 0;
                const bAnd = b.score >= andThreshold ? 1 : 0;
                if (bAnd !== aAnd) return bAnd - aAnd;
                if (b.score !== a.score) return b.score - a.score;
                return (b.m.volume_24h ?? 0) - (a.m.volume_24h ?? 0);
              })
              .map(({ m }) => m)
          : idx.markets.filter(m =>                 // fallback: original substring match
              String(m.title ?? "").toLowerCase().includes(query.toLowerCase())
            )
        );

        if (platform === "all" || platform === "polymarket") {
          polyResults = matched
            .filter(m => m.platform === "polymarket")
            .slice(0, limit)
            .map(m => ({
              question:     m.title,
              yes_price:    Math.round(Number(m.yes_price ?? 0.5) * 100) / 100,
              yes_pct:      `${Math.round(Number(m.yes_price ?? 0.5) * 100)}¢`,
              volume_24h:   Number(m.volume_24h ?? 0),
              condition_id: m.id ?? null,
              url:          m.url ?? null,
              end_date:     (m as Record<string, unknown>).end_date ?? null,
              spread_cents: (m as Record<string, unknown>).spread   ?? null,
              liquidity:    (m as Record<string, unknown>).liquidity ?? null,
            }));
        }

        if (platform === "all" || platform === "kalshi") {
          kalshiResults = matched
            .filter(m => m.platform === "kalshi")
            .slice(0, limit)
            .map(m => ({
              title:        m.title,
              yes_price:    Math.round(Number(m.yes_price ?? 0.5) * 100) / 100,
              yes_pct:      `${Math.round(Number(m.yes_price ?? 0.5) * 100)}¢`,
              volume_24h:   Number(m.volume_24h ?? 0),
              url:          m.url ?? null,
              end_date:     (m as Record<string, unknown>).end_date ?? null,
              spread_cents: (m as Record<string, unknown>).spread   ?? null,
              liquidity:    (m as Record<string, unknown>).liquidity ?? null,
            }));
        }
      } catch { /* search unavailable */ }

      const total   = polyResults.length + kalshiResults.length;
      const summary = total === 0
        ? `No markets found matching "${query}".`
        : `Found ${total} market${total !== 1 ? "s" : ""} for "${query}" — ${polyResults.length} on Polymarket, ${kalshiResults.length} on Kalshi.`;

      return out({
        summary,
        polymarket: polyResults,
        kalshi:     kalshiResults,
        meta: { query, total, polymarket_count: polyResults.length, kalshi_count: kalshiResults.length, platform, as_of: new Date().toISOString() },
      });
    },
  },

  // ── 6. Get Usage ──────────────────────────────────────────────────────────
  {
    name: "get_usage",
    description:
      `Returns current credit balance, tier, quota, and per-tool credit costs. Always free (0 credits).

WHEN TO USE: User asks "how many credits do I have", "what's my balance", "am I on free tier",
"how much does X cost", or before running an expensive query to check headroom.
Also useful at the start of a session to understand what tools are affordable.

Credit costs: get_whale_feed=2, get_top_markets=1, search_markets=1, get_market=1,
get_price_history=1, get_alpha_signals=3, get_topic_markets=3, get_market_pulse=5,
query_intelligence=5, place_kalshi_order=2, submit_signed_order=2, get_usage=0.`,
    inputSchema: { type: "object", properties: {}, required: [] },
    cost: 0,
    // Overridden per-session in index.ts with live key stats
    handler: async () => "Usage injected per-session.",
  },

  // ── 7. Price History ──────────────────────────────────────────────────────
  {
    name: "get_price_history",
    description:
      `Returns the rolling ~1-hour price history for one specific market (60-second snapshots).
Includes pre-computed 5m, 15m, and 1h price moves.

WHEN TO USE: User wants to see recent price trend, momentum, or whether a market is moving.
Use after get_market or search_markets to drill into a specific market's trajectory.
WHEN NOT TO USE: For current price only — get_market is cheaper. For broad movers — use
get_alpha_signals with signal_type=price_movers.

Polymarket: id = condition ID (0x...). Kalshi: id = ticker (e.g. "KXIRANUKE-26").
History window: ~60 minutes, ~60 data points.

EXAMPLE PROMPTS:
- "Show me the price history for KXIRANUKE-26"
- "Has the Iran invasion market been moving in the last hour?"
- "What's the 1-hour trend on this Polymarket market?"`,
    inputSchema: {
      type: "object",
      properties: {
        platform: { type: "string", enum: ["polymarket", "kalshi"], description: "Which platform" },
        id:       { type: "string", description: "Polymarket condition ID or Kalshi ticker" },
      },
      required: ["platform", "id"],
    },
    cost: 1,
    handler: async (args) => {
      const platform = args.platform as string;
      const id       = args.id as string;
      const lookupId = platform === "kalshi" ? `KALSHI:${id}` : id;

      let history: Record<string, unknown> = {};
      try {
        const raw = await readFile(HISTORY_PATH, "utf-8");
        history = JSON.parse(raw);
      } catch {
        return out({ summary: "Price history unavailable — scanner may not be running.", prices: [], meta: { platform, id } });
      }

      const data = history[lookupId] as {
        title: string; venue: string; market_url: string;
        volume_24h: number; side_label: string;
        prices: Array<{ ts: number; mid: number }>;
      } | undefined;

      if (!data || !data.prices?.length) {
        return out({ summary: `No price history found for ${id} on ${platform}.`, prices: [], meta: { platform, id } });
      }

      const prices = data.prices;
      const latest = prices[prices.length - 1];
      const curMid = latest.mid;
      const curTs  = latest.ts;

      // Compute moves over common windows
      function moveForWindow(secs: number): { abs: number; pct: number; from: number } | null {
        const target = curTs - secs;
        for (let i = prices.length - 2; i >= 0; i--) {
          if (prices[i].ts <= target + 45) {
            const past = prices[i].mid;
            return {
              abs:  Math.round((curMid - past) * 10000) / 100,   // cents, 2dp
              pct:  Math.round((curMid - past) / past * 1000) / 10,
              from: Math.round(past * 10000) / 100,
            };
          }
        }
        return null;
      }

      const move5m  = moveForWindow(300);
      const move15m = moveForWindow(900);
      const move1h  = moveForWindow(3600);

      const summary = `"${data.title}" — current ${data.side_label} at ${Math.round(curMid * 100)}¢. `
        + (move1h ? `1h move: ${move1h.abs > 0 ? "+" : ""}${move1h.abs}¢. ` : "")
        + `${prices.length} price snapshots available.`;

      return out({
        summary,
        market: {
          title:      data.title,
          venue:      data.venue,
          side_label: data.side_label,
          url:        data.market_url,
          volume_24h: data.volume_24h,
        },
        current: {
          mid:     Math.round(curMid * 10000) / 100,  // in cents
          mid_pct: `${Math.round(curMid * 100)}¢`,
          ts:      asISO(curTs),
        },
        moves: {
          "5m":  move5m,
          "15m": move15m,
          "1h":  move1h,
        },
        prices: prices.map(p => ({ ts: asISO(p.ts), mid_cents: Math.round(p.mid * 10000) / 100 })),
        meta: { platform, id, snapshot_count: prices.length, as_of: new Date().toISOString() },
      });
    },
  },

  // ── 8. Place Kalshi Order ─────────────────────────────────────────────────
  {
    name: "place_kalshi_order",
    description:
      `Places a limit or market order on Kalshi using the user's registered API credentials.

WHEN TO USE: User explicitly asks to buy or sell a Kalshi market. Requires the user to have
registered their Kalshi credentials first via POST /v1/credentials/kalshi.
WHEN NOT TO USE: For Polymarket orders — use submit_signed_order. For viewing markets — use get_market.

IMPORTANT SAFETY RULES — always follow these before placing an order:
1. Confirm the ticker with the user before submitting
2. For limit orders, price must be between 0.01 and 0.99 (probability, not cents)
3. Default side is YES — ask user if they want NO
4. Never assume count — always get explicit confirmation from the user

Returns order_id and status on success. Error messages are human-readable and actionable.

EXAMPLE PROMPTS:
- "Buy 10 contracts of KXIRANUKE-26 YES at 30 cents"
- "Sell 5 KXBTC-26 NO at 0.65"
- "Place a market order: buy 20 KXNBA-26 YES"`,
    inputSchema: {
      type: "object",
      properties: {
        ticker:     { type: "string",  description: "Kalshi market ticker (e.g. KXNBA-25JUL05-T204)" },
        action:     { type: "string",  enum: ["buy", "sell"], description: "Buy or sell" },
        side:       { type: "string",  enum: ["YES", "NO"],   description: "YES or NO outcome (default: YES)" },
        count:      { type: "number",  description: "Number of contracts" },
        price:      { type: "number",  description: "Limit price as probability (0.01–0.99). Omit for market order." },
        order_type: { type: "string",  enum: ["limit", "market"], description: "limit (default) or market" },
      },
      required: ["ticker", "action", "count"],
    },
    cost: 2,
    handler: async (args) => {
      // _api_key is injected by runTool in rest.ts — identifies the calling user.
      // We look up their stored (encrypted) Kalshi credentials from the DB.
      const callerKey    = args._api_key as string | undefined;
      const KALSHI_API_BASE = "https://external-api.kalshi.com/trade-api/v2";

      let KALSHI_KEY_ID  = "";
      let KALSHI_KEY_PEM = "";

      if (callerKey) {
        const creds = getKalshiCreds(callerKey);
        if (!creds) {
          return out({
            summary: "No Kalshi credentials registered for your account. Call POST /v1/credentials/kalshi first.",
            success: false,
          });
        }
        KALSHI_KEY_ID  = creds.keyId;
        KALSHI_KEY_PEM = creds.privateKey;
      } else {
        // MCP (stdio) path — fall back to server env for operator's own use
        KALSHI_KEY_ID  = process.env.KALSHI_API_KEY_ID ?? "";
        const keyPath  = process.env.KALSHI_PRIVATE_KEY_PATH ?? "";
        KALSHI_KEY_PEM = (process.env.KALSHI_PRIVATE_KEY ?? "").replace(/\\n/g, "\n");
        if (!KALSHI_KEY_PEM && keyPath) {
          try { KALSHI_KEY_PEM = await readFile(keyPath, "utf-8"); } catch {}
        }
        if (!KALSHI_KEY_ID || !KALSHI_KEY_PEM) {
          return out({
            summary: "No Kalshi credentials found. Register via POST /v1/credentials/kalshi.",
            success: false,
          });
        }
      }

      const ticker    = args.ticker    as string;
      const action    = args.action    as string;   // "buy" | "sell"
      const side      = (args.side as string | undefined)?.toUpperCase() ?? "YES";
      const count     = Math.floor(Number(args.count));
      const orderType = (args.order_type as string | undefined) ?? "limit";
      const price     = args.price != null ? Number(args.price) : null;

      if (count < 1) {
        return out({ summary: "count must be at least 1.", success: false });
      }

      // Build yes_price (cents, 1-99) from price + side
      let yes_price_cents: number | null = null;
      if (price !== null) {
        if (price < 0.01 || price > 0.99) {
          return out({ summary: "price must be between 0.01 and 0.99.", success: false });
        }
        if (side === "NO") {
          yes_price_cents = Math.max(1, Math.min(99, Math.round((1 - price) * 100)));
        } else {
          yes_price_cents = Math.max(1, Math.min(99, Math.round(price * 100)));
        }
      } else if (orderType === "limit") {
        return out({ summary: "price is required for limit orders.", success: false });
      }

      // ── If market order, fetch best price first ───────────────────────────
      if (orderType === "market" && yes_price_cents === null) {
        try {
          const mktResp = await fetch(`${KALSHI_API_BASE}/markets/${encodeURIComponent(ticker)}`, {
            headers: { Accept: "application/json" },
            signal: AbortSignal.timeout(8_000),
          });
          if (mktResp.ok) {
            const mkt = (await mktResp.json()) as Record<string, unknown>;
            const m   = (mkt.market ?? mkt) as Record<string, unknown>;
            const bid = Number(m.yes_bid_dollars ?? 0);
            const ask = Number(m.yes_ask_dollars ?? 0);
            const mid = (bid + ask) / 2;
            const midCents = Math.round((mid >= 1 ? mid : mid * 100));

            if (side === "NO") {
              yes_price_cents = Math.max(1, Math.min(99, action === "buy"
                ? Math.max(1, 100 - midCents - 2)   // aggressive buy NO = low yes_price
                : Math.min(99, 100 - midCents + 2))); // aggressive sell NO = high yes_price
            } else {
              yes_price_cents = Math.max(1, Math.min(99, action === "buy"
                ? Math.min(99, midCents + 2)   // aggressive buy YES
                : Math.max(1, midCents - 2)));  // aggressive sell YES
            }
          }
        } catch { /* fall through with null */ }

        if (yes_price_cents === null) {
          return out({ summary: `Could not fetch market price for ${ticker}. Provide a limit price instead.`, success: false });
        }
      }

      // ── RSA-PSS auth (Node built-in crypto — no extra deps) ─────────────
      // Kalshi requires RSA-PSS with SHA-256, MGF1(SHA-256), salt = digest length.
      // Do NOT use createSign("SHA256").sign(pem) — that produces PKCS1v15 and returns 401.
      const { createSign, constants: cryptoConstants } = await import("crypto");

      function kalshiAuthHeaders(method: string, path: string): Record<string, string> {
        const tsMs    = String(Date.now());
        const message = tsMs + method.toUpperCase() + path;
        const signer  = createSign("SHA256");
        signer.update(message);
        const sig = signer.sign(
          {
            key:        KALSHI_KEY_PEM,
            padding:    cryptoConstants.RSA_PKCS1_PSS_PADDING,
            saltLength: cryptoConstants.RSA_PSS_SALTLEN_DIGEST,
          },
          "base64"
        );
        return {
          "KALSHI-ACCESS-KEY":       KALSHI_KEY_ID,
          "KALSHI-ACCESS-SIGNATURE": sig,
          "KALSHI-ACCESS-TIMESTAMP": tsMs,
          "Content-Type":            "application/json",
        };
      }

      // ── Submit order ──────────────────────────────────────────────────────
      const endpoint = "/trade-api/v2/portfolio/orders";
      const body: Record<string, unknown> = {
        action,
        type:             orderType,
        ticker,
        count,
        side:             side.toLowerCase(),
        yes_price:        yes_price_cents,
        client_order_id:  crypto.randomUUID(),
      };
      const bodyStr = JSON.stringify(body);
      const hdrs    = kalshiAuthHeaders("POST", endpoint);

      try {
        const resp = await fetch(`${KALSHI_API_BASE}/portfolio/orders`, {
          method:  "POST",
          headers: hdrs,
          body:    bodyStr,
          signal:  AbortSignal.timeout(15_000),
        });
        const text = await resp.text();
        let json: Record<string, unknown> = {};
        try { json = JSON.parse(text); } catch {}

        if (resp.ok) {
          const order = (json.order ?? json) as Record<string, unknown>;
          const orderId = order.order_id ?? order.id ?? "";
          const displayPrice = yes_price_cents !== null
            ? (side === "NO" ? `${100 - yes_price_cents}¢ NO` : `${yes_price_cents}¢ YES`)
            : "market";
          return out({
            summary:   `Kalshi order placed: ${action.toUpperCase()} ${count} ${ticker} ${side} @ ${displayPrice}. ID: ${orderId}`,
            success:   true,
            order_id:  orderId,
            status:    order.status ?? "submitted",
            ticker,
            action,
            side,
            count,
            yes_price_cents,
            meta: { as_of: new Date().toISOString() },
          });
        }

        return out({
          summary:     `Kalshi order rejected (${resp.status}): ${text.slice(0, 200)}`,
          success:     false,
          error:       text.slice(0, 400),
          status_code: resp.status,
        });
      } catch (e) {
        return out({ summary: `Kalshi order error: ${String(e)}`, success: false, error: String(e) });
      }
    },
  },

  // ── 9. Submit Signed Order (relay) ────────────────────────────────────────
  {
    name: "submit_signed_order",
    description:
      `Relays a pre-signed Polymarket order to the CLOB. No-custody: Veynor never holds private keys.
The order must be signed client-side (EIP-712) before calling this tool.

WHEN TO USE: User has already signed a Polymarket order and wants to submit it. This is step 3
of the Polymarket trading flow: get_market → sign order locally → submit_signed_order.
WHEN NOT TO USE: For Kalshi orders — use place_kalshi_order. For signing — that happens
client-side using veynor.Client or the Polymarket CLOB SDK, not via this tool.

Required fields: order (EIP-712 order object), signature (0x hex string), wallet (0x proxy address).

EXAMPLE PROMPTS:
- "Submit this signed Polymarket order: {order: ..., signature: '0x...', wallet: '0x...'}"
- Typically called programmatically after local signing, not from natural language`,
    inputSchema: {
      type: "object",
      properties: {
        order: {
          type: "object",
          description: "The order fields: tokenId, makerAmount, takerAmount, side, salt, maker, signer, taker, expiration, nonce, feeRateBps, signatureType",
        },
        signature: { type: "string", description: "EIP-712 hex signature from the trader's wallet" },
        wallet:    { type: "string", description: "Trader's Polymarket proxy wallet address (0x...)" },
        order_type:{ type: "string", enum: ["GTC", "FOK", "GTD"], description: "Order type (default: GTC)" },
      },
      required: ["order", "signature", "wallet"],
    },
    cost: 2,
    handler: async (args) => {
      if (!POLY_BUILDER_KEY || !POLY_BUILDER_SECRET) {
        return out({ summary: "Builder relay not configured on this server.", success: false });
      }

      const order     = args.order as Record<string, unknown>;
      const signature = args.signature as string;
      const wallet    = args.wallet as string;
      const orderType = (args.order_type as string | undefined) ?? "GTC";

      const body = JSON.stringify({ order, signature, owner: wallet, orderType });
      const hdrs = polyBuilderHeaders("POST", "/order", body);

      try {
        const resp = await fetch(`${CLOB_BASE_URL}/order`, {
          method:  "POST",
          headers: hdrs,
          body,
          signal:  AbortSignal.timeout(15_000),
        });

        const text = await resp.text();
        let json: Record<string, unknown> = {};
        try { json = JSON.parse(text); } catch { /* non-JSON body */ }

        if (resp.ok) {
          const orderId = (json.orderID ?? json.id ?? json.order_id ?? "") as string;
          return out({
            summary: `Order submitted successfully. ID: ${orderId}`,
            success:  true,
            order_id: orderId,
            status:   json.status ?? "submitted",
            meta: { wallet, order_type: orderType, as_of: new Date().toISOString() },
          });
        }

        return out({
          summary: `Order submission failed (${resp.status}): ${text.slice(0, 200)}`,
          success: false,
          error:   text.slice(0, 400),
          status_code: resp.status,
        });
      } catch (e) {
        return out({ summary: `Order relay error: ${String(e)}`, success: false, error: String(e) });
      }
    },
  },
  // ── 10. Market Pulse ─────────────────────────────────────────────────────
  {
    name: "get_market_pulse",
    description:
      `Returns a full AI-synthesized prediction market briefing. Covers top volume markets,
whale activity, price movers, volume spikes, and wide spreads — all in one call.
The 'summary' field is a ready-to-read paragraph written by Claude Haiku. Cost: 5 credits.

WHEN TO USE: User wants a morning briefing, a "what's happening" overview, or a rich narrative
summary of the whole market. Best for high-level situation awareness across all venues.
WHEN NOT TO USE: For a specific topic — use get_topic_markets (3 credits, more focused).
For just prices — use get_top_markets (1 credit). For signals only — use get_alpha_signals (3 credits).
Avoid calling this repeatedly in a session — it costs 5 credits and the data refreshes every ~60s.

Response: summary (AI narrative, show directly to user), highlights (structured data by category),
meta (venue, category, data_freshness, credits_used).

EXAMPLE PROMPTS:
- "Give me a market briefing"
- "What's happening in prediction markets right now?"
- "Morning pulse — what should I know?"
- "Summarize the whole market for me"`,
    inputSchema: {
      type: "object",
      properties: {
        venue:    { type: "string", enum: ["all", "kalshi", "polymarket"], description: "Filter by venue (default: all)" },
        category: { type: "string", enum: ["All", "Sports", "Politics", "Other"], description: "Filter by category (default: All)" },
      },
      required: [],
    },
    cost: 5,
    handler: async (args) => {
      const venue    = (args.venue    as string | undefined) ?? "all";
      const category = (args.category as string | undefined) ?? "All";

      // ── Read all scanner outputs from disk (zero extra API calls) ─────────
      async function readJson(p: string): Promise<Record<string, unknown>> {
        try { return JSON.parse(await readFile(p, "utf-8")); } catch { return {}; }
      }

      const [spreadsRaw, moversRaw, spikesRaw, indexRaw, whaleFeedRaw] = await Promise.all([
        readJson(SPREADS_PATH),
        readJson(MOVERS_PATH),
        readJson(SPIKES_PATH),
        readJson(ALL_MARKETS_PATH),
        apiFetch("/api/whale-feed").catch(() => []),
      ]);

      // ── Freshness helpers ─────────────────────────────────────────────────
      const now = Date.now();

      // Build a map from market id → end_date (ISO string) using all_markets.json.
      // Used to filter out expired markets from movers/spikes which don't embed end_date.
      const endDateMap = new Map<string, string>();
      for (const m of ((indexRaw.markets ?? []) as Array<Record<string, unknown>>)) {
        if (m.id && m.end_date) endDateMap.set(String(m.id), String(m.end_date));
      }

      // Returns true if the market's end_date is in the future (or unknown).
      const isActive = (endDate: string | null | undefined): boolean => {
        if (!endDate) return true;   // unknown end_date → include rather than drop
        try { return new Date(endDate).getTime() > now; } catch { return true; }
      };

      // How stale is the disk data?
      const dataUpdatedAt: string | null = (spreadsRaw.updated_at as string) ?? null;
      const dataAgeSecs = dataUpdatedAt
        ? Math.round((now - new Date(dataUpdatedAt).getTime()) / 1000)
        : null;
      const dataFreshness = dataAgeSecs == null
        ? "age unknown"
        : dataAgeSecs < 120 ? "fresh (<2 min)"
        : dataAgeSecs < 300 ? `${Math.round(dataAgeSecs / 60)} min old`
        : `STALE — ${Math.round(dataAgeSecs / 60)} min old`;

      // ── Top markets by volume (deduplicated by title) ──────────────────────
      const seenTitles = new Set<string>();
      const allMkts = ((indexRaw.markets ?? []) as Array<Record<string, unknown>>)
        .filter(m => isActive(m.end_date as string | null))
        .filter(m => venue === "all" || String(m.platform ?? "").toLowerCase() === venue)
        .filter(m => category === "All" || String(m.category ?? "") === category)
        .sort((a, b) => Number(b.volume_24h ?? 0) - Number(a.volume_24h ?? 0))
        .filter(m => {
          const title = String(m.title ?? "").trim();
          if (seenTitles.has(title)) return false;
          seenTitles.add(title);
          return true;
        })
        .slice(0, 5)
        .map(m => ({
          title:      m.title,
          venue:      String(m.platform ?? "").toUpperCase(),
          yes_price:  `${Math.round(Number(m.yes_price ?? 0) * 100)}¢`,
          volume_24h: fmtUSD(Number(m.volume_24h ?? 0)),
        }));

      // ── Wide spreads ──────────────────────────────────────────────────────
      const venueFilter = (arr: unknown[]) =>
        (arr as Array<Record<string, unknown>>)
          .filter(m => isActive(m.end_date as string | null))
          .filter(m => venue === "all" || String(m.venue ?? "").toLowerCase() === venue.toUpperCase().toLowerCase());

      const spreads = venueFilter(
        [...((spreadsRaw.polymarket ?? []) as unknown[]), ...((spreadsRaw.kalshi ?? []) as unknown[])]
      ).slice(0, 5).map(m => {
        const bid  = Math.round(Number(m.bid      ?? 0) * 100);
        const ask  = Math.round(Number(m.ask      ?? 0) * 100);
        const mid  = Math.round(Number(m.midpoint ?? 0) * 100);
        const gap  = ask - bid;
        return {
          title:      m.title,
          venue:      m.venue,
          bid_ask:    `${bid}¢ / ${ask}¢`,   // e.g. "7¢ / 29¢"
          spread_cents: `${gap}¢`,            // e.g. "22¢"
          midpoint:   `${mid}¢`,
          note:       "wide spread = illiquid book, NOT cross-venue arb",
          volume_24h: fmtUSD(Number(m.volume_24h ?? 0)),
        };
      });

      // ── Price movers ──────────────────────────────────────────────────────
      const movers = venueFilter((moversRaw.movers ?? []) as unknown[])
        .filter(m => isActive(endDateMap.get(String(m.id ?? ""))))
        .slice(0, 5)
        .map(m => ({
          title:     m.title,
          venue:     m.venue,
          price:     `${m.current_mid_cents}¢`,
          move_1h:   (m.move_1h as Record<string, unknown>)?.abs != null
                     ? `${(Number((m.move_1h as Record<string, unknown>).abs)) > 0 ? "+" : ""}${(m.move_1h as Record<string, unknown>).abs}¢`
                     : null,
          move_15m:  (m.move_15m as Record<string, unknown>)?.abs != null
                     ? `${(Number((m.move_15m as Record<string, unknown>).abs)) > 0 ? "+" : ""}${(m.move_15m as Record<string, unknown>).abs}¢`
                     : null,
          volume_24h: fmtUSD(Number(m.volume_24h ?? 0)),
        }));

      // ── Volume spikes ─────────────────────────────────────────────────────
      const spikes = venueFilter((spikesRaw.spikes ?? []) as unknown[])
        .filter(m => isActive(endDateMap.get(String(m.id ?? ""))))
        .slice(0, 5)
        .map(m => ({
          title:        m.title,
          venue:        m.venue,
          spike_ratio:  `${m.spike_ratio}×`,
          recent_flow:  fmtUSD(Number(m.recent_flow ?? 0)),
          price:        `${m.current_mid_cents}¢`,
        }));

      // ── Whale activity ────────────────────────────────────────────────────
      const allWhales = (Array.isArray(whaleFeedRaw) ? whaleFeedRaw : []) as Array<Record<string, unknown>>;
      const filteredWhales = allWhales
        .filter(t => venue === "all" || String(t.platform ?? "").toLowerCase() === venue)
        .slice(0, 10);
      const totalWhaleNotional = filteredWhales.reduce((s, t) => s + Number(t.notional ?? 0), 0);
      const yesCount = filteredWhales.filter(t => String(t.side ?? "").toUpperCase() === "YES").length;
      const whaleBias = filteredWhales.length === 0 ? "no recent activity"
        : yesCount > filteredWhales.length * 0.6 ? "YES-heavy"
        : yesCount < filteredWhales.length * 0.4 ? "NO-heavy"
        : "mixed";
      const topWhale = filteredWhales.length > 0
        ? filteredWhales.reduce((a, b) => Number(a.notional) >= Number(b.notional) ? a : b)
        : null;

      const recentTrades = filteredWhales.slice(0, 2).map(t => ({
        market:   t.market_name,
        side:     String(t.side ?? "YES").toUpperCase(),
        notional: fmtUSD(Number(t.notional ?? 0)),
        venue:    String(t.platform ?? "").toUpperCase(),
      }));

      const whaleHighlights = {
        count:           filteredWhales.length,
        total_notional:  fmtUSD(totalWhaleNotional),
        bias:            whaleBias,
        recent:          recentTrades,
        largest:         topWhale ? {
          market:   topWhale.market_name,
          side:     topWhale.side,
          notional: fmtUSD(Number(topWhale.notional ?? 0)),
          venue:    String(topWhale.platform ?? "").toUpperCase(),
        } : null,
      };

      // ── Build synthesis prompt ─────────────────────────────────────────────
      const dataContext = JSON.stringify({
        top_markets:    allMkts,
        whale_activity: whaleHighlights,
        wide_spreads:   spreads,
        price_movers:   movers,
        volume_spikes:  spikes,
        as_of:          new Date().toISOString(),
        data_freshness: dataFreshness,
      }, null, 2);

      const systemPrompt = `You are a sharp, concise prediction market analyst.
Write a 3-5 sentence plain-English market briefing based on the data provided.
Rules:
- Be specific: use market names, prices, dollar amounts when relevant
- Highlight the single most interesting thing happening right now
- Wide spreads (bid_ask field) mean an illiquid book — describe them as "thin liquidity" or "wide bid-ask", NEVER as "arbitrage opportunities". Arbitrage only exists if the same event has divergent prices across Kalshi and Polymarket simultaneously.
- Call out unusual volume spikes and big price moves as the primary alpha signals
- If whale activity is notable, mention the largest trade and direction
- If data_freshness shows data is stale (>5 min), open with a brief note like "As of [X] min ago:"
- Never use bullet points. Write in flowing sentences.
- Do not exceed 5 sentences.
- Only describe markets that are still open and tradeable — expired markets have already been filtered out.`;

      const userPrompt = `Here is the current prediction market data:\n\n${dataContext}\n\nWrite the briefing now.`;

      // ── Call Haiku for synthesis ───────────────────────────────────────────
      let summary = "Market data loaded — synthesis unavailable (no ANTHROPIC_API_KEY set).";
      const anthropicKey = process.env.ANTHROPIC_API_KEY;
      if (anthropicKey) {
        try {
          const { default: Anthropic } = await import("@anthropic-ai/sdk");
          const client = new Anthropic({ apiKey: anthropicKey });
          const msg = await client.messages.create({
            model:      "claude-haiku-4-5-20251001",
            max_tokens: 512,
            system:     systemPrompt,
            messages:   [{ role: "user", content: userPrompt }],
          });
          const block = msg.content[0];
          if (block.type === "text") summary = block.text.trim();
        } catch (e) {
          summary = `Synthesis error: ${String(e)}`;
        }
      }

      return out({
        summary,
        highlights: {
          top_markets:    allMkts,
          whale_activity: whaleHighlights,
          wide_spreads:   spreads,          price_movers:   movers,
          volume_spikes:  spikes,
        },
        meta: {
          venue,
          category,
          credits_used: 5,
          data_age:      spreadsRaw.updated_at ?? null,
          data_freshness: dataFreshness,
          as_of:         new Date().toISOString(),
        },
      });
    },
  },
  // ── 11. Query Intelligence ───────────────────────────────────────────────
  {
    name: "query_intelligence",
    description:
      `Runs a natural-language query through the Veynor intelligence engine.
Finds relevant prediction markets across Kalshi and Polymarket, then returns an
AI-synthesized analysis calibrated to the query intent. Cost: 5 credits.

Intent routing (automatic):
- Topic/search queries (e.g. "what are markets saying about Iran?") → fetches matching markets + AI synthesis
- Signal queries (e.g. "what markets are moving?" / "any unusual volume?") → movers/spikes/spreads + AI signal summary
- Trade idea queries (e.g. "any edge in crypto markets?") → markets + whale data + trade-angle synthesis

WHEN TO USE: User asks a free-form prediction market question — a topic, situation, event,
or signal scan. This is the most powerful single tool, combining search + synthesis in one call.
WHEN NOT TO USE: For a simple market lookup by ID — use get_market (1 credit).
For just a market list without AI synthesis — use search_markets (1 credit).
For just the market briefing without a specific query — use get_market_pulse (5 credits).

Response: summary (AI narrative, ready to show), markets (kalshi + polymarket arrays), meta.

EXAMPLE PROMPTS:
- "What are prediction markets saying about the Iran nuclear deal?"
- "Any unusual volume or big movers today?"
- "Find any edge in crypto markets"
- "What's the market pricing on Fed rate cuts in 2026?"
- "Show me whale activity on Trump markets"
- "Any wide-spread inefficiencies worth looking at?"`,
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Natural-language question or signal request (e.g. 'what are markets saying about Iran?', 'any big movers today?', 'find edge in crypto')",
        },
      },
      required: ["query"],
    },
    cost: 5,
    handler: async (args) => {
      const query = ((args.query as string) ?? "").trim();
      if (!query) return out({ error: "query is required", summary: "", markets: { kalshi: [], polymarket: [] } });

      const url = `${BASE_URL}/api/alpha/intelligence?q=${encodeURIComponent(query)}`;

      let response: Response;
      try {
        response = await fetch(url, {
          headers: { Accept: "text/event-stream" },
          signal: AbortSignal.timeout(45_000),
        });
      } catch (e) {
        return out({ error: `Intelligence service unavailable: ${String(e)}`, summary: "", markets: { kalshi: [], polymarket: [] } });
      }

      if (!response.ok) {
        return out({ error: `Intelligence API error ${response.status}`, summary: "", markets: { kalshi: [], polymarket: [] } });
      }

      if (!response.body) {
        return out({ error: "Empty response from intelligence service", summary: "", markets: { kalshi: [], polymarket: [] } });
      }

      // Collect SSE stream
      let textBuffer = "";
      let markets: { kalshi: unknown[]; polymarket: unknown[] } = { kalshi: [], polymarket: [] };
      let marketCount = 0;

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let partial = "";

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          partial += decoder.decode(value, { stream: true });

          // Process complete lines
          const lines = partial.split("\n");
          partial = lines.pop() ?? "";

          for (const line of lines) {
            if (!line.startsWith("data: ")) continue;
            try {
              const event = JSON.parse(line.slice(6)) as Record<string, unknown>;
              if (event.type === "markets") {
                markets.kalshi     = (event.kalshi     as unknown[]) ?? [];
                markets.polymarket = (event.polymarket as unknown[]) ?? [];
                marketCount        = (event.count as number) ?? 0;
              } else if (event.type === "text") {
                textBuffer += (event.text as string) ?? "";
              } else if (event.type === "error") {
                throw new Error(String(event.message ?? "Intelligence error"));
              }
              // "done" event — nothing to do, loop ends naturally
            } catch (parseErr) {
              // Only rethrow real errors, not JSON parse failures on non-data lines
              if (parseErr instanceof Error && parseErr.message.startsWith("Intelligence error")) {
                throw parseErr;
              }
            }
          }
        }
      } finally {
        reader.releaseLock();
      }

      const summary = textBuffer.trim() || "No summary generated.";

      return out({
        summary,
        markets,
        meta: {
          query,
          market_count:     marketCount,
          kalshi_count:     (markets.kalshi  as unknown[]).length,
          polymarket_count: (markets.polymarket as unknown[]).length,
          credits_used:     5,
          as_of:            new Date().toISOString(),
        },
      });
    },
  },

  // ── 12. Topic Markets ────────────────────────────────────────────────────
  {
    name: "get_topic_markets",
    description:
      `Returns active markets for a curated topic tag, with an AI-synthesized summary of
what the collective market is pricing in. Cross-venue: always includes both Kalshi and Polymarket.
Cost: 3 credits.

WHEN TO USE: User asks about a broad topic area — "geopolitics", "crypto markets", "Trump markets",
"what's happening in US politics", "sports betting", "macro / rates". Use this over search_markets
when you want a curated view with AI interpretation, not just raw keyword matches.
WHEN NOT TO USE: For a specific market or keyword — use search_markets. For the full market
overview across all topics — use get_market_pulse.

Available tags and what they cover:
- geopolitics: Iran, China, Taiwan, Russia, Ukraine, NATO, Israel, nuclear, war, sanctions
- crypto: Bitcoin, Ethereum, Solana, altcoins, DeFi, NFTs, stablecoins
- trump: any market containing "Trump"
- us_politics: Congress, Senate, elections, SCOTUS, parties, White House, debt ceiling
- macro: Fed rate decisions, CPI, GDP, recession, FOMC, S&P 500, Treasury yields, tariffs
- sports: NBA, NFL, MLB, NHL, soccer, tennis, UFC, World Cup, Super Bowl

Response: summary (AI paragraph), markets array (both venues, sorted by volume), meta.

EXAMPLE PROMPTS:
- "What are the geopolitics markets saying about Iran?"
- "Show me crypto prediction markets"
- "What's the market saying about Trump right now?"
- "Any interesting macro / Fed markets?"
- "What are traders saying about the NBA playoffs?"`,
    inputSchema: {
      type: "object",
      properties: {
        tag: {
          type: "string",
          description: "Topic tag: crypto | geopolitics | trump | us_politics | macro | sports",
          enum: ["crypto", "geopolitics", "trump", "us_politics", "macro", "sports"],
        },
        limit: { type: "number", description: "Max markets to return (default 20, max 50)" },
      },
      required: ["tag"],
    },
    cost: 3,
    handler: async (args) => {
      const tag   = String(args.tag ?? "").toLowerCase();
      const limit = Math.min(Number(args.limit ?? 20), 50);

      // ── Keyword lists (mirrors alpha_scanner.py) ────────────────────────
      const TOPIC_KEYWORDS: Record<string, string[]> = {
        crypto: [
          "bitcoin","btc","ethereum","eth","solana","sol","xrp","ripple",
          "dogecoin","doge","crypto","blockchain","defi","nft","coinbase",
          "binance","stablecoin","avalanche","avax","chainlink","polygon",
          "cardano","memecoin","web3","tether","usdc","usdt","altcoin",
          "sui ","near ","aptos",
        ],
        geopolitics: [
          "iran","china","xi jinping","russia","ukraine","taiwan","nato",
          "north korea","kim jong","putin","zelensky","israel","gaza",
          "hamas","hezbollah","saudi","opec","nuclear","missile","ceasefire",
          "invasion","sanctions","middle east","south china sea","taiwan strait",
          "houthi","yemen","coup","syria","lebanon","india pakistan"," war "," war?","troops",
        ],
        trump: ["trump"],
        us_politics: [
          "congress","senate","house of representatives","democrat","republican",
          "gop","biden","harris","pelosi","schumer","mcconnell","supreme court",
          "scotus","election","midterm","primary","white house","potus",
          "debt ceiling","filibuster","federal budget","u.s. president","us president",
        ],
        macro: [
          "federal reserve","fed rate","interest rate","inflation"," cpi",
          " gdp","recession","unemployment","fomc","jerome powell",
          "rate cut","rate hike","treasury yield","s&p 500","s&p500",
          "nasdaq","stock market","tariff","trade war","fed funds",
        ],
        sports: [
          " nba"," nfl"," mlb"," nhl","soccer"," football","basketball",
          "baseball","tennis","golf"," ufc","world cup","super bowl",
          "playoffs","championship","premier league","la liga","serie a",
          "bundesliga","champions league",
        ],
      };

      const keywords = TOPIC_KEYWORDS[tag];
      if (!keywords) {
        return out({ error: `Unknown tag "${tag}". Valid tags: ${Object.keys(TOPIC_KEYWORDS).join(", ")}` });
      }

      async function readJsonLocal(p: string): Promise<Record<string, unknown>> {
        try { return JSON.parse(await readFile(p, "utf8")); } catch { return {}; }
      }
      const indexRaw = await readJsonLocal(ALL_MARKETS_PATH);
      const now = Date.now();

      // Match by pre-baked tags (if scanner has run with tagging) OR
      // fall back to real-time keyword matching on titles.
      const allMatches = ((indexRaw.markets ?? []) as Array<Record<string, unknown>>)
        .filter(m => {
          // Filter expired markets
          if (m.end_date) {
            try { if (new Date(m.end_date as string).getTime() <= now) return false; } catch {}
          }
          // Use pre-baked tags if available
          const tags = m.tags as string[] | undefined;
          if (tags && tags.length > 0) return tags.includes(tag);
          // Fallback: real-time keyword match
          const t = " " + String(m.title ?? "").toLowerCase() + " ";
          return keywords.some(kw => t.includes(kw));
        })
        .sort((a, b) => Number(b.volume_24h ?? 0) - Number(a.volume_24h ?? 0));

      // Guarantee cross-venue representation: take top half-limit from each venue,
      // then merge and re-sort by volume. This prevents one venue's high-volume
      // markets from crowding out the other entirely.
      const perVenue   = Math.ceil(limit / 2);
      const kalshiTop  = allMatches.filter(m => String(m.platform ?? "").toLowerCase() === "kalshi").slice(0, perVenue);
      const polyTop    = allMatches.filter(m => String(m.platform ?? "").toLowerCase() === "polymarket").slice(0, perVenue);
      const matches    = [...kalshiTop, ...polyTop]
        .sort((a, b) => Number(b.volume_24h ?? 0) - Number(a.volume_24h ?? 0));

      // Count by venue
      const kalshiCount     = kalshiTop.length;
      const polymarketCount = polyTop.length;

      // Build context for Haiku
      const marketList = matches.slice(0, 25).map(m => ({
        title:      m.title,
        venue:      String(m.platform ?? "").toUpperCase(),
        yes_price:  `${Math.round(Number(m.yes_price ?? 0) * 100)}¢`,
        volume_24h: fmtUSD(Number(m.volume_24h ?? 0)),
        end_date:   m.end_date ?? null,
      }));

      let summary = `${matches.length} ${tag} markets found across Kalshi and Polymarket.`;
      const anthropicKey = process.env.ANTHROPIC_API_KEY;
      if (anthropicKey && marketList.length > 0) {
        try {
          const { default: Anthropic } = await import("@anthropic-ai/sdk");
          const client = new Anthropic({ apiKey: anthropicKey });
          const msg = await client.messages.create({
            model:      "claude-haiku-4-5-20251001",
            max_tokens: 400,
            system:
              `You are a sharp prediction market analyst. Given a list of markets on a specific topic,
write 2-4 sentences summarizing what the collective market is pricing in.
Be specific: use names, prices (in cents = probability %), volumes.
Note any cross-venue price divergence between Kalshi and Polymarket on the same event.
Highlight the highest-volume or most interesting market.
Never use bullet points. Write in flowing sentences.`,
            messages: [{
              role: "user",
              content: `Topic: ${tag}\n\nMarkets:\n${JSON.stringify(marketList, null, 2)}\n\nWhat is the market pricing in on this topic?`,
            }],
          });
          const block = msg.content[0];
          if (block.type === "text") summary = block.text.trim();
        } catch (e) {
          summary = `${matches.length} ${tag} markets found. Synthesis unavailable: ${String(e)}`;
        }
      }

      return out({
        summary,
        tag,
        markets: matches,
        meta: {
          tag,
          total:            matches.length,
          kalshi_count:     kalshiCount,
          polymarket_count: polymarketCount,
          credits_used:     3,
          as_of:            new Date().toISOString(),
          data_age:         indexRaw.updated_at ?? null,
        },
      });
    },
  },
];

export const TOOL_MAP = new Map<string, Tool>(TOOLS.map(t => [t.name, t]));
