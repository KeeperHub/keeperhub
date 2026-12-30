import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({
  holdings: vi.fn(),
  payments: vi.fn(),
  unpaid: vi.fn(),
  prices: vi.fn(),
}));
vi.mock("@/lib/db", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: async () => [
          { chainId: 1, name: "Ethereum" },
          { chainId: 10, name: "Optimism" },
        ],
      }),
    }),
  },
}));
vi.mock("@/lib/org/read-holdings", () => ({ readHoldings: mocks.holdings }));
vi.mock("@/lib/org/read-open-payments", () => ({
  readOpenPayments: mocks.payments,
}));
vi.mock("@/lib/org/read-unpaid", () => ({ readUnpaid: mocks.unpaid }));
vi.mock("@/lib/wallet/asset-prices", async (original) => ({
  ...(await original<typeof import("@/lib/wallet/asset-prices")>()),
  askAssetPrices: mocks.prices,
}));

import { readContents } from "@/lib/org/delete-contents";
import { priceKey } from "@/lib/wallet/asset-prices";

const TOKEN = `0x${"aa".repeat(20)}`;
const OTHER = `0x${"bb".repeat(20)}`;
const ETH = BigInt(10) ** BigInt(18);

type Row = {
  place?: "wallet" | "inactive-wallet" | "safe";
  token?: string;
  raw: bigint;
  onOurList?: boolean;
  isStablecoin?: boolean;
  undeployed?: boolean;
};

function network(
  chainId: number,
  rows: Row[],
  tokenFee = 0.000_01,
  reserve: object | null = { token: 0.001, safe: 0.003, deploy: 0.01 }
) {
  return {
    chainId,
    name: `net${chainId}`,
    symbol: "COIN",
    fees: { coin: 0.000_005, token: tokenFee },
    reserve,
    switchedOff: false,
    holdings: rows.map((row) => ({
      chainId,
      place: {
        kind: row.place ?? "wallet",
        address: "0x1",
        undeployed: row.undeployed ?? false,
      },
      raw: row.raw,
      decimals: row.token ? 6 : 18,
      symbol: row.token ? "TOK" : "COIN",
      onOurList: row.onOurList ?? true,
      isStablecoin: row.isStablecoin ?? false,
      ...(row.token ? { tokenAddress: row.token } : {}),
    })),
  };
}

const found = async (...networks: ReturnType<typeof network>[]) => {
  mocks.holdings.mockResolvedValue({
    networks,
    unreadable: [],
    switchedOff: [],
    tooManyTokens: [],
  });
  return await readContents("org");
};

