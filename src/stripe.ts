/**
 * stripe.ts — Stripe Checkout + webhook integration for Veynor MCP
 *
 * Flow:
 *   1. Agent or user calls POST /stripe/checkout  { api_key, price_id }
 *      → Returns a Stripe Checkout URL for the user to open in their browser
 *
 *   2. After successful payment, Stripe calls POST /stripe/webhook
 *      → We verify the signature, extract the api_key from metadata,
 *        and upgrade the key's tier based on the price_id purchased.
 *
 * Price → Tier mapping:
 *   STRIPE_ADVANCED_PRICE_ID  →  "advanced"  (2,000 credits/mo, $29)
 *   STRIPE_PRO_PRICE_ID       →  "pro"       (10,000 credits/mo, $89)
 */

import Stripe from "stripe";
import type { Request, Response, Router } from "express";
import { Router as createRouter } from "express";
import { validateKey, upgradeTier, findKeyByEmail, type Tier } from "./auth.js";

// ── Config ────────────────────────────────────────────────────────────────────

const STRIPE_SECRET_KEY    = process.env.STRIPE_SECRET_KEY    ?? "";
const STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET ?? "";
const STRIPE_ADVANCED_PRICE_ID = process.env.STRIPE_ADVANCED_PRICE_ID ?? "";
const STRIPE_PRO_PRICE_ID      = process.env.STRIPE_PRO_PRICE_ID      ?? "";

if (!STRIPE_SECRET_KEY) {
  console.warn("[Stripe] ⚠️  STRIPE_SECRET_KEY not set — billing endpoints disabled.");
}

// Stripe SDK instance
const stripe = STRIPE_SECRET_KEY
  ? new Stripe(STRIPE_SECRET_KEY, { apiVersion: "2023-10-16" })
  : null;

// Map Stripe price IDs → our internal tier names
const PRICE_TO_TIER: Record<string, Tier> = {
  [STRIPE_ADVANCED_PRICE_ID]: "advanced",
  [STRIPE_PRO_PRICE_ID]:      "pro",
};

// ── Router ────────────────────────────────────────────────────────────────────

