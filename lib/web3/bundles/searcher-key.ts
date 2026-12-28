import "server-only";
import { hkdfSync } from "node:crypto";
import { ethers } from "ethers";
import { ErrorCategory, logSystemWarn } from "@/lib/logging";
import {
  SECP256K1_ORDER,
  type SearcherKeyState,
  searcherKeyHex,
  searcherKeyState,
} from "./searcher-key-state";

/** The searcher key is missing or malformed. Never carries the value. */
export class SearcherKeyError extends Error {
  override readonly name = "SearcherKeyError" as const;
  readonly reason: Exclude<SearcherKeyState, "ok">;

  constructor(reason: Exclude<SearcherKeyState, "ok">) {
    super("BUNDLE_SEARCHER_PRIVATE_KEY is missing or not a 32-byte hex key");
    this.reason = reason;
  }
}

const INFO_PREFIX = "keeperhub-bundle-searcher:v1:";
// 16 bytes past the key length, so the reduction below is unbiased in practice.
const DERIVED_BYTES = 48;
export const ORG_CACHE_MAX = 1000;

/**
 * The organization's searcher key: HKDF-SHA256 over the master key (empty salt,
 * info "keeperhub-bundle-searcher:v1:<orgId>"), reduced into [1, n - 1].
 */
export function deriveSearcherKey(
  masterHex: string,
  organizationId: string
): string {
  const okm = hkdfSync(
    "sha256",
    Buffer.from(masterHex, "hex"),
    Buffer.alloc(0),
    Buffer.from(`${INFO_PREFIX}${organizationId}`, "utf8"),
    DERIVED_BYTES
  );
  const wide = BigInt(`0x${Buffer.from(okm).toString("hex")}`);
  const scalar = (wide % (SECP256K1_ORDER - BigInt(1))) + BigInt(1);
  return `0x${scalar.toString(16).padStart(64, "0")}`;
}

let cache: { master: string; wallets: Map<string, ethers.Wallet> } | undefined;

/**
 * The organization's searcher wallet, which only signs the X-Flashbots-Signature
 * header: each organization has its own identity at builders. It holds no funds
 * and never signs a transaction; the master key itself never signs.
 */
export function getOrgSearcherWallet(
  organizationId: string,
  raw: string | undefined = process.env.BUNDLE_SEARCHER_PRIVATE_KEY
): ethers.Wallet {
  const master = searcherKeyHex(raw);
  if (master === undefined) {
    const state = searcherKeyState(raw);
    throw new SearcherKeyError(state === "ok" ? "invalid" : state);
  }
  if (cache?.master !== master) {
    cache = { master, wallets: new Map() };
  }
  const { wallets } = cache;
  // Least recently used first: a hit moves to the end, a full cache drops the first.
  let wallet = wallets.get(organizationId);
  if (wallet) {
    wallets.delete(organizationId);
  } else {
    wallet = new ethers.Wallet(deriveSearcherKey(master, organizationId));
    if (wallets.size >= ORG_CACHE_MAX) {
      const oldest = wallets.keys().next().value;
      if (oldest !== undefined) {
        wallets.delete(oldest);
      }
    }
  }
  wallets.set(organizationId, wallet);
  return wallet;
}

/** The organization's searcher wallet, or undefined (never a throw) when it cannot be had: the send then goes unsigned. */
export function findOrgSearcherWallet(
  organizationId: string,
  raw: string | undefined = process.env.BUNDLE_SEARCHER_PRIVATE_KEY
): ethers.Wallet | undefined {
  try {
    return getOrgSearcherWallet(organizationId, raw);
  } catch (error) {
    if (!(error instanceof SearcherKeyError)) {
      logSystemWarn(
        ErrorCategory.CONFIGURATION,
        "[Bundle] Could not load the searcher key for builder requests",
        error
      );
    }
    return;
  }
}
