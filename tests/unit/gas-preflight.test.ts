import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { mockGetRedis, mockGetNativeSymbol } = vi.hoisted(() => ({
  mockGetRedis: vi.fn(() => null),
  mockGetNativeSymbol: vi.fn(() => Promise.resolve("ETH")),
}));

vi.mock("@/lib/redis", () => ({ getRedis: mockGetRedis }));

vi.mock("@/lib/execute/native-balance", () => ({
  getNativeSymbol: () => mockGetNativeSymbol(),
  describeNativeShortfall: (input: { balance: bigint; required: bigint }) => ({
    message: `Insufficient ETH balance. Have: ${input.balance}, Need: ${input.required}`,
  }),
}));

import { isFundingShortfall } from "@/lib/errors/funding-shortfall";
import { SIGNER_MODE } from "@/lib/safe/signer-resolver";
import {
  checkGasCover,
  preflightGasBalance,
  resolveFundingHolder,
} from "@/lib/web3/gas-preflight";

const HOLDER = "0x7a459d6b50823f4a6f870a90504d12d082b9b28b";
const GAS_PRICE = BigInt(1_000_000_000);
// MIN_TX_GAS_UNITS (21000) * GAS_PRICE
const MIN_COST = BigInt(21_000) * GAS_PRICE;

function rpcManagerReturning(balance: bigint) {
  return {
    executeWithFailover: (fn: (p: unknown) => unknown) =>
      Promise.resolve(
        fn({
          getBalance: () => Promise.resolve(balance),
          getFeeData: () => Promise.resolve({ maxFeePerGas: GAS_PRICE }),
        })
      ),
  } as never;
}

describe("preflightGasBalance", () => {
  beforeEach(() => {
    mockGetRedis.mockReturnValue(null);
  });

  it("rejects an empty wallet before it can reach the nonce lock", async () => {
    const result = await preflightGasBalance({
      rpcManager: rpcManagerReturning(BigInt(0)),
      chainId: 16_602,
      holderAddress: HOLDER,
    });

    expect(result.affordable).toBe(false);
  });

  it("rejects dust that cannot cover the cheapest possible transaction", async () => {
    const result = await preflightGasBalance({
      rpcManager: rpcManagerReturning(MIN_COST - BigInt(1)),
      chainId: 16_602,
      holderAddress: HOLDER,
    });

    expect(result.affordable).toBe(false);
  });

  it("allows a holder that covers the gas floor", async () => {
    const result = await preflightGasBalance({
      rpcManager: rpcManagerReturning(MIN_COST),
      chainId: 16_602,
      holderAddress: HOLDER,
    });

    expect(result.affordable).toBe(true);
  });

  it("counts the payable value on top of gas", async () => {
    const result = await preflightGasBalance({
      rpcManager: rpcManagerReturning(MIN_COST),
      chainId: 16_602,
      holderAddress: HOLDER,
      valueWei: BigInt(1),
    });

    expect(result.affordable).toBe(false);
  });

  it("fails open when the chain read throws, so a provider blip is not a rejection", async () => {
    const rpcManager = {
      executeWithFailover: () => Promise.reject(new Error("rpc down")),
    } as never;

    const result = await preflightGasBalance({
      rpcManager,
      chainId: 16_602,
      holderAddress: HOLDER,
    });

    expect(result.affordable).toBe(true);
  });
});

describe("resolveFundingHolder", () => {
  it("uses the EOA in eoa mode", () => {
    expect(
      resolveFundingHolder(
        { kind: SIGNER_MODE.EOA, ownerAddress: "0xowner" },
        HOLDER
      )
    ).toBe(HOLDER);
  });

  it("uses the Safe address in safe mode, since gas comes from the Safe", () => {
    expect(
      resolveFundingHolder(
        {
          kind: SIGNER_MODE.SAFE,
          ownerAddress: "0xowner",
          safeAddress: "0xsafe",
          safeWalletId: "sw_1",
        },
        HOLDER
      )
    ).toBe("0xsafe");
  });
});

