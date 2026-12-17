import "server-only";

import { getStepImporter } from "@/lib/step-registry";
import type { SystemActionType } from "@/lib/workflow/executor/system-action-types";
import { LEGACY_ACTION_MAPPINGS } from "@/plugins/legacy-mappings";

// Built-in steps that neither call out nor change state; Database Query always counts (a SELECT can call any function).
const NEUTRAL_SYSTEM_STEPS = [
  "Condition",
  "For Each",
  "Collect",
  "State Get",
] as const satisfies readonly SystemActionType[];

// Logic and data plugin actions: no outbound request.
const LOGIC_PLUGIN_ACTIONS = [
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
];

// Reads at hosts KeeperHub picks (its RPCs, fixed public APIs); a user's own RPC URL can stand in for the RPC.
const READ_PLUGIN_ACTIONS = [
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
  "robinhood/get-stock-price",
  "robinhood/get-stock-position",
  "robinhood/stock-market-status",
  // Free read APIs: CoW's order book, Hyperliquid's info endpoint, Safe's transaction service.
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
  // Reads of the customer's own account: KeeperHub credit, Clerk, Webflow.
  "agent-gateway/check-credit",
  "clerk/get-user",
  "webflow/list-sites",
  "webflow/get-site",
];

/** Plugin actions that neither act nor cost: logic or data steps, and reads at hosts KeeperHub picks. */
export const NEUTRAL_PLUGIN_ACTIONS: ReadonlySet<string> = new Set([
  ...LOGIC_PLUGIN_ACTIONS,
  ...READ_PLUGIN_ACTIONS,
]);

const LOGIC_STEPS: ReadonlySet<string> = new Set([
  ...NEUTRAL_SYSTEM_STEPS,
  ...LOGIC_PLUGIN_ACTIONS,
]);

/**
 * Whether a step of this type that ran acted or cost something. With `ownRpc` (the run's organization has an RPC
 * endpoint of its own), a read may have gone to its server, so only logic and data steps stay neutral.
 */
export function stepActsOrCosts(nodeType: string, ownRpc: boolean): boolean {
  const type = LEGACY_ACTION_MAPPINGS[nodeType] ?? nodeType;
  if (LOGIC_STEPS.has(type)) {
    return false;
  }
  if (ownRpc) {
    return true;
  }
  if (NEUTRAL_PLUGIN_ACTIONS.has(type)) {
    return false;
  }
  // A protocol's read action, as the generated step registry routes it; anything else counts.
  return getStepImporter(type)?.stepFunction !== "protocolReadStep";
}
