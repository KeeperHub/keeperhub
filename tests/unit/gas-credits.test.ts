import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const mockReadContract = vi.fn();

const {
  mockCreatePublicClient,
  mockRpcEvm,
  mockViemTransportOf,
  mockOwnEndpointsScope,
} = vi.hoisted(() => ({
  mockCreatePublicClient: vi.fn(),
  mockRpcEvm: vi.fn(),
  mockViemTransportOf: vi.fn(),
  mockOwnEndpointsScope: vi.fn(),
}));
const ROUTE_TRANSPORT = { kind: "route-transport" };
const RPC_CLIENT = { kind: "billing-client" };

vi.mock("viem", () => ({
  createPublicClient: (...args: unknown[]) => {
    mockCreatePublicClient(...args);
    return { readContract: mockReadContract };
  },
}));

vi.mock("@/lib/rpc/engine", async () => ({
  ...(await vi.importActual("@/lib/rpc/engine/types")),
  ...(await vi.importActual("@/lib/rpc/engine/scope")),
  rpc: { evm: mockRpcEvm },
  ownEndpointsScope: mockOwnEndpointsScope,
}));

vi.mock("@/lib/rpc/engine/viem", () => ({
  viemTransportOf: mockViemTransportOf,
}));

const mockLogSystemWarn = vi.fn();
const mockLogSystemError = vi.fn();

// Only the two emitters are faked. ErrorCategory is passed through from the
// real module so the category assertions below fail if the constant is
// renamed or its value changes - a hardcoded copy here would only ever
// validate the mock against itself, while the error_category label every Loki
// query and Prometheus alert is built on changed underneath them.
vi.mock("@/lib/logging", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/logging")>();
  return {
    ...actual,
    logSystemWarn: (...args: unknown[]) => mockLogSystemWarn(...args),
    logSystemError: (...args: unknown[]) => mockLogSystemError(...args),
  };
});

// getGasTokenPriceUsd keeps a module-level price cache and report-throttle
// keyed by chainId, and no beforeEach can reset them. Every test that asserts
// on caching or reporting therefore owns a distinct chain id.
vi.mock("@/lib/web3/chainlink-feeds", () => ({
  AGGREGATOR_V3_ABI: [],
  getGasTokenUsdFeedAddress: (chainId: number) => {
    const feeds: Record<number, string> = {
      1: "0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419",
      10: "0x13e3Ee699D1909E989722E753853AE30b17e08c5",
      137: "0xAB594600376Ec9fD91F8e885dADF0CE036862dE0",
      5000: "0x0000000000000000000000000000000000005000",
      7001: "0x0000000000000000000000000000000000007001",
      7002: "0x0000000000000000000000000000000000007002",
      7003: "0x0000000000000000000000000000000000007003",
      7004: "0x0000000000000000000000000000000000007004",
      7005: "0x0000000000000000000000000000000000007005",
      8453: "0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70",
      42161: "0x639Fe6ab55C921f74e7fac1ee960C0B6293ba612",
    };
    return feeds[chainId];
  },
}));

const mockOnConflictDoNothing = vi.fn().mockResolvedValue(undefined);
const mockOnConflictDoUpdate = vi.fn().mockResolvedValue(undefined);
const mockSelectLimit = vi.fn().mockResolvedValue([]);

vi.mock("@/lib/db", () => ({
  db: {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: (...args: unknown[]) => mockSelectLimit(...args),
        })),
      })),
    })),
    insert: vi.fn(() => ({
      values: vi.fn(() => ({
        onConflictDoNothing: (...args: unknown[]) =>
          mockOnConflictDoNothing(...args),
        onConflictDoUpdate: (...args: unknown[]) =>
          mockOnConflictDoUpdate(...args),
      })),
    })),
  },
}));

vi.mock("@/lib/db/schema-extensions", () => ({
  gasCreditAllocations: {
    organizationId: "organizationId",
    periodStart: "periodStart",
    allocatedCents: "allocatedCents",
  },
  gasCreditUsage: {
    organizationId: "organizationId",
    gasCostMicroUsd: "gasCostMicroUsd",
    createdAt: "createdAt",
    chainId: "chainId",
    txHash: "txHash",
    executionId: "executionId",
    gasUsed: "gasUsed",
    gasPriceWei: "gasPriceWei",
    gasCostWei: "gasCostWei",
    ethPriceUsd: "ethPriceUsd",
  },
}));

