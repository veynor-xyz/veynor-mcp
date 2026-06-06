/**
 * keygen.ts — CLI for managing Veynor MCP API keys
 *
 * Usage:
 *   npm run keygen create <email> [tier] [name]
 *   npm run keygen list
 *   npm run keygen revoke <key>
 *   npm run keygen stats <key>
 *   npm run keygen upgrade <key> <tier>
 *
 * Tiers: free (500 credits/mo) | pro (50,000 credits/mo) | internal (unlimited)
 */

import { createKey, listKeys, revokeKey, getKeyStats, upgradeTier } from "../src/auth.js";
import { fileURLToPath } from "url";
import { dirname } from "path";

const __dirname = dirname(fileURLToPath(import.meta.url));

const [,, command, ...cmdArgs] = process.argv;

function printTable(keys: ReturnType<typeof listKeys>) {
  if (keys.length === 0) {
    console.log("No API keys found.");
    return;
  }
  console.log("\n" + "─".repeat(100));
  console.log(
    "KEY".padEnd(38) +
    "EMAIL".padEnd(28) +
    "TIER".padEnd(10) +
    "ACTIVE".padEnd(8) +
    "CREDITS USED".padEnd(14) +
    "TOTAL CALLS"
  );
  console.log("─".repeat(100));
  for (const k of keys) {
    console.log(
      k.key.padEnd(38) +
      k.email.padEnd(28) +
      k.tier.padEnd(10) +
      String(k.active).padEnd(8) +
      String(k.credits_used).padEnd(14) +
      String(k.total_calls)
    );
  }
  console.log("─".repeat(100) + "\n");
}

switch (command) {
  case "create": {
    const [email, tier = "free", ...nameParts] = cmdArgs;
    if (!email) {
      console.error("Usage: npm run keygen create <email> [tier] [name]");
      process.exit(1);
    }
    const validTiers = ["free", "advanced", "pro", "internal"];
    if (!validTiers.includes(tier)) {
      console.error(`Invalid tier "${tier}". Choose: ${validTiers.join(", ")}`);
      process.exit(1);
    }
    const name = nameParts.join(" ") || undefined;
    const key = createKey(email, tier as "free" | "advanced" | "pro" | "internal", name);
    console.log("\n✅ API Key Created\n");
    console.log(`  Key:    ${key.key}`);
    console.log(`  Email:  ${key.email}`);
    console.log(`  Tier:   ${key.tier}`);
    console.log(`  Name:   ${key.name ?? "(none)"}`);
    console.log(`\n⚠️  Store this key safely. It will not be shown again.\n`);
    break;
  }

  case "list": {
    const keys = listKeys();
    printTable(keys);
    console.log(`Total: ${keys.length} keys (${keys.filter(k => k.active).length} active)`);
    break;
  }

  case "revoke": {
    const [key] = cmdArgs;
    if (!key) {
      console.error("Usage: npm run keygen revoke <key>");
      process.exit(1);
    }
    revokeKey(key);
    console.log(`✅ Key revoked: ${key}`);
    break;
  }

  case "stats": {
    const [key] = cmdArgs;
    if (!key) {
      console.error("Usage: npm run keygen stats <key>");
      process.exit(1);
    }
    const stats = getKeyStats(key);
    console.log("\n📊 Key Stats\n");
    console.log(`  Key:               ${key}`);
    console.log(`  Tier:              ${stats.tier}`);
    console.log(`  Credits used:      ${stats.credits_used}`);
    console.log(`  Credits remaining: ${stats.credits_remaining === -1 ? "unlimited" : stats.credits_remaining}`);
    console.log(`  Monthly limit:     ${stats.credits_limit === -1 ? "unlimited" : stats.credits_limit}`);
    console.log(`  Total calls:       ${stats.total_calls}`);
    console.log(`  Last used:         ${stats.last_used ?? "never"}\n`);
    break;
  }

  case "upgrade": {
    const [key, newTier] = cmdArgs;
    if (!key || !newTier) {
      console.error("Usage: npm run keygen upgrade <key> <tier>");
      process.exit(1);
    }
    const validTiers = ["free", "advanced", "pro", "internal"];
    if (!validTiers.includes(newTier)) {
      console.error(`Invalid tier "${newTier}". Choose: ${validTiers.join(", ")}`);
      process.exit(1);
    }
    try {
      upgradeTier(key, newTier as "free" | "advanced" | "pro" | "internal");
      console.log(`✅ Key ${key.slice(0, 20)}... upgraded to ${newTier}`);
    } catch (e) {
      console.error(String(e));
      process.exit(1);
    }
    break;
  }

  default: {
    console.log(`
Veynor MCP Key Manager

Commands:
  create <email> [tier] [name]   Create a new API key
  list                           List all keys
  revoke <key>                   Revoke a key
  stats <key>                    Show usage stats for a key
  upgrade <key> <tier>           Change a key's tier

Tiers:
  free      100 credits/month
  advanced  2,000 credits/month  ($29/mo)
  pro       10,000 credits/month ($89/mo)
  internal  Unlimited (for your own use)

Tool credit costs:
  get_whale_feed      2 credits
  get_top_markets     1 credit
  get_market          1 credit
  get_alpha_signals   3 credits
  search_markets      1 credit
  get_usage           0 credits (free)
    `);
    break;
  }
}
