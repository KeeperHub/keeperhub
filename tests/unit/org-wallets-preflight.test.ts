import { ethers } from "ethers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { mockGetNativeSymbol } = vi.hoisted(() => ({
  mockGetNativeSymbol: vi.fn((_chainId: number) => Promise.resolve("ETH")),
}));

const { mockLogUserError } = vi.hoisted(() => ({
  mockLogUserError: vi.fn(),
}));

vi.mock("@/lib/logging", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/logging")>()),
  logUserError: mockLogUserError,
}));

vi.mock("@/lib/execute/native-balance", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/execute/native-balance")>()),
  getNativeSymbol: mockGetNativeSymbol,
}));

import { SPEND_ASSET, SPEND_REFUSAL } from "@/lib/org-wallets/constants";
import {
  checkSponsoredSpend,
  describeSpendRefusal,
  refuseSponsoredSpend,
} from "@/lib/org-wallets/preflight";

const CHAIN_ID = 1;
const WALLET = "0x7a459d6b50823f4a6f870a90504d12d082b9b28b";
const TARGET = "0x779877a7b0d9e8603169ddbd7836e478b4624789";
const TOKEN = "0x1c7d4b196cb0c7b01d743fbc6116a902379c7238";
const BALANCE_OF = "0x70a08231";
const SPEND = {
  chainId: CHAIN_ID,
  from: WALLET,
  to: TARGET,
  data: "0xabcdef",
  valueWei: BigInt(0),
  token: null,
};
const TOKEN_SPEND = {
  ...SPEND,
  to: TOKEN,
  token: { address: TOKEN, amount: BigInt(100) },
};
const CONTEXT = {
  actionName: "write-contract",
  revertPrefix: "Contract call failed",
  contractInterface: undefined,
  token: null,
};
const PAUSED = new ethers.Interface(["error Paused()"]);
const coder = ethers.AbiCoder.defaultAbiCoder();

type Head = { number: number; timestamp: number };
type FakeNode = {
  call: (tx: unknown) => Promise<string>;
  getBalance: (holder: string, blockTag?: number) => Promise<bigint>;
  getBlock: (tag: string) => Promise<Head>;
  getCode: (wallet: string, blockTag?: number) => Promise<string>;
};

/** An EIP-7702 delegation designator: the wallet already runs code. */
const DELEGATED = `0xef0100${"11".repeat(20)}`;

/** The chain head now: a new block each call, stamped with the (fake) clock. */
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

/** Every balanceOf call the fake node answered, for pinning checks. */
const balanceOfCalls: unknown[] = [];

beforeEach(() => {
  balanceOfCalls.length = 0;
  mockLogUserError.mockClear();
  mockGetNativeSymbol.mockReset();
  mockGetNativeSymbol.mockImplementation(() => Promise.resolve("ETH"));
});

/**
 * A manager over one fake node of a delegated wallet. balanceOf answers
 * `tokenHeld` only for the wallet, and fails when it is undefined.
 */
function managerFor(node: Partial<FakeNode>, tokenHeld?: bigint): never {
  const call = node.call ?? (() => Promise.resolve("0x"));
  const full: FakeNode = {
    getBalance: () => Promise.resolve(BigInt(0)),
    getBlock: liveHead(),
    getCode: () => Promise.resolve(DELEGATED),
    ...node,
    call: (tx) => {
      const { data = "" } = tx as { data?: string };
      if (!data.startsWith(BALANCE_OF)) {
        return call(tx);
      }
      balanceOfCalls.push(tx);
      const [holder] = coder.decode(["address"], `0x${data.slice(10)}`);
      if (tokenHeld === undefined || holder.toLowerCase() !== WALLET) {
        return Promise.reject(new Error("balanceOf failed"));
      }
      return Promise.resolve(coder.encode(["uint256"], [tokenHeld]));
    },
  };
  return {
    executeWithFailover: (fn: (p: unknown) => unknown) =>
      Promise.resolve().then(() =>
        // ethers.Contract needs a runner that can call.
        fn({ ...full, provider: full })
      ),
  } as never;
}

