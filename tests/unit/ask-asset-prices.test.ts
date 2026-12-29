import { beforeEach, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const { safeFetch } = vi.hoisted(() => ({ safeFetch: vi.fn() }));
vi.mock("@/lib/safe-fetch", () => ({ safeFetch }));

import { askAssetPrices, priceKey } from "@/lib/wallet/asset-prices";

const token = (n: number): string => `0x${String(n).padStart(40, "0")}`;
const requests = Array.from({ length: 61 }, (_, n) => ({
  chainId: 1,
  tokenAddress: token(n),
}));
const answer = (url: string) => {
  const ids = url.split("/current/")[1].split(",");
  const coins = Object.fromEntries(ids.map((id) => [id, { price: 2 }]));
  return { ok: true, json: async () => ({ coins }) };
};

beforeEach(() => {
  safeFetch.mockReset();
  safeFetch.mockImplementation(async (url: string) => answer(url));
});

it("prices more assets than fit in one request", async () => {
  const { prices, answered } = await askAssetPrices(requests);
  expect(answered).toBe(true);
  expect(safeFetch).toHaveBeenCalledTimes(2);
  expect(prices[priceKey(1, token(60))]).toBe(2);
});

it.each([
  ["an error", async () => ({ ok: false })],
  ["silence", () => Promise.reject(new Error("timeout"))],
])("is not answered when one part gets %s", async (_, reply) => {
  safeFetch.mockImplementationOnce(reply);
  const { prices, answered } = await askAssetPrices(requests);
  expect(answered).toBe(false);
  expect(prices[priceKey(1, token(60))]).toBe(2);
});

it("keeps the case of a Solana mint, and only that", () => {
  expect(priceKey(101, "EPjF")).toBe("101:EPjF");
  expect(priceKey(1, "0xAB")).toBe("1:0xab");
});
