import "server-only";

/** Unset or invalid: one wallet per org, the primary. */
const DEFAULT_MAX_ORG_EVM_WALLETS = 1;
const WHOLE_NUMBER = /^\d+$/;

/** Most EVM wallets an org may hold, the primary included (MAX_ORG_EVM_WALLETS). */
export function maxOrgEvmWallets(): number {
  const raw = process.env.MAX_ORG_EVM_WALLETS?.trim() ?? "";
  if (!WHOLE_NUMBER.test(raw)) {
    return DEFAULT_MAX_ORG_EVM_WALLETS;
  }
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 1
    ? value
    : DEFAULT_MAX_ORG_EVM_WALLETS;
}
