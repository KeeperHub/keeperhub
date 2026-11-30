import "server-only";

import { getStepImporter } from "@/lib/step-registry";
import type { SystemActionType } from "@/lib/workflow/executor/system-action-types";
import { LEGACY_ACTION_MAPPINGS } from "@/plugins/legacy-mappings";

// Built-in steps that neither call out nor change state; Database Query is judged by its SQL below.
const NEUTRAL_SYSTEM_STEPS = [
  "Condition",
  "For Each",
  "Collect",
  "State Get",
] as const satisfies readonly SystemActionType[];

/** Plugin actions that neither act nor cost: reads (RPC, free public APIs) and logic or data steps. */
export const NEUTRAL_PLUGIN_ACTIONS: ReadonlySet<string> = new Set([
  // Logic and data, no outbound request.
  "data/compare-arrays",
  "data/encode",
  "data/extract-fields",
  "data/filter",
  "data/flatten-findings",
  "data/hash",
  "data/static-config",
  "math/aggregate",
  "math/compare-tolerance",
  "math/consensus-tolerance",
  "math/format-number",
  "math/treasury-runway",
  // Hedera's public mirror node.
  "hedera/verify-message",
  // Chain reads through the RPC, and free public lookups (4byte, a GitHub list).
  "web3/read-contract",
  "web3/batch-read-contract",
  "web3/check-balance",
  "web3/check-token-balance",
  "web3/check-allowance",
  "web3/check-approval-exploits",
  "web3/decode-calldata",
  "web3/get-nonce",
  "web3/get-transaction",
  "web3/get-spl-token-balance",
  "web3/query-events",
  "web3/query-transactions",
  "web3/query-solana-program-events",
  "web3/read-solana-account",
  "web3/read-solana-program-anchor",
  "evm-chain/chain-info",
  "evm-chain/eth-balance",
  "evm-chain/erc20-balance",
  "evm-chain/gas-price",
  "robinhood/get-stock-price",
  "robinhood/get-stock-position",
  "robinhood/stock-market-status",
  // Free read APIs: Blockscout, CoW's order book, Hyperliquid's info endpoint, Safe's transaction service.
  "blockscout/get-address-balance",
  "blockscout/get-address-info",
  "blockscout/get-address-counters",
  "blockscout/get-transaction",
  "blockscout/get-token-info",
  "cowswap/get-quote",
  "cowswap/get-order-status",
  "cowswap/get-account-orders",
  "cowswap/get-trades",
  "hyperliquid/clearinghouse-state",
  "hyperliquid/vault-details",
  "hyperliquid/validator-summaries",
  "hyperliquid/funding-history",
  "hyperliquid/spot-deploy-state",
  "hyperliquid/referral",
  "hyperliquid/sub-accounts",
  "hyperliquid/active-asset-data",
  "safe/get-pending-transactions",
  // Reads of the customer's own account: Predge's free signal, KeeperHub credit, Clerk, Webflow, an agent card.
  "predge/read-signal",
  "agent-gateway/check-credit",
  "clerk/get-user",
  "webflow/list-sites",
  "webflow/get-site",
  "lucid/discover-agent",
]);

const NEUTRAL_STEPS: ReadonlySet<string> = new Set([
  ...NEUTRAL_SYSTEM_STEPS,
  ...NEUTRAL_PLUGIN_ACTIONS,
]);

// One SELECT or SHOW on the raw text: no comment, second statement, U& escape, INTO, ANALYZE or row lock.
const READ_START_RE = /^(select|show)\b/i;
const NOT_READ_RE =
  /--|\/\*|;|u&|into\b|\banaly[sz]e\b|for\s+(update|share|no\s+key\s+update|key\s+share)\b/i;
const TRAILING_SEMICOLONS_RE = /[;\s]+$/;

/** Whether a Database Query's SQL only reads (a function it calls with side effects is not seen). */
export function isReadOnlyQuery(query: unknown): boolean {
  if (typeof query !== "string") {
    return false;
  }
  const sql = query.trim().replace(TRAILING_SEMICOLONS_RE, "");
  return READ_START_RE.test(sql) && !NOT_READ_RE.test(sql);
}

/** Whether a step of this type that ran acted or cost something; `query` is a Database Query step's SQL. */
export function stepActsOrCosts(nodeType: string, query?: unknown): boolean {
  const type = LEGACY_ACTION_MAPPINGS[nodeType] ?? nodeType;
  if (NEUTRAL_STEPS.has(type)) {
    return false;
  }
  if (type === "Database Query") {
    return !isReadOnlyQuery(query);
  }
  // A protocol's read action, as the generated step registry routes it; anything else counts.
  return getStepImporter(type)?.stepFunction !== "protocolReadStep";
}