function callException(message: string, data: string | null): Error {
  return ethers.makeError(message, "CALL_EXCEPTION", {
    action: "call",
    data,
    reason: null,
    transaction: { to: TARGET, data: "0x" },
    invocation: null,
    revert: null,
  });
}

function stringRevert(reason: string): Error {
  return callException(
    "execution reverted",
    ethers.concat(["0x08c379a0", coder.encode(["string"], [reason])])
  );
}

const REVERT = stringRevert("nope");
const reverts = (): Promise<string> => Promise.reject(REVERT);
/** A read that never answers, as a hung RPC. */
const hangs = <T>(): Promise<T> => new Promise<T>(() => undefined);

describe("checkSponsoredSpend", () => {
  it("runs the call from the wallet with its data and value", async () => {
    const call = vi.fn((_tx: unknown) => Promise.resolve("0x"));
    await checkSponsoredSpend(
      managerFor({ call, getBalance: () => Promise.resolve(BigInt(9)) }),
      { ...SPEND, valueWei: BigInt(7) }
    );
    expect(call).toHaveBeenCalledWith({
      from: WALLET,
      to: TARGET,
      data: "0xabcdef",
      value: BigInt(7),
      blockTag: undefined,
    });
  });

  it("pins every read to the block it is given", async () => {
    const call = vi.fn((_tx: unknown) => Promise.resolve("0x"));
    const getBalance = vi.fn(() => Promise.resolve(BigInt(9)));
    await checkSponsoredSpend(
      managerFor({ call, getBalance }, BigInt(100)),
      { ...TOKEN_SPEND, valueWei: BigInt(1) },
      123
    );
    for (const [tx] of call.mock.calls) {
      expect(tx).toMatchObject({ blockTag: 123 });
    }
    expect(balanceOfCalls.at(-1)).toMatchObject({ blockTag: 123 });
    expect(getBalance).toHaveBeenCalledWith(WALLET, 123);
    const getCode = vi.fn(() => Promise.resolve(DELEGATED));
    await checkSponsoredSpend(
      managerFor({ call: reverts, getCode }),
      SPEND,
      123
    );
    expect(getCode).toHaveBeenCalledWith(WALLET, 123);
  });

  it("passes a call that runs, with no value, without reading the balance", async () => {
    const getBalance = vi.fn(() => Promise.resolve(BigInt(0)));
    const check = await checkSponsoredSpend(managerFor({ getBalance }), SPEND);
    expect(check).toEqual({ ok: true });
    expect(getBalance).not.toHaveBeenCalled();
  });

  it("refuses a call the node says reverts, keeping the answer", async () => {
    const check = await checkSponsoredSpend(
      managerFor({ call: reverts }),
      SPEND
    );
    expect(check).toEqual({
      ok: false,
      code: SPEND_REFUSAL.SIMULATION_REVERTED,
      error: REVERT,
    });
  });

  it("passes an out-of-gas answer, a node error and a network error", async () => {
    const errors = [
      callException("out of gas", null),
      callException("missing trie node", null),
      new Error("socket hang up"),
    ];
    for (const error of errors) {
      const check = await checkSponsoredSpend(
        managerFor({ call: () => Promise.reject(error) }),
        SPEND
      );
      expect(check).toEqual({ ok: true });
    }
  });

  it("refuses a value above the balance", async () => {
    const check = await checkSponsoredSpend(
      managerFor({ getBalance: () => Promise.resolve(BigInt(9)) }),
      { ...SPEND, valueWei: BigInt(10) }
    );
    expect(check).toEqual({
      ok: false,
      code: SPEND_REFUSAL.INSUFFICIENT_BALANCE,
      asset: SPEND_ASSET.NATIVE,
      balance: BigInt(9),
      required: BigInt(10),
    });
  });

  it("passes a value equal to the balance, and when the balance cannot be read", async () => {
    const covered = await checkSponsoredSpend(
      managerFor({ getBalance: () => Promise.resolve(BigInt(10)) }),
      { ...SPEND, valueWei: BigInt(10) }
    );
    const unread = await checkSponsoredSpend(
      managerFor({ getBalance: () => Promise.reject(new Error("timeout")) }),
      { ...SPEND, valueWei: BigInt(10) }
    );
    const garbled = await checkSponsoredSpend(
      managerFor({
        getBalance: () => Promise.resolve("9" as unknown as bigint),
      }),
      { ...SPEND, valueWei: BigInt(10) }
    );
    expect(covered).toEqual({ ok: true });
    expect(unread).toEqual({ ok: true });
    expect(garbled).toEqual({ ok: true });
  });

  it("reports a short token balance as the cause of a revert", async () => {
    const check = await checkSponsoredSpend(
      managerFor({ call: reverts }, BigInt(99)),
      TOKEN_SPEND
    );
    expect(check).toEqual({
      ok: false,
      code: SPEND_REFUSAL.INSUFFICIENT_BALANCE,
      asset: SPEND_ASSET.TOKEN,
      balance: BigInt(99),
      required: BigInt(100),
    });
  });

  it("passes a short token balance when the call itself runs, as rounding tokens do", async () => {
    const check = await checkSponsoredSpend(
      managerFor({}, BigInt(99)),
      TOKEN_SPEND
    );
    expect(check).toEqual({ ok: true });
  });

  it("reports the revert when the token balance covers or cannot be read", async () => {
    for (const held of [BigInt(100), undefined]) {
      const check = await checkSponsoredSpend(
        managerFor({ call: reverts }, held),
        TOKEN_SPEND
      );
      expect(check).toMatchObject({ code: SPEND_REFUSAL.SIMULATION_REVERTED });
    }
  });

  it("reports a short native balance before a revert", async () => {
    const check = await checkSponsoredSpend(
      managerFor({
        call: reverts,
        getBalance: () => Promise.resolve(BigInt(1)),
      }),
      { ...SPEND, valueWei: BigInt(2) }
    );
    expect(check).toMatchObject({ asset: SPEND_ASSET.NATIVE });
  });

  it("passes a revert from a wallet not yet delegated, or of unread code", async () => {
    const plain = () => Promise.resolve("0x");
    const unread = () => Promise.reject(new Error("timeout"));
    for (const getCode of [plain, unread]) {
      const check = await checkSponsoredSpend(
        managerFor({ call: reverts, getCode }, BigInt(100)),
        TOKEN_SPEND
      );
      expect(check).toEqual({ ok: true });
    }
  });

  it("passes an unread token balance from a wallet not yet delegated", async () => {
    const check = await checkSponsoredSpend(
      managerFor({ call: reverts, getCode: () => Promise.resolve("0x") }),
      TOKEN_SPEND
    );
    expect(check).toEqual({ ok: true });
  });

  it("refuses a short token balance from a wallet not yet delegated", async () => {
    const check = await checkSponsoredSpend(
      managerFor(
        { call: reverts, getCode: () => Promise.resolve("0x") },
        BigInt(1)
      ),
      TOKEN_SPEND
    );
    expect(check).toMatchObject({
      ok: false,
      code: SPEND_REFUSAL.INSUFFICIENT_BALANCE,
      asset: SPEND_ASSET.TOKEN,
    });
  });

  it("still refuses a short value from a wallet not yet delegated", async () => {
    const check = await checkSponsoredSpend(
      managerFor({
        getBalance: () => Promise.resolve(BigInt(1)),
        getCode: () => Promise.resolve("0x"),
      }),
      { ...SPEND, valueWei: BigInt(2) }
    );
    expect(check).toMatchObject({ asset: SPEND_ASSET.NATIVE });
  });
});

