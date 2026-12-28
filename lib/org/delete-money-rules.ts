import { NATIVE_MIRROR_TOKEN_ADDRESS } from "@/lib/wallet/build-withdrawable-assets";

/**
 * Which money left in an organization's wallets stops it from being deleted.
 * A wallet can almost never be emptied to zero, so small amounts are accepted.
 */

const ACCEPTED_USD = 5;
// A rest that costs a good part of its worth to move is not worth moving.
const FEES_WORTH_MOVING = 5;
const TRAILING_ZEROS = /0+$/;
const MAX_PLACES = 18;

// About 5 dollars in each network's own coin, at the prices of 2026-12-28.
// Fixed, so a coin's price being unreadable never decides. Networks left out
// only have the fee rule.
const ACCEPTED_COINS: Readonly<Record<number, number>> = {
  1: 0.0032, // Ethereum
  10: 0.0032, // Optimism
  56: 0.011, // BNB Chain
  101: 0.085, // Solana
  130: 0.0032, // Unichain
  137: 90, // Polygon
  999: 0.07, // HyperEVM
  4663: 0.0032, // Robinhood Chain
  5031: 32, // Somnia
  5042: 5, // Arc, a dollar coin
  8453: 0.0032, // Base
  9745: 215, // Plasma
  16661: 75, // 0G
  42161: 0.0032, // Arbitrum
  43114: 0.9, // Avalanche
};

export type Price =
  | { kind: "known"; usd: number }
  /** The source does not know the asset, or does not cover its network. */
  | { kind: "none" }
  /** The source should know it but did not say. */
  | { kind: "unreadable" };

export type Holding = {
  chainId: number;
  /** Absent for the network's own coin. */
  tokenAddress?: string;
  decimals: number;
  raw: bigint;
};

export type Verdict = "accepted" | "blocks" | "confirm" | "unreadable";

/** A raw amount as a number; exact enough for a limit of a few dollars. */
export function amountOf(raw: bigint, decimals: number): number {
  return Number(raw) / 10 ** decimals;
}

/** The exact amount as text, whatever number of decimals a token claims. */
export function amountText(raw: bigint, decimals: number): string {
  const digits = raw.toString().padStart(decimals + 1, "0");
  const split = digits.length - decimals;
  const rest = digits.slice(split).replace(TRAILING_ZEROS, "");
  return rest ? `${digits.slice(0, split)}.${rest}` : digits.slice(0, split);
}

/** An amount to send, rounded up to two digits and never as "1e-7". */
export function amountToSend(amount: number): string {
  const places = Math.min(
    Math.max(0, 1 - Math.floor(Math.log10(amount))),
    MAX_PLACES
  );
  const factor = 10 ** places;
  // The small part keeps 0.0040 from becoming 0.0041.
  return (Math.ceil(amount * factor - 1e-6) / factor).toFixed(places);
}

/** Whether this token is the network's own coin under another address. */
export function isNativeMirror(chainId: number, tokenAddress: string): boolean {
  return (
    NATIVE_MIRROR_TOKEN_ADDRESS.get(chainId)?.toLowerCase() ===
    tokenAddress.toLowerCase()
  );
}

/**
 * The price a token counts with. `answered` is false when the source could not
 * be asked; `covered` says whether it knows the network at all.
 */
export function tokenPrice(token: {
  usd: number | undefined;
  answered: boolean;
  covered: boolean;
  onOurList: boolean;
  isStablecoin: boolean;
}): Price {
  if (token.usd !== undefined) {
    return { kind: "known", usd: token.usd };
  }
  if (token.onOurList && token.isStablecoin) {
    return { kind: "known", usd: 1 };
  }
  if (token.covered && (token.onOurList || !token.answered)) {
    return { kind: "unreadable" };
  }
  return { kind: "none" };
}

/** `fee` is what withdrawing the coin costs now, in the coin itself. */
export function judgeCoin(holding: Holding, fee: number): Verdict {
  if (holding.raw === BigInt(0)) {
    return "accepted";
  }
  const accepted = Math.max(
    ACCEPTED_COINS[holding.chainId] ?? 0,
    fee * FEES_WORTH_MOVING
  );
  return amountOf(holding.raw, holding.decimals) < accepted
    ? "accepted"
    : "blocks";
}

/** `feeUsd` is what withdrawing this token costs now; 0 when unknown. */
export function judgeToken(
  holding: Holding,
  price: Price,
  feeUsd: number
): Verdict {
  if (holding.raw === BigInt(0)) {
    return "accepted";
  }
  if (price.kind === "unreadable") {
    return "unreadable";
  }
  if (price.kind === "none") {
    return "confirm";
  }
  const worth = amountOf(holding.raw, holding.decimals) * price.usd;
  return worth < Math.max(ACCEPTED_USD, feeUsd * FEES_WORTH_MOVING)
    ? "accepted"
    : "blocks";
}