vi.mock("drizzle-orm", () => ({
  eq: () => ({}),
  and: () => ({}),
  gte: () => ({}),
  sql: () => ({}),
}));

vi.mock("@/lib/billing/plans-server", () => ({
  getOrgSubscription: vi.fn().mockResolvedValue(null),
}));

vi.mock("@/lib/billing/plans", () => ({
  getPlanLimits: vi.fn().mockReturnValue({
    gasCreditsCents: 500,
    maxExecutionsPerMonth: 5000,
  }),
  parsePlanName: vi.fn().mockReturnValue("free"),
}));

vi.mock("@/lib/billing/feature-flag", () => ({
  isBillingEnabled: vi.fn().mockReturnValue(true),
}));

import { isBillingEnabled } from "@/lib/billing/feature-flag";
import {
  checkGasCredits,
  getFreshGasTokenPriceUsd,
  getGasCreditBalance,
  getGasCreditCapCents,
  getGasCreditCaps,
  getGasTokenPriceUsd,
  recordGasUsage,
} from "@/lib/billing/gas-credits";
import type { PlanLimits } from "@/lib/billing/plans";
import { getOrgSubscription } from "@/lib/billing/plans-server";
import { ErrorCategory } from "@/lib/logging";
import { platformScope } from "@/lib/rpc/engine/scope";
import { PlatformRpcPurpose } from "@/lib/rpc/engine/types";

beforeEach(() => {
  vi.clearAllMocks();
  mockOnConflictDoNothing.mockResolvedValue(undefined);
  mockOnConflictDoUpdate.mockResolvedValue(undefined);
  mockSelectLimit.mockResolvedValue([]);
  mockReadContract.mockReset();
  mockOwnEndpointsScope.mockResolvedValue(null);
  mockRpcEvm.mockResolvedValue(RPC_CLIENT);
  mockViemTransportOf.mockReturnValue(ROUTE_TRANSPORT);
  // Clear ALL per-plan gas-credit env overrides (not just free/pro) so caps
  // fall through to the mocked plan defaults. A developer .env that sets
  // GAS_CREDITS_BUSINESS_CENTS / GAS_CREDITS_ENTERPRISE_CENTS otherwise leaks
  // real values into getGasCreditCaps and breaks the assertions below.
  process.env.GAS_CREDITS_FREE_CENTS = undefined;
  process.env.GAS_CREDITS_PRO_CENTS = undefined;
  process.env.GAS_CREDITS_BUSINESS_CENTS = undefined;
  process.env.GAS_CREDITS_ENTERPRISE_CENTS = undefined;
});

describe("getGasCreditCapCents", () => {
  it("returns plan default when env var is not set", () => {
    expect(getGasCreditCapCents("free")).toBe(500);
  });

  it("uses env var override when set", () => {
    process.env.GAS_CREDITS_FREE_CENTS = "1000";
    expect(getGasCreditCapCents("free")).toBe(1000);
  });

  it("ignores invalid env var values", () => {
    process.env.GAS_CREDITS_FREE_CENTS = "not-a-number";
    expect(getGasCreditCapCents("free")).toBe(500);
  });

  it("ignores negative env var values", () => {
    process.env.GAS_CREDITS_FREE_CENTS = "-100";
    expect(getGasCreditCapCents("free")).toBe(500);
  });

  it("accepts zero as a valid override", () => {
    process.env.GAS_CREDITS_FREE_CENTS = "0";
    expect(getGasCreditCapCents("free")).toBe(0);
  });
});

describe("checkGasCredits", () => {
  it("allows unlimited when billing is disabled", async () => {
    vi.mocked(isBillingEnabled).mockReturnValue(false);

    const result = await checkGasCredits("org_1");

    expect(result.allowed).toBe(true);
    if (result.allowed) {
      expect(result.remainingCents).toBe(Number.MAX_SAFE_INTEGER);
    }
  });
});

describe("recordGasUsage", () => {
  it("computes gas cost and inserts record", async () => {
    await recordGasUsage({
      organizationId: "org_1",
      chainId: 11_155_111,
      txHash: "0xabc",
      executionId: "exec_1",
      gasUsed: BigInt(21_000),
      gasPrice: BigInt(1_000_000_000),
      ethPriceUsd: 2000,
    });

    expect(mockOnConflictDoNothing).toHaveBeenCalledOnce();
  });
});