describe("describeSpendRefusal", () => {
  const reverted = (error: unknown) =>
    ({ ok: false, code: SPEND_REFUSAL.SIMULATION_REVERTED, error }) as const;
  const short = (
    asset: "native" | "token",
    balance: bigint,
    required: bigint
  ) =>
    ({
      ok: false,
      code: SPEND_REFUSAL.INSUFFICIENT_BALANCE,
      asset,
      balance,
      required,
    }) as const;

  it("decodes a revert with the step's own prefix", async () => {
    const report = await describeSpendRefusal(reverted(REVERT), SPEND, CONTEXT);
    expect(report.error).toBe("Contract call failed: Error(nope)");
    expect(report.rejection).toEqual({ kind: "string-revert", reason: "nope" });
  });

  it("gives no rejection for a revert it cannot read", async () => {
    const report = await describeSpendRefusal(
      reverted(callException("execution reverted", "0x")),
      SPEND,
      CONTEXT
    );
    expect(report.rejection).toBeUndefined();
  });

  it("words with extra error ABIs but types the rejection by the contract's own", async () => {
    const paused = callException(
      "execution reverted",
      PAUSED.encodeErrorResult("Paused", [])
    );
    const extraOnly = await describeSpendRefusal(reverted(paused), SPEND, {
      ...CONTEXT,
      wordingInterface: PAUSED,
    });
    const declared = await describeSpendRefusal(reverted(paused), SPEND, {
      ...CONTEXT,
      contractInterface: PAUSED,
    });
    expect(extraOnly).toEqual({
      error: "Contract call failed: Paused",
      rejection: undefined,
    });
    expect(declared.rejection).toEqual({
      kind: "contract-custom",
      name: "Paused",
    });
  });

  it("cuts a revert text at 1000 characters", async () => {
    const prefix = "Contract call failed: Error(";
    const fits = await describeSpendRefusal(
      reverted(stringRevert("x".repeat(1000 - prefix.length - 1))),
      SPEND,
      CONTEXT
    );
    const long = await describeSpendRefusal(
      reverted(stringRevert("x".repeat(5000))),
      SPEND,
      CONTEXT
    );
    expect(fits.error).toHaveLength(1000);
    expect(fits.error.endsWith(")")).toBe(true);
    expect(long.error).toHaveLength(1000);
    expect(long.error.endsWith("...")).toBe(true);
    // A contract's hidden characters never reach the step error.
    const hidden = await describeSpendRefusal(
      reverted(stringRevert("a\nb\u202ec")),
      SPEND,
      CONTEXT
    );
    expect(hidden.error).toBe("Contract call failed: Error(a b c)");
    expect(hidden.rejection).toEqual({
      kind: "string-revert",
      reason: "a b c",
    });
    expect(long.rejection).toMatchObject({ kind: "string-revert" });
    expect((long.rejection as { reason: string }).reason).toHaveLength(1000);
  });

  it("words a native shortfall as the direct path does, naming the wallet", async () => {
    const report = await describeSpendRefusal(
      short("native", ethers.parseEther("1"), ethers.parseEther("2")),
      SPEND,
      CONTEXT
    );
    expect(report.error).toMatch(
      /^Insufficient ETH balance\. Have: 1\.0, Need: 2\.0\. Fund 0x7a45/
    );
    expect(report.rejection).toBeUndefined();
    // A chain's symbol is cleaned and capped like any refusal text.
    const odd = await describeSpendRefusal(
      short("native", BigInt(1), BigInt(2)),
      SPEND,
      CONTEXT,
      () => Promise.resolve(`E\u0007TH${"x".repeat(2000)}`)
    );
    expect(odd.error).toMatch(/^Insufficient E TH/);
    expect(odd.error).toHaveLength(1000);
  });

  it("words a token shortfall with the typed amount and what to add", async () => {
    const report = await describeSpendRefusal(
      short("token", BigInt(1_500_000), BigInt(2_000_000)),
      SPEND,
      {
        ...CONTEXT,
        token: {
          symbol: "USDC",
          format: (raw: bigint) => ethers.formatUnits(raw, 6),
          typedAmount: "2",
        },
      }
    );
    expect(report.error).toBe(
      `Insufficient USDC balance. Have: 1.5, Need: 2. Fund ${WALLET} with at least 0.5 USDC on this chain and retry.`
    );
  });

  it("cuts a token's own long symbol, and words raw units with no display", async () => {
    const hostile = await describeSpendRefusal(
      short("token", BigInt(1), BigInt(3)),
      SPEND,
      {
        ...CONTEXT,
        token: { symbol: "S".repeat(5000), format: String, typedAmount: "3" },
      }
    );
    const bare = await describeSpendRefusal(
      short("token", BigInt(1), BigInt(3)),
      SPEND,
      CONTEXT
    );
    expect(hostile.error).toContain(
      `Insufficient ${"S".repeat(29)}... balance.`
    );
    // One word, as alerts match it, with no hidden characters or markup.
    const spaced = await describeSpendRefusal(
      short("token", BigInt(1), BigInt(3)),
      SPEND,
      {
        ...CONTEXT,
        token: {
          symbol: " USD Coin\u0007x\u202e<!channel>\n",
          format: String,
          typedAmount: "3",
        },
      }
    );
    expect(spaced.error).toMatch(
      /^Insufficient USD-Coin-x--!channel- balance\./
    );
    // A cut never splits an emoji.
    const emoji = await describeSpendRefusal(
      short("token", BigInt(1), BigInt(3)),
      SPEND,
      {
        ...CONTEXT,
        token: {
          symbol: "\u{1F600}".repeat(40),
          format: String,
          typedAmount: "3",
        },
      }
    );
    // The whole message is capped, however long the typed amount.
    const typed = await describeSpendRefusal(
      short("token", BigInt(1), BigInt(3)),
      SPEND,
      {
        ...CONTEXT,
        token: {
          symbol: "USDC",
          format: String,
          typedAmount: "9".repeat(2000),
        },
      }
    );
    expect(typed.error).toHaveLength(1000);
    expect(emoji.error).toContain(
      `Insufficient ${"\u{1F600}".repeat(14)}... balance.`
    );
    expect(bare.error).toMatch(
      /^Insufficient token balance\. Have: 1, Need: 3\./
    );
  });
});