export function createStripeRouter(): Router {
  const router = createRouter();

  // ── POST /stripe/checkout ─────────────────────────────────────────────────
  //
  // Creates a Stripe Checkout session and returns the URL.
  // The api_key is stored in the session metadata so the webhook can look it up.
  //
  // Body: { api_key: string, price_id: string, success_url?: string, cancel_url?: string }

  router.post("/checkout", async (req: Request, res: Response) => {
    if (!stripe) {
      res.status(503).json({ error: "Stripe not configured on this server." });
      return;
    }

    const { api_key, price_id, success_url, cancel_url } = req.body as {
      api_key?: string;
      price_id?: string;
      success_url?: string;
      cancel_url?: string;
    };

    if (!api_key) {
      res.status(400).json({ error: "api_key is required." });
      return;
    }
    if (!price_id) {
      res.status(400).json({ error: "price_id is required. Use the Advanced or Pro price ID from https://veynor.xyz/pricing" });
      return;
    }

    const tier = PRICE_TO_TIER[price_id];
    if (!tier) {
      res.status(400).json({
        error: "Unknown price_id.",
        valid_price_ids: {
          advanced: STRIPE_ADVANCED_PRICE_ID || "(not configured)",
          pro:      STRIPE_PRO_PRICE_ID      || "(not configured)",
        },
      });
      return;
    }

    // Validate the key exists before charging anyone
    let keyRecord;
    try {
      keyRecord = validateKey(api_key);
    } catch {
      res.status(401).json({ error: "Invalid or expired API key." });
      return;
    }

    try {
      const session = await stripe.checkout.sessions.create({
        mode: "subscription",
        payment_method_types: ["card"],
        line_items: [{ price: price_id, quantity: 1 }],
        metadata: {
          api_key,               // stored so webhook can upgrade the right key
          tier,
          email: keyRecord.email,
        },
        customer_email: keyRecord.email,
        success_url: success_url ?? "https://veynor.xyz/agents?upgraded=true",
        cancel_url:  cancel_url  ?? "https://veynor.xyz/agents#pricing",
      });

      res.json({
        checkout_url: session.url,
        session_id:   session.id,
        tier,
        message: `Open the checkout_url in your browser to complete your upgrade to ${tier}.`,
      });
    } catch (e) {
      console.error("[Stripe] Checkout error:", e);
      res.status(500).json({ error: `Stripe error: ${String(e)}` });
    }
  });

  // ── POST /stripe/webhook ──────────────────────────────────────────────────
  //
  // Stripe sends events here. We only care about checkout.session.completed.
  // IMPORTANT: This route needs the raw body, so it must be registered BEFORE
  // express.json() runs on it. We handle that in index.ts by mounting this
  // router with express.raw({ type: "application/json" }) on /stripe/webhook.

  router.post(
    "/webhook",
    // express.raw is applied per-route in index.ts (see mountStripeRoutes)
    async (req: Request, res: Response) => {
      if (!stripe) {
        res.status(503).send("Stripe not configured.");
        return;
      }

      const sig = req.headers["stripe-signature"] as string | undefined;
      if (!sig) {
        res.status(400).send("Missing stripe-signature header.");
        return;
      }

      let event: Stripe.Event;
      try {
        // req.body must be the raw Buffer here (see index.ts mounting)
        event = stripe.webhooks.constructEvent(req.body as Buffer, sig, STRIPE_WEBHOOK_SECRET);
      } catch (e) {
        console.error("[Stripe] Webhook signature verification failed:", e);
        res.status(400).send(`Webhook error: ${String(e)}`);
        return;
      }

      // Handle the event
      if (event.type === "checkout.session.completed") {
        const session = event.data.object as Stripe.Checkout.Session;
        const meta = session.metadata ?? {};
        const apiKey = meta.api_key;
        const tier   = meta.tier as Tier | undefined;

        if (!apiKey || !tier) {
          console.warn("[Stripe] Webhook: missing api_key or tier in metadata, skipping.");
          res.json({ received: true });
          return;
        }

        // Validate the tier is a known value (defensive)
        const validTiers: Tier[] = ["free", "advanced", "pro", "internal"];
        if (!validTiers.includes(tier)) {
          console.warn(`[Stripe] Webhook: unknown tier "${tier}", skipping.`);
          res.json({ received: true });
          return;
        }

        try {
          upgradeTier(apiKey, tier);
          console.log(`[Stripe] ✅ Upgraded key ${apiKey.slice(0, 20)}... → ${tier} (email: ${meta.email})`);
        } catch (e) {
          console.error(`[Stripe] Failed to upgrade key ${apiKey}: ${e}`);
          // Still return 200 — Stripe will retry if we return non-2xx
        }
      }

      // Return 200 for all event types we don't explicitly handle
      res.json({ received: true });
    }
  );

  // ── GET /stripe/plans ─────────────────────────────────────────────────────
  //
  // Returns available plans and their price IDs — for agents to inspect before
  // initiating a checkout. No auth required.

  router.get("/plans", (_req: Request, res: Response) => {
    res.json({
      plans: [
        {
          name:           "Advanced",
          tier:           "advanced",
          price_usd:      29,
          credits_per_month: 2000,
          price_id:       STRIPE_ADVANCED_PRICE_ID || "(not configured)",
          description:    "2,000 credits/month. Ideal for power users and small teams.",
        },
        {
          name:           "Pro",
          tier:           "pro",
          price_usd:      89,
          credits_per_month: 10000,
          price_id:       STRIPE_PRO_PRICE_ID || "(not configured)",
          description:    "10,000 credits/month. For high-frequency agents and trading desks.",
        },
      ],
      upgrade_instructions: "POST /stripe/checkout with { api_key, price_id } to get a Checkout URL.",
    });
  });

  return router;
}