describe("getGasTokenPriceUsd", () => {
  const nowSeconds = BigInt(Math.floor(Date.now() / 1000));

  it("reads price from Chainlink oracle", async () => {
    mockReadContract.mockResolvedValue([
      BigInt(1),
      BigInt(250_000_000_000),
      nowSeconds,
      nowSeconds,
      BigInt(1),
    ]);

    const price = await getGasTokenPriceUsd(1);

    expect(price).toBe(2500);
    expect(mockReadContract).toHaveBeenCalledOnce();
  });

  it("reads the oracle on KeeperHub's billing route, whatever the caller's route", async () => {
    mockReadContract.mockResolvedValue([
      BigInt(1),
      BigInt(250_000_000_000),
      nowSeconds,
      nowSeconds,
      BigInt(1),
    ]);

    await getGasTokenPriceUsd(7004);

    expect(mockRpcEvm).toHaveBeenCalledWith(
      platformScope(PlatformRpcPurpose.BILLING),
      7004
    );
    expect(mockViemTransportOf).toHaveBeenCalledWith(RPC_CLIENT);
    expect(mockCreatePublicClient).toHaveBeenCalledWith({
      transport: ROUTE_TRANSPORT,
      ccipRead: false,
    });
  });

  it("returns fallback when chain has no feed address", async () => {
    const price = await getGasTokenPriceUsd(999);

    expect(price).toBe(3000);
    expect(mockReadContract).not.toHaveBeenCalled();
  });

  it("returns fallback when oracle call fails", async () => {
    mockReadContract.mockRejectedValue(new Error("RPC timeout"));

    const price = await getGasTokenPriceUsd(8453);

    expect(price).toBe(3000);
  });

  it("rejects stale oracle prices", async () => {
    const twoHoursAgo = BigInt(Math.floor(Date.now() / 1000) - 7200);

    mockReadContract.mockResolvedValue([
      BigInt(1),
      BigInt(250_000_000_000),
      twoHoursAgo,
      twoHoursAgo,
      BigInt(1),
    ]);

    const price = await getGasTokenPriceUsd(8453);

    expect(price).toBe(3000);
  });

  // Billing on anything other than a fresh oracle read has to be reported,
  // and how loudly depends on how far the billed number has drifted from an
  // observed price. The four tests below pin one branch each.
  it("logs an error when the chain has no configured feed", async () => {
    const price = await getGasTokenPriceUsd(31_337);

    expect(price).toBe(3000);
    expect(mockReadContract).not.toHaveBeenCalled();
    expect(mockLogSystemError).toHaveBeenCalledOnce();
    const [category, message, error, labels] = mockLogSystemError.mock.calls[0];
    expect(category).toBe(ErrorCategory.BILLING);
    expect(message).toContain("No gas-token USD price feed configured");
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("31337");
    expect(labels).toMatchObject({
      chain_id: "31337",
      fallback_usd: "3000",
    });
    expect(mockLogSystemWarn).not.toHaveBeenCalled();
  });

  it("logs an error when it bills on the hardcoded fallback", async () => {
    mockReadContract.mockRejectedValue(new Error("RPC timeout"));

    const price = await getGasTokenPriceUsd(42_161);

    expect(price).toBe(3000);
    expect(mockLogSystemError).toHaveBeenCalledOnce();
    const [category, message, error, labels] = mockLogSystemError.mock.calls[0];
    expect(category).toBe(ErrorCategory.BILLING);
    expect(message).toContain("hardcoded fallback");
    // The caught error is forwarded, not dropped: without it every Sentry
    // event for a feed outage is an untyped `Error: undefined` with no stack.
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("RPC timeout");
    expect(labels).toMatchObject({ chain_id: "42161", fallback_usd: "3000" });
    expect(mockLogSystemWarn).not.toHaveBeenCalled();
  });

  it("warns rather than errors when a recent cached price covers the failure", async () => {
    vi.useFakeTimers();
    try {
      const seconds = BigInt(Math.floor(Date.now() / 1000));
      mockReadContract.mockResolvedValue([
        BigInt(1),
        BigInt(250_000_000_000),
        seconds,
        seconds,
        BigInt(1),
      ]);
      expect(await getGasTokenPriceUsd(137)).toBe(2500);

      // Past the 60s cache TTL, so the next call re-reads the feed and fails.
      vi.advanceTimersByTime(61_000);
      mockReadContract.mockRejectedValue(new Error("RPC timeout"));

      const price = await getGasTokenPriceUsd(137);

      expect(price).toBe(2500);
      expect(mockLogSystemError).not.toHaveBeenCalled();
      expect(mockLogSystemWarn).toHaveBeenCalledOnce();
      const [category, message, error, labels] =
        mockLogSystemWarn.mock.calls[0];
      expect(category).toBe(ErrorCategory.BILLING);
      expect(message).toContain("billing on cached price");
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe("RPC timeout");
      // The observed price and its age are the whole point of this branch:
      // without them the warning does not say what is being billed.
      expect(labels).toMatchObject({
        chain_id: "137",
        cached_usd: "2500",
        cached_age_ms: "61000",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("escalates to an error once the cached price passes the staleness threshold", async () => {
    vi.useFakeTimers();
    try {
      const seconds = BigInt(Math.floor(Date.now() / 1000));
      mockReadContract.mockResolvedValue([
        BigInt(1),
        BigInt(250_000_000_000),
        seconds,
        seconds,
        BigInt(1),
      ]);
      expect(await getGasTokenPriceUsd(10)).toBe(2500);

      // Past the 1h threshold an oracle answer itself is rejected at, so the
      // feed has been failing for at least that long.
      vi.advanceTimersByTime(3_600_001);
      mockReadContract.mockRejectedValue(new Error("RPC timeout"));

      const price = await getGasTokenPriceUsd(10);

      // Still billed on the cached price - it beats the hardcoded constant.
      // Only the severity changes.
      expect(price).toBe(2500);
      expect(mockLogSystemWarn).not.toHaveBeenCalled();
      expect(mockLogSystemError).toHaveBeenCalledOnce();
      const [, message, , labels] = mockLogSystemError.mock.calls[0];
      expect(message).toContain("billing on cached price");
      expect(labels).toMatchObject({
        chain_id: "10",
        cached_usd: "2500",
        cached_age_ms: "3600001",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a sustained outage once per interval, not once per transaction", async () => {
    vi.useFakeTimers();
    try {
      mockReadContract.mockRejectedValue(new Error("RPC timeout"));

      for (let i = 0; i < 5; i++) {
        expect(await getGasTokenPriceUsd(5000)).toBe(3000);
      }
      expect(mockLogSystemError).toHaveBeenCalledOnce();

      // Throttled, not one-shot: the condition is reported again once the
      // window closes, so a still-broken feed does not go quiet.
      vi.advanceTimersByTime(300_001);
      expect(await getGasTokenPriceUsd(5000)).toBe(3000);
      expect(mockLogSystemError).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

// A safety check compares against this, so unlike getGasTokenPriceUsd it must
// throw rather than answer with an old cached price or the hardcoded 3000.
describe("getFreshGasTokenPriceUsd", () => {
  function freshRound(): bigint[] {
    const seconds = BigInt(Math.floor(Date.now() / 1000));
    return [BigInt(1), BigInt(250_000_000_000), seconds, seconds, BigInt(1)];
  }

  it("returns a fresh oracle price and serves it from cache within the TTL", async () => {
    mockReadContract.mockResolvedValue(freshRound());

    expect(await getFreshGasTokenPriceUsd(7001)).toBe(2500);
    expect(await getFreshGasTokenPriceUsd(7001)).toBe(2500);
    expect(mockReadContract).toHaveBeenCalledOnce();
  });

  it("reads an own-RPC-only organization's price on its endpoints, uncached", async () => {
    const own = { kind: "org", organizationId: "org_1" };
    mockOwnEndpointsScope.mockResolvedValue(own);
    mockReadContract.mockResolvedValue(freshRound());

    expect(await getFreshGasTokenPriceUsd(7005, own as never)).toBe(2500);
    expect(mockRpcEvm).toHaveBeenLastCalledWith(own, 7005);

    mockOwnEndpointsScope.mockResolvedValue(null);
    mockReadContract.mockClear();
    expect(await getFreshGasTokenPriceUsd(7005)).toBe(2500);
    expect(mockReadContract).toHaveBeenCalledOnce();
  });

  it("throws when the chain has no feed", async () => {
    await expect(getFreshGasTokenPriceUsd(31_338)).rejects.toThrow(
      "No gas-token USD price feed for chain 31338"
    );
    expect(mockReadContract).not.toHaveBeenCalled();
  });

  it("throws when the read fails, even with a cached price past its TTL", async () => {
    vi.useFakeTimers();
    try {
      mockReadContract.mockResolvedValue(freshRound());
      expect(await getFreshGasTokenPriceUsd(7002)).toBe(2500);

      vi.advanceTimersByTime(61_000);
      mockReadContract.mockRejectedValue(new Error("RPC timeout"));

      await expect(getFreshGasTokenPriceUsd(7002)).rejects.toThrow(
        "RPC timeout"
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("throws on a stale oracle answer rather than using the fallback", async () => {
    const twoHoursAgo = BigInt(Math.floor(Date.now() / 1000) - 7200);
    mockReadContract.mockResolvedValue([
      BigInt(1),
      BigInt(250_000_000_000),
      twoHoursAgo,
      twoHoursAgo,
      BigInt(1),
    ]);

    await expect(getFreshGasTokenPriceUsd(7003)).rejects.toThrow(
      "Chainlink price stale"
    );
    expect(mockLogSystemError).not.toHaveBeenCalled();
  });
});

describe("getGasCreditCapCents per-org overrides", () => {
  it("uses the per-org override when set (enterprise custom cap)", () => {
    expect(
      getGasCreditCapCents("enterprise", { gasCreditsCents: 25_000 })
    ).toBe(25_000);
  });

  it("override wins over both env var and plan default", () => {
    process.env.GAS_CREDITS_PRO_CENTS = "2000";
    expect(getGasCreditCapCents("pro", { gasCreditsCents: 1234 })).toBe(1234);
  });

  it("ignores a negative override and falls back to the plan default", () => {
    expect(getGasCreditCapCents("pro", { gasCreditsCents: -5 })).toBe(500);
  });

  it("accepts a zero override", () => {
    expect(getGasCreditCapCents("pro", { gasCreditsCents: 0 })).toBe(0);
  });

  it("falls back to env/default when no override is provided", () => {
    expect(getGasCreditCapCents("pro", null)).toBe(500);
  });
});

describe("getGasCreditCaps", () => {
  it("returns a cap for every plan from the shared cap function", () => {
    expect(getGasCreditCaps()).toEqual({
      free: 500,
      pro: 500,
      business: 500,
      enterprise: 500,
    });
  });

  it("reflects per-plan env overrides", () => {
    process.env.GAS_CREDITS_PRO_CENTS = "2000";
    expect(getGasCreditCaps().pro).toBe(2000);
  });
});

describe("getGasCreditBalance", () => {
  it("threads the org's plan_overrides into the allocation cap", async () => {
    vi.mocked(getOrgSubscription).mockResolvedValue({
      plan: "enterprise",
      planOverrides: { gasCreditsCents: 7777 },
      currentPeriodStart: new Date(),
    } as unknown as Awaited<ReturnType<typeof getOrgSubscription>>);

    const balance = await getGasCreditBalance("org_override");

    expect(balance.totalCents).toBe(7777);
    expect(balance.remainingCents).toBe(7777);
  });
});

describe("gas credit allocation self-heal", () => {
  const mockSubscription = (
    plan: string,
    overrides: Partial<PlanLimits> | null
  ): void => {
    vi.mocked(getOrgSubscription).mockResolvedValue({
      plan,
      planOverrides: overrides,
      currentPeriodStart: new Date(),
    } as unknown as Awaited<ReturnType<typeof getOrgSubscription>>);
  };

  it("upserts the period allocation with a raise-only guard at the derived cap", async () => {
    mockSubscription("enterprise", { gasCreditsCents: 7777 });

    await getGasCreditBalance("org_heal");

    expect(mockOnConflictDoUpdate).toHaveBeenCalledOnce();
    const [arg] = mockOnConflictDoUpdate.mock.calls[0] as [
      {
        target: unknown[];
        set: { allocatedCents: number };
        setWhere: unknown;
      },
    ];
    expect(arg.set.allocatedCents).toBe(7777);
    expect(arg.target).toHaveLength(2);
    // The raise-only predicate (allocated_cents < cap) is enforced in SQL via
    // setWhere; this asserts the guard is wired, not the DB-side comparison.
    expect(arg.setWhere).toBeDefined();
  });

  it("returns the persisted allocation rather than a lower derived cap (no mid-period clawback)", async () => {
    // A higher allocation is already snapshotted for this period...
    mockSelectLimit.mockResolvedValue([{ allocatedCents: 10_000 }]);
    // ...while the org now resolves to a lower plan cap (free default = 500).
    mockSubscription("free", null);

    const balance = await getGasCreditBalance("org_downgrade");

    expect(balance.totalCents).toBe(10_000);
  });
});