describe("refuseSponsoredSpend", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    settledAt = 0;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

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

  it("goes ahead at once when the check passes", async () => {
    const getBlock = vi.fn(liveHead());
    const result = await settle(
      refuseSponsoredSpend(managerFor({ getBlock }), SPEND, CONTEXT)
    );
    expect(result).toBeNull();
    expect(getBlock).not.toHaveBeenCalled();
    expect(mockLogUserError).not.toHaveBeenCalled();
  });

  it("refuses, as the step returns it, once the revert holds on a later block", async () => {
    const call = vi.fn(reverts);
    const result = await settle(
      refuseSponsoredSpend(managerFor({ call }), SPEND, CONTEXT)
    );
    expect(result).toEqual({
      success: false,
      error: "Contract call failed: Error(nope)",
      rejection: { kind: "string-revert", reason: "nope" },
      broadcastAttempted: false,
    });
    expect(call).toHaveBeenCalledTimes(2);
    expect(mockLogUserError).toHaveBeenCalledTimes(1);
    expect(mockLogUserError.mock.calls[0]?.[3]).toEqual({
      plugin_name: "web3",
      action_name: "write-contract",
      chain_id: "1",
      reason: "SIMULATION_REVERTED",
    });
  });

  it("confirms on the first block made after the step began, pinned to it", async () => {
    vi.setSystemTime(10_500);
    // Over a second past the start, for clock skew: 12 qualifies, 11 does not.
    const blocks = [
      { number: 7, timestamp: 10 },
      { number: 8, timestamp: 11 },
      { number: 9, timestamp: 12 },
    ];
    const call = vi.fn((_tx: unknown) => reverts());
    const getBlock = vi.fn(() =>
      Promise.resolve(blocks.shift() ?? { number: 9, timestamp: 12 })
    );
    await settle(
      refuseSponsoredSpend(managerFor({ call, getBlock }), SPEND, CONTEXT)
    );
    expect(getBlock).toHaveBeenCalledTimes(3);
    expect(call.mock.calls[1]?.[0]).toMatchObject({ blockTag: 9 });
  });

  it("goes ahead when the later block no longer reverts, as after a lagging RPC", async () => {
    const call = vi
      .fn((_tx: unknown) => Promise.resolve("0x"))
      .mockImplementationOnce(reverts);
    const result = await settle(
      refuseSponsoredSpend(managerFor({ call }), SPEND, CONTEXT)
    );
    expect(result).toBeNull();
  });

  it("goes ahead when no later block comes within 20 s", async () => {
    vi.setSystemTime(10_000);
    const stuck = { number: 7, timestamp: 10 };
    const getBlock = vi.fn(() => Promise.resolve(stuck));
    const result = await settle(
      refuseSponsoredSpend(
        managerFor({ call: reverts, getBlock }),
        SPEND,
        CONTEXT
      )
    );
    expect(result).toBeNull();
    expect(settledAt).toBe(30_000);
  });

  it("goes ahead at once when the head cannot be read, or hangs past the bound", async () => {
    vi.setSystemTime(10_000);
    const failing = await settle(
      refuseSponsoredSpend(
        managerFor({
          call: reverts,
          getBlock: () => Promise.reject(new Error("timeout")),
        }),
        SPEND,
        CONTEXT
      )
    );
    expect(failing).toBeNull();
    expect(settledAt).toBe(10_000);
    const hanging = await settle(
      refuseSponsoredSpend(
        managerFor({ call: reverts, getBlock: hangs }),
        SPEND,
        CONTEXT
      )
    );
    expect(hanging).toBeNull();
    expect(settledAt).toBe(20_000);
  });

  it("goes ahead when the confirming check hangs past its bound", async () => {
    vi.setSystemTime(10_000);
    const call = vi
      .fn((_tx: unknown): Promise<string> => hangs())
      .mockImplementationOnce(reverts);
    const result = await settle(
      refuseSponsoredSpend(managerFor({ call }), SPEND, CONTEXT)
    );
    expect(result).toBeNull();
    expect(settledAt).toBe(22_000);
  });

  it("goes ahead when the first check hangs past its bound", async () => {
    vi.setSystemTime(10_000);
    const result = await settle(
      refuseSponsoredSpend(managerFor({ call: hangs }), SPEND, CONTEXT)
    );
    expect(result).toBeNull();
    expect(settledAt).toBe(20_000);
  });

  it("ends a refusal within the 30 s budget, however its reads are spread", async () => {
    vi.setSystemTime(10_000);
    mockGetNativeSymbol.mockImplementationOnce(() => hangs());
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
        ? Promise.resolve(BigInt(1))
        : new Promise((resolve) => {
            setTimeout(() => resolve(BigInt(1)), 5000);
          });
    const result = await settle(
      refuseSponsoredSpend(
        managerFor({ getBalance, getBlock }),
        { ...SPEND, valueWei: BigInt(2) },
        CONTEXT
      )
    );
    expect(result?.broadcastAttempted).toBe(false);
    expect(settledAt).toBe(40_000);
  });

  it("keeps the refusal when the symbol for the wording hangs", async () => {
    vi.setSystemTime(10_000);
    mockGetNativeSymbol.mockImplementationOnce(() => hangs());
    const result = await settle(
      refuseSponsoredSpend(
        managerFor({ getBalance: () => Promise.resolve(BigInt(1)) }),
        { ...SPEND, valueWei: BigInt(2) },
        CONTEXT
      )
    );
    expect(result?.error).toMatch(/^Insufficient native balance\./);
    expect(settledAt).toBe(22_000);
    expect(mockLogUserError.mock.calls[0]?.[3]).toMatchObject({
      reason: SPEND_REFUSAL.INSUFFICIENT_BALANCE,
      asset: SPEND_ASSET.NATIVE,
    });
  });

  it("goes ahead rather than throw when wording the refusal fails", async () => {
    const result = await settle(
      refuseSponsoredSpend(
        managerFor({ call: reverts }, BigInt(1)),
        TOKEN_SPEND,
        {
          ...CONTEXT,
          token: {
            symbol: "USDC",
            format: () => {
              throw new Error("bad decimals");
            },
            typedAmount: "1",
          },
        }
      )
    );
    expect(result).toBeNull();
  });
});
