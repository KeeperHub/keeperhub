import "server-only";

import { isSolanaChain } from "@/lib/rpc/solana-chains";
import { safeFetch } from "@/lib/safe-fetch";
import { DEFILLAMA_CHAIN_SLUGS } from "@/lib/scan/price/defillama";

const FETCH_TIMEOUT_MS = 4000;
const MAX_COINS = 60;

/** DefiLlama's stand-in for a chain's own coin. */
const NATIVE_SENTINEL = "0x0000000000000000000000000000000000000000";

export type PriceRequest = {
  chainId: number;
  /** Absent for the chain's native coin. */
  tokenAddress?: string;
};

type DefillamaCoinsResponse = {
  coins?: Record<string, { price?: number }>;
};

// A Solana mint means another token in another case; an EVM address does not.
function assetAddress({ chainId, tokenAddress }: PriceRequest): string {
  const address = tokenAddress ?? NATIVE_SENTINEL;
  return isSolanaChain(chainId) ? address : address.toLowerCase();
}

/** The key both sides of the wire agree on for one asset. */
export function priceKey(chainId: number, tokenAddress?: string): string {
  return `${chainId}:${assetAddress({ chainId, tokenAddress })}`;
}

function coinId(request: PriceRequest): string | null {
  const slug = DEFILLAMA_CHAIN_SLUGS[request.chainId];
  if (!slug) {
    return null;
  }
  return `${slug}:${assetAddress(request)}`;
}

export type PriceAnswer = {
  prices: Record<string, number>;
  /** False when DefiLlama did not answer, so a missing price says nothing. */
  answered: boolean;
};

/** Like fetchAssetPrices for any number of assets, and says if it was answered. */
export async function askAssetPrices(
  requests: PriceRequest[]
): Promise<PriceAnswer> {
  const batches: PriceRequest[][] = [];
  for (let start = 0; start < requests.length; start += MAX_COINS) {
    batches.push(requests.slice(start, start + MAX_COINS));
  }
  const answers = await Promise.all(batches.map(askBatch));
  return {
    prices: Object.assign({}, ...answers.map(({ prices }) => prices)),
    answered: answers.every(({ answered }) => answered),
  };
}

/**
 * Current USD prices for a batch of assets, as one upstream call.
 *
 * An asset DefiLlama does not know about is left out of the result rather
 * than priced at zero: a wallet total has to be able to say what it could
 * not account for instead of quietly understating itself.
 */
export async function fetchAssetPrices(
  requests: PriceRequest[]
): Promise<Record<string, number>> {
  return (await askBatch(requests)).prices;
}

async function askBatch(requests: PriceRequest[]): Promise<PriceAnswer> {
  const byCoinId = new Map<string, string[]>();
  for (const request of requests.slice(0, MAX_COINS)) {
    const id = coinId(request);
    if (!id) {
      continue;
    }
    const keys = byCoinId.get(id) ?? [];
    keys.push(priceKey(request.chainId, request.tokenAddress));
    byCoinId.set(id, keys);
  }
  if (byCoinId.size === 0) {
    return { prices: {}, answered: true };
  }

  const url = `https://coins.llama.fi/prices/current/${[...byCoinId.keys()].join(",")}`;
  try {
    const response = await safeFetch(url, {
      plugin: "wallet-asset-prices",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!response.ok) {
      return { prices: {}, answered: false };
    }
    const data = (await response.json()) as DefillamaCoinsResponse;
    const prices: Record<string, number> = {};
    for (const [id, keys] of byCoinId) {
      const price = data.coins?.[id]?.price;
      if (typeof price !== "number" || !Number.isFinite(price) || price <= 0) {
        continue;
      }
      for (const key of keys) {
        prices[key] = price;
      }
    }
    return { prices, answered: true };
  } catch {
    return { prices: {}, answered: false };
  }
}
