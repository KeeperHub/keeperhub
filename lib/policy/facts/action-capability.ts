import { Capability } from "../capabilities";
import { capabilityForWriteVerb } from "../capability-verbs";

/** Action types map to exactly one capability. */
export const ACTION_CAPABILITY: Readonly<Record<string, Capability>> = {
  "web3/transfer-funds": Capability.ASSET_TRANSFER_NATIVE,
  "web3/transfer-token": Capability.ASSET_TRANSFER_TOKEN,
  "web3/transfer-spl-token": Capability.ASSET_TRANSFER_TOKEN,
  "web3/approve-token": Capability.ASSET_APPROVE,
  "web3/write-contract": Capability.CONTRACT_WRITE,
  "web3/batch-write-contract": Capability.CONTRACT_WRITE,
  "web3/read-contract": Capability.CONTRACT_READ,
  "web3/sign-typed-data": Capability.ASSET_PERMIT,
  "web3/send-raw-solana-instruction": Capability.CONTRACT_WRITE,
  "web3/call-solana-program-anchor": Capability.CONTRACT_WRITE,
  "webhook/send-webhook": Capability.OFFCHAIN_HTTP,
  "HTTP Request": Capability.OFFCHAIN_HTTP,
  "Database Query": Capability.DATA_QUERY,
  "Trip Circuit Breaker": Capability.RUNTIME_CIRCUIT_BREAKER,
  "Reset Circuit Breaker": Capability.RUNTIME_CIRCUIT_BREAKER,
  "State Get": Capability.RUNTIME_STATE_READ,
  "State Set": Capability.RUNTIME_STATE_WRITE,
  "discord/send-message": Capability.OFFCHAIN_NOTIFY,
  "slack/send-slack-message": Capability.OFFCHAIN_NOTIFY,
  "telegram/send-message": Capability.OFFCHAIN_NOTIFY,
  "sendgrid/send-email": Capability.OFFCHAIN_NOTIFY,
  "resend/send-email": Capability.OFFCHAIN_NOTIFY,
};
/**
 * Reads, recognised before writes.
 *
 * Order matters more than it looks. "pool1-deposit-index" reads an index and
 * "vault-max-deposit" reads a ceiling, yet both contain "deposit". Classifying
 * on the write verb first would file them as supplies and let a spending rule
 * fire on a read, so a read is identified first and everything else falls
 * through to the write verbs.
 */
const READ_PATTERNS: readonly RegExp[] = [
  /\/(get|check|list|query|read|calc|preview|fetch|is|has)-/,
  /-(preview|max|total|min)-/,
  /-(info|rate|balance|limit|index|separator|cabinet|status|owners|supply|amount|price|decimals|symbol|allowance|nonce)$/,
  /\/total-/,
];

/** Whether an action only reads. Shared with the coverage test so the two agree. */
export function isReadAction(actionType: string): boolean {
  return READ_PATTERNS.some((pattern) => pattern.test(actionType));
}

/**
 * The capability an action exercises, or null when it has no policy meaning.
 *
 * A write-capable action returning null would be invisible to every rule, so
 * the coverage test fails the build on one rather than letting it pass unseen.
 */
export function capabilityForAction(actionType: string): Capability | null {
  const direct = ACTION_CAPABILITY[actionType];
  if (direct) {
    return direct;
  }
  if (isReadAction(actionType)) {
    return Capability.CONTRACT_READ;
  }
  const verb = capabilityForWriteVerb(actionType);
  if (verb) {
    return verb;
  }
  // A protocol action naming no recognised verb still writes to a contract, so
  // it is governed as a contract write rather than left ungoverned.
  if (actionType.includes("/") && !actionType.startsWith("web3/")) {
    return Capability.CONTRACT_WRITE;
  }
  return null;
}