describe("what stands in the way of a delete", () => {
  afterEach(() => vi.unstubAllEnvs());

  beforeEach(() => {
    vi.resetAllMocks();
    mocks.payments.mockResolvedValue({
      open: [],
      unreadable: [],
      networks: [],
    });
    mocks.unpaid.mockResolvedValue({
      plan: "none",
      periodEnd: null,
      chargesUsageLater: false,
      invoices: [],
      debtForSupport: false,
      owedRaw: BigInt(0),
      unreadable: false,
    });
    mocks.prices.mockResolvedValue({
      answered: true,
      prices: { [priceKey(1)]: 3000, [priceKey(1, TOKEN)]: 2 },
    });
  });

  it("orders Safes, tokens, coin, and leaves small rests out", async () => {
    const { money } = await found(
      network(1, [
        { raw: ETH },
        { token: TOKEN, raw: BigInt(10_000_000) },
        { place: "safe", raw: ETH },
        // 2 dollars, below the limit.
        { token: TOKEN, raw: BigInt(1_000_000), place: "safe" },
      ])
    );
    expect(money.map(({ place, symbol, usd }) => [place, symbol, usd])).toEqual(
      [
        ["safe", "COIN", 3000],
        ["wallet", "TOK", 20],
        ["wallet", "COIN", 3000],
      ]
    );
  });

  it("asks to confirm an unknown token, and blocks when prices are away", async () => {
    const rows = [{ token: OTHER, raw: BigInt(9), onOurList: false }];
    expect((await found(network(1, rows))).money[0].verdict).toBe("confirm");
    mocks.prices.mockResolvedValue({ answered: false, prices: {} });
    expect((await found(network(1, rows))).money[0].verdict).toBe("unreadable");
    // No price source for this network: silence says nothing.
    expect((await found(network(56, rows))).money[0].verdict).toBe("confirm");
  });

  it("counts a dollar coin of ours as one dollar without a price", async () => {
    const rows = [{ token: OTHER, raw: BigInt(6_000_000), isStablecoin: true }];
    const [item] = (await found(network(56, rows))).money;
    expect(item).toMatchObject({ verdict: "blocks", usd: 6 });
  });

  it("says how much coin is missing to pay for the withdrawals", async () => {
    const token = { token: TOKEN, raw: BigInt(10_000_000) };
    const safe = { ...token, place: "safe" as const };
    const needed = async (...rows: Row[]) =>
      (await found(network(1, rows))).feesNeeded.map(({ amount }) => amount);
    expect(await needed(token, safe)).toEqual(["0.0040"]);
    // Deployed once, however much is in it.
    const undeployed = { ...safe, undeployed: true };
    expect(await needed(undeployed, undeployed)).toEqual(["0.016"]);
    expect(await needed(token, safe, { raw: ETH })).toEqual([]);
    // KeeperHub cannot deploy it there.
    const off = { ...network(1, [undeployed]), switchedOff: true };
    expect((await found(off)).feesNeeded).toEqual([]);
    // Nobody can withdraw from it, and an unknown token may stay.
    expect(await needed({ ...token, place: "inactive-wallet" })).toEqual([]);
    expect(
      await needed({ token: OTHER, raw: BigInt(1), onOurList: false })
    ).toEqual([]);
    // Tempo takes its fee out of the token; Solana has no withdrawal here.
    for (const chainId of [4217, 101]) {
      const rows = [{ ...token, isStablecoin: true }];
      const { money, feesNeeded } = await found(network(chainId, rows));
      expect(money).toHaveLength(1);
      expect(feesNeeded).toEqual([]);
    }
  });

  it("says when the fee could not be read", async () => {
    const rows = [{ token: TOKEN, raw: BigInt(10_000_000) }];
    expect((await found(network(1, rows, 0, null))).feesNeeded).toEqual([
      { network: "net1", symbol: "COIN", amount: null },
    ]);
  });

  it("looks where a payment is open, and marks money it cannot withdraw", async () => {
    mocks.payments.mockResolvedValue({
      open: [],
      unreadable: [],
      networks: [250],
    });
    const off = { ...network(1, [{ raw: ETH }]), switchedOff: true };
    expect((await found(off)).money).toMatchObject([
      { verdict: "blocks", switchedOff: true },
    ]);
    expect(mocks.holdings).toHaveBeenCalledWith("org", {
      testNetworks: false,
      paymentsOn: [250],
    });
  });

  it("passes on everything the readers found", async () => {
    mocks.holdings.mockResolvedValue({
      networks: [],
      unreadable: [{ chainId: 8453, name: "Base" }],
      switchedOff: ["Fantom"],
      tooManyTokens: ["Polygon"],
    });
    mocks.payments.mockResolvedValue({
      open: [
        { kind: "transaction", chainId: 1, hash: "0xa", nonce: 1 },
        { kind: "held", chainId: 77, id: "h" },
        { kind: "run", chainId: null, hash: null },
      ],
      unreadable: [10],
      networks: [1, 77, 10],
    });
    const invoices = [{ id: "i", amountDue: 1, currency: "usd", url: null }];
    mocks.unpaid.mockResolvedValue({
      plan: "ending",
      periodEnd: new Date("2027-01-31T00:00:00Z"),
      chargesUsageLater: true,
      invoices,
      debtForSupport: true,
      owedRaw: BigInt(1),
      unreadable: true,
    });
    expect(await readContents("org")).toEqual({
      money: [],
      leftovers: [],
      unreadableNetworks: ["Base", "Optimism"],
      switchedOffNetworks: ["Fantom"],
      tooManyTokens: ["Polygon"],
      feesNeeded: [],
      payments: [
        { kind: "transaction", network: "Ethereum", hash: "0xa" },
        { kind: "held", network: "Network 77" },
        { kind: "transaction", network: "an unknown network" },
      ],
      plan: {
        state: "ending",
        periodEnd: "2027-01-31T00:00:00.000Z",
        chargesUsageLater: true,
        unreadable: true,
      },
      invoices,
      debtForSupport: true,
      owedUsdc: "0.000001",
    });
  });

  it("compares a token with its fee in dollars", async () => {
    // 5 fees of 0.001 coins at 3000 dollars are 15 dollars.
    const worth = (dollars: number) => [
      { token: TOKEN, raw: BigInt(dollars * 500_000) },
    ];
    expect((await found(network(1, worth(14), 0.001))).money).toEqual([]);
    expect((await found(network(1, worth(16), 0.001))).money).toHaveLength(1);
    // On Tempo the fee is in dollars already.
    mocks.prices.mockResolvedValue({
      answered: true,
      prices: { [priceKey(4217, TOKEN)]: 1 },
    });
    const tempo = [{ token: TOKEN, raw: BigInt(9_000_000) }];
    expect((await found(network(4217, tempo, 2))).money).toEqual([]);
    expect((await found(network(4217, tempo, 1))).money).toHaveLength(1);
  });

  it("counts a Solana dollar coin as money, not as an unknown token", async () => {
    const usdc = (raw: number) =>
      network(101, [{ token: OTHER, raw: BigInt(raw), isStablecoin: true }]);
    expect((await found(usdc(20_000_000))).money).toEqual([
      expect.objectContaining({ verdict: "blocks", usd: 20 }),
    ]);
    expect((await found(usdc(4_000_000))).money).toEqual([]);
  });

  it("shows a token with any number of decimals", async () => {
    const odd = network(101, [{ token: OTHER, raw: BigInt(1) }]);
    odd.holdings[0].decimals = 255;
    const [item] = (await found(odd)).money;
    expect(item.amount).toBe(`0.${"0".repeat(254)}1`);
  });

  it.each([
    ["true", true],
    [undefined, false],
  ])("reads test networks only when set: %s", async (value, asked) => {
    vi.stubEnv("ORG_DELETE_TEST_NETWORKS", value);
    await found();
    for (const read of [mocks.holdings, mocks.payments]) {
      expect(read).toHaveBeenCalledWith(
        "org",
        expect.objectContaining({ testNetworks: asked })
      );
    }
  });

  it("shows what KeeperHub owes only when it owes something", async () => {
    expect((await found()).owedUsdc).toBeNull();
    mocks.unpaid.mockResolvedValue({
      ...(await mocks.unpaid()),
      owedRaw: BigInt(50_000),
    });
    expect((await found()).owedUsdc).toBe("0.05");
  });
});
