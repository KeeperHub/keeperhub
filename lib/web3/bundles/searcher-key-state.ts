// Whether the platform searcher key is usable, without reading it into a wallet.
// No server-only import: the save checks and GET /api/features read it too.

const KEY_RE = /^(0x)?[0-9a-fA-F]{64}$/;
const HEX_PREFIX_RE = /^0x/;

/** The order of secp256k1: a private key is in [1, n - 1]. */
export const SECP256K1_ORDER = BigInt(
  "0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141"
);

export type SearcherKeyState = "ok" | "missing" | "invalid";

/** The key's bare hex (no 0x), or undefined when unusable. Never logged. */
export function searcherKeyHex(raw: string | undefined): string | undefined {
  const value = raw?.trim() ?? "";
  if (!KEY_RE.test(value)) {
    return;
  }
  const hex = value.replace(HEX_PREFIX_RE, "");
  const scalar = BigInt(`0x${hex}`);
  return scalar > BigInt(0) && scalar < SECP256K1_ORDER ? hex : undefined;
}

/** BUNDLE_SEARCHER_PRIVATE_KEY: ok, missing (unset or blank) or invalid. */
export function searcherKeyState(
  raw: string | undefined = process.env.BUNDLE_SEARCHER_PRIVATE_KEY
): SearcherKeyState {
  if ((raw?.trim() ?? "") === "") {
    return "missing";
  }
  return searcherKeyHex(raw) === undefined ? "invalid" : "ok";
}