describe("checkGasCover", () => {
  const GWEI = BigInt(1_000_000_000);
  const COVER = {
    chainId: 1,
    holder: HOLDER,
    gasLimit: BigInt(100_000),
    maxFeePerGas: GWEI,
    valueWei: BigInt(0),
    authorSet: { gasLimit: false, maxFee: false, priorityFee: false },
  };
  const REQUIRED = COVER.gasLimit * COVER.maxFeePerGas;

  type Head = { number: number; timestamp: number };

  /** A new block per call, stamped with the (fake) clock. */
  function liveHead(): () => Promise<Head> {
    let number = 100;
    return () => {
      number += 1;
      return Promise.resolve({
        number,
        timestamp: Math.floor(Date.now() / 1000),
      });
    };
  }

  function managerWith(
    getBalance: (holder: string, block?: number) => Promise<bigint>,
    getBlock: () => Promise<Head> = liveHead()
  ) {
    return {
      executeWithFailover: (fn: (p: unknown) => unknown) =>
        Promise.resolve().then(() => fn({ getBalance, getBlock })),
    } as never;
  }

  function cacheHolding(cached: bigint) {
    return {
      get: () => Promise.resolve(String(cached)),
      set: () => Promise.resolve("OK"),
    };
  }

  /** When the last `settle` resolved, on the fake clock. */
  let settledAt = 0;

  async function settle<T>(pending: Promise<T>): Promise<T> {
    const timed = pending.then((value) => {
      settledAt = Date.now();
      return value;
    });
    await vi.runAllTimersAsync();
    return await timed;
  }

  beforeEach(() => {
    mockGetRedis.mockReturnValue(null);
    mockGetNativeSymbol.mockReset();
    mockGetNativeSymbol.mockImplementation(() => Promise.resolve("ETH"));
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    settledAt = 0;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("passes a balance of exactly gas limit x max fee + value, at once", async () => {
    const getBlock = vi.fn(liveHead());
    const check = await settle(
      checkGasCover(
        managerWith(() => Promise.resolve(REQUIRED + BigInt(5)), getBlock),
        { ...COVER, valueWei: BigInt(5) }
      )
    );
    expect(check).toEqual({ ok: true });
    expect(getBlock).not.toHaveBeenCalled();
  });

  it("ends a refusal within the 30 s budget, however its reads are spread", async () => {
    mockGetNativeSymbol.mockImplementationOnce(
      () => new Promise<string>(() => undefined)
    );
    // A newer block only at 29 s, a 5 s pinned read, then a hung symbol read.
    const getBlock = () => {
      const late = Date.now() >= 29_000;
      return Promise.resolve({
        number: late ? 9 : 7,
        timestamp: late ? 29 : 10,
      });
    };
    const getBalance = (_holder: string, block?: number): Promise<bigint> =>
      block === undefined
        ? Promise.resolve(BigInt(0))
        : new Promise((resolve) => {
            setTimeout(() => resolve(BigInt(0)), 5000);
          });
    const check = await settle(
      checkGasCover(managerWith(getBalance, getBlock), COVER)
    );
    expect(check.ok).toBe(false);
    expect(settledAt).toBe(40_000);
  });

  it("keeps time to read on the block, going ahead when none comes before it", async () => {
    const stuck = { number: 7, timestamp: 10 };
    // Each balance read answers short after 9 s, so the wait starts at 28 s.
    const getBalance = (): Promise<bigint> =>
      new Promise((resolve) => {
        setTimeout(() => resolve(BigInt(0)), 9000);
      });
    const check = await settle(
      checkGasCover(
        managerWith(getBalance, () => Promise.resolve(stuck)),
        COVER
      )
    );
    expect(check).toEqual({ ok: true });
    expect(settledAt).toBe(37_000);
  });

  it("goes ahead on a chain stamping blocks in milliseconds", async () => {
    vi.setSystemTime(1_800_000_000_000);
    let number = 100;
    const getBlock = () => {
      number += 1;
      return Promise.resolve({ number, timestamp: Date.now() });
    };
    const check = await settle(
      checkGasCover(
        managerWith(() => Promise.resolve(BigInt(0)), getBlock),
        COVER
      )
    );
    expect(check).toEqual({ ok: true });
  });

  it("leaves no read bound running once the reads answer", async () => {
    await checkGasCover(
      managerWith(() => Promise.resolve(REQUIRED)),
      COVER
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reads a short cached balance live before waiting for a block", async () => {
    mockGetRedis.mockReturnValue(cacheHolding(BigInt(0)) as never);
    const getBlock = vi.fn(liveHead());
    const getBalance = vi.fn((_holder: string, _block?: number) =>
      Promise.resolve(REQUIRED)
    );
    const check = await settle(
      checkGasCover(managerWith(getBalance, getBlock), COVER)
    );
    expect(check).toEqual({ ok: true });
    expect(getBalance).toHaveBeenCalledWith(HOLDER, undefined);
    expect(getBlock).not.toHaveBeenCalled();
  });

  it("keeps the refusal when the symbol for the wording hangs, leaving no timer", async () => {
    mockGetNativeSymbol.mockImplementationOnce(
      () => new Promise<string>(() => undefined)
    );
    const check = await settle(
      checkGasCover(
        managerWith(() => Promise.resolve(BigInt(0))),
        COVER
      )
    );
    expect(check.ok ? "" : check.message).toContain(" native");
    expect(settledAt).toBe(22_000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("refuses one wei short, as a funding shortfall naming the figures", async () => {
    const check = await settle(
      checkGasCover(
        managerWith(() => Promise.resolve(REQUIRED + BigInt(4))),
        { ...COVER, valueWei: BigInt(5) }
      )
    );
    const message = check.ok ? "" : check.message;
    expect(message).toBe(
      "Insufficient funds for gas: the network accepts this send only from a " +
        "wallet that can cover its maximum cost, 0.000100000000000005 ETH " +
        "(gas limit 100000 at max fee 1.0 gwei, plus 0.000000000000000005 ETH sent), " +
        "and the wallet holds 0.000100000000000004 ETH. " +
        `Fund ${HOLDER} with at least 0.000000000000000001 ETH on this chain (more if fees rise), and retry.`
    );
    expect(isFundingShortfall(`Contract call failed: ${message}`)).toBe(true);
  });

  it("suggests lowering only the gas fields the author set", async () => {
    const short = managerWith(() => Promise.resolve(BigInt(1)));
    const wording = async (authorSet: typeof COVER.authorSet) => {
      const check = await settle(checkGasCover(short, { ...COVER, authorSet }));
      return check.ok ? "" : check.message;
    };
    const none = { gasLimit: false, maxFee: false, priorityFee: false };
    expect(await wording({ ...none, maxFee: true })).toMatch(
      /on this chain \(more if fees rise\), or lower Max Fee, and retry\.$/
    );
    expect(await wording({ ...none, gasLimit: true })).toMatch(
      /on this chain \(more if fees rise\), or lower Gas Limit, and retry\.$/
    );
    expect(await wording({ ...none, gasLimit: true, maxFee: true })).toMatch(
      /on this chain \(more if fees rise\), or lower Max Fee or Gas Limit, and retry\.$/
    );
    expect(await wording({ ...none, priorityFee: true })).toMatch(
      /on this chain \(more if fees rise\), or lower Priority Fee, and retry\.$/
    );
    expect(await wording(none)).toMatch(
      /on this chain \(more if fees rise\), and retry\.$/
    );
    // No fee field helps when the value alone is more than the wallet holds.
    const valueShort = await settle(
      checkGasCover(
        managerWith(() => Promise.resolve(BigInt(4))),
        {
          ...COVER,
          valueWei: BigInt(5),
          authorSet: { ...none, maxFee: true },
        }
      )
    );
    expect(valueShort.ok ? "" : valueShort.message).toMatch(
      /on this chain \(more if fees rise\), and retry\.$/
    );
  });

  it("leaves the value out of the wording when nothing is sent", async () => {
    const check = await settle(
      checkGasCover(
        managerWith(() => Promise.resolve(BigInt(0))),
        COVER
      )
    );
    expect(check.ok ? "" : check.message).toContain(
      "(gas limit 100000 at max fee 1.0 gwei), "
    );
  });

  it("re-reads a short balance on the first block made after the check began", async () => {
    const getBalance = vi.fn((_holder: string, _block?: number) =>
      Promise.resolve(BigInt(0))
    );
    const blocks = [
      { number: 7, timestamp: 10 },
      { number: 8, timestamp: 11 },
      { number: 9, timestamp: 12 },
    ];
    await settle(
      checkGasCover(
        managerWith(getBalance, () =>
          Promise.resolve(blocks.shift() ?? { number: 9, timestamp: 12 })
        ),
        COVER
      )
    );
    expect(getBalance).toHaveBeenLastCalledWith(HOLDER, 9);
  });

  it("passes when the later block covers it, as after a lagging RPC", async () => {
    const getBalance = vi
      .fn((_holder: string, _block?: number) => Promise.resolve(REQUIRED))
      .mockResolvedValueOnce(BigInt(0))
      .mockResolvedValueOnce(BigInt(0));
    const check = await settle(checkGasCover(managerWith(getBalance), COVER));
    expect(check).toEqual({ ok: true });
    expect(getBalance).toHaveBeenCalledTimes(3);
    expect(getBalance.mock.lastCall?.[1]).toBeGreaterThan(100);
  });

  it("passes when a balance read answers something other than a number", async () => {
    const check = await settle(
      checkGasCover(
        managerWith(() => Promise.resolve("0" as unknown as bigint)),
        COVER
      )
    );
    expect(check).toEqual({ ok: true });
  });

  it("goes ahead at once when the head cannot be read", async () => {
    const check = await settle(
      checkGasCover(
        managerWith(
          () => Promise.resolve(BigInt(0)),
          () => Promise.reject(new Error("rpc down"))
        ),
        COVER
      )
    );
    expect(check).toEqual({ ok: true });
    expect(settledAt).toBe(10_000);
  });

  it("passes when no later block comes within 20 s", async () => {
    const stuck = { number: 7, timestamp: 10 };
    const check = await settle(
      checkGasCover(
        managerWith(
          () => Promise.resolve(BigInt(0)),
          () => Promise.resolve(stuck)
        ),
        COVER
      )
    );
    expect(check).toEqual({ ok: true });
    expect(settledAt).toBe(30_000);
  });

  it("passes when the later read fails, or a read hangs past its bound", async () => {
    const failing = vi
      .fn(
        (_holder: string, _block?: number): Promise<bigint> =>
          Promise.reject(new Error("header not found"))
      )
      .mockResolvedValueOnce(BigInt(0));
    const hanging = (): Promise<bigint> => new Promise(() => undefined);
    expect(await settle(checkGasCover(managerWith(failing), COVER))).toEqual({
      ok: true,
    });
    vi.setSystemTime(10_000);
    expect(await settle(checkGasCover(managerWith(hanging), COVER))).toEqual({
      ok: true,
    });
    expect(settledAt).toBe(20_000);
  });

  it("uses a covering cached balance without reading the chain", async () => {
    mockGetRedis.mockReturnValue(cacheHolding(REQUIRED) as never);
    const getBalance = vi.fn(() => Promise.resolve(BigInt(0)));
    const check = await settle(checkGasCover(managerWith(getBalance), COVER));
    expect(check).toEqual({ ok: true });
    expect(getBalance).not.toHaveBeenCalled();
  });

  it("confirms a short cached balance on the chain before refusing", async () => {
    mockGetRedis.mockReturnValue(cacheHolding(BigInt(0)) as never);
    const check = await settle(
      checkGasCover(
        managerWith(() => Promise.resolve(REQUIRED)),
        COVER
      )
    );
    expect(check).toEqual({ ok: true });
  });

  it("keeps the refusal when the symbol lookup fails", async () => {
    mockGetNativeSymbol.mockRejectedValueOnce(new Error("db down"));
    const check = await settle(
      checkGasCover(
        managerWith(() => Promise.resolve(BigInt(0))),
        COVER
      )
    );
    expect(check.ok).toBe(false);
  });

  it("passes when the balance cannot be read", async () => {
    const check = await settle(
      checkGasCover(
        managerWith(() => Promise.reject(new Error("timeout"))),
        COVER
      )
    );
    expect(check).toEqual({ ok: true });
  });
});
