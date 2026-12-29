/**
 * What is needed to read balances from any network, shared by the app and the
 * wallet clean-up script.
 */

export const SOLANA_MAINNET_CHAIN_ID = 101;

// Tempo has no native token. eth_getBalance there returns a fixed placeholder
// for every address, so only its ERC-20 balances are meaningful.
export const CHAINS_WITHOUT_NATIVE_BALANCE: ReadonlySet<number> = new Set([
  4217, // Tempo
  42_431, // Tempo testnet
]);

const HEX_QUANTITY = /^0x[0-9a-f]*$/i;
const HEX_PREFIX = /^0x/;

/**
 * Parses a JSON-RPC hex quantity. "0x" (an empty eth_call return, for example
 * from an address with no contract) counts as zero. Returns undefined for
 * anything that is not hex, so the caller treats it as an unknown balance.
 */
export function parseHexQuantity(value: unknown): bigint | undefined {
  if (typeof value !== "string" || !HEX_QUANTITY.test(value)) {
    return;
  }
  return value === "0x" ? BigInt(0) : BigInt(value);
}

export function encodeBalanceOfCall(address: string): string {
  return `0x70a08231${address.toLowerCase().replace(HEX_PREFIX, "").padStart(64, "0")}`;
}

export type TokenAccount = {
  account?: {
    data?: { parsed?: { info?: { tokenAmount?: { amount?: string } } } };
  };
};
