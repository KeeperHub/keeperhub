import { ethers, getAddress } from "ethers";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const mocks = vi.hoisted(() => ({
  recordShortfall: vi.fn((_record: unknown) => Promise.resolve()),
  closeShortfalls: vi.fn((..._args: unknown[]) => Promise.resolve()),
  addRunFallbackChain: vi.fn((..._args: unknown[]) => Promise.resolve()),
  findActiveWalletRow: vi.fn(),
  checkGasCredits: vi.fn(),
  readRpcFor: vi.fn((rpc: unknown) => Promise.resolve(rpc)),
  priorityFeeLimit: vi.fn(() => Promise.resolve(BigInt(3))),
}));

vi.mock("@/lib/org-wallets/alerts", () => ({
  recordShortfall: mocks.recordShortfall,
  closeShortfalls: mocks.closeShortfalls,
}));
// Like the real strategy: a margin on the estimate, and a cap when set.
vi.mock("@/lib/web3/gas-strategy", () => ({
  getGasStrategy: () => ({
    getGasConfig: (
      _provider: unknown,
      units: bigint,
      _chainId: number,
      multiplier?: number,
      limit?: bigint,
      _rpc?: unknown,
      _tip?: bigint,
      maxFee?: bigint
    ) =>
      Promise.resolve({
        gasLimit: limit ?? units * BigInt(multiplier ?? 2),
        maxFeePerGas: maxFee ?? BigInt(10),
        maxPriorityFeePerGas: BigInt(1),
      }),
    priorityFeeLimit: () => mocks.priorityFeeLimit(),
  }),
}));
const TIP_LIMIT = BigInt(3);
vi.mock("@/lib/org-wallets/repository", () => ({
  addRunFallbackChain: mocks.addRunFallbackChain,
  findActiveWalletRow: mocks.findActiveWalletRow,
}));
vi.mock("@/lib/billing/gas-credits", () => ({
  checkGasCredits: mocks.checkGasCredits,
}));
// The fake node answers reads; a private relay is covered by the steps.
vi.mock("@/lib/rpc/read-provider", () => ({
  readRpcFor: (rpc: unknown) => mocks.readRpcFor(rpc),
}));
vi.mock("@/lib/execute/native-balance", () => ({
  getNativeSymbol: () => Promise.resolve("ETH"),
}));

import { INSUFFICIENT_BALANCE_PATTERN } from "@/lib/errors/classify";
import {
  SPEND_ASSET,
  SPEND_REFUSAL,
  WALLET_SOURCE,
} from "@/lib/org-wallets/constants";
import {
  type SpendChoice,
  spendCover,
  walletForSpend,
} from "@/lib/org-wallets/fallback";
import { takeStepWallet } from "@/lib/org-wallets/step-wallet-record";
import type { SigningWallet, SpendNeed } from "@/lib/org-wallets/types";
import { orgScope } from "@/lib/rpc/engine/scope";
import type { RpcProviderManager } from "@/lib/rpc/providers";
import { maxFeeForTips } from "@/lib/web3/bundles/plan";

const OWN = "0x00000000000000000000000000000000000000a1";
const BACKUP = "0x00000000000000000000000000000000000000b2";
const TOKEN = "0x1c7d4b196cb0c7b01d743fbc6116a902379c7238";
const GAS_UNITS = BigInt(21_000);
const FEE = BigInt(10);
const GAS_COST = GAS_UNITS * BigInt(2) * FEE;
const TEMPO = 4217;
const coder = ethers.AbiCoder.defaultAbiCoder();

type Balances = Record<string, { native: bigint | null; token?: bigint }>;

// The latest block the fake node reports; null until a test sets one.
const chain: {
  latest: {
    number: number;
    baseFeePerGas: bigint;
    gasUsed: bigint;
    gasLimit: bigint;
  } | null;
} = { latest: null };

/** A node answering balances by holder; null throws, like a failed read. */
function fakeRpc(
  balances: Balances,
  gas: "ok" | "fails" = "ok",
  estimated: string[] = []
): RpcProviderManager {
  const provider = {
    getBalance: (holder: string) => {
      const value = balances[holder.toLowerCase()]?.native;
      return value === null || value === undefined
        ? Promise.reject(new Error("read failed"))
        : Promise.resolve(value);
    },
    estimateGas: (tx: { data: string; value?: bigint }) => {
      estimated.push(tx.data);
      // Like a node: a token transfer that also sends native value reverts.
      const valueToCall =
        tx.data !== "0x" && (tx.value ?? BigInt(0)) > BigInt(0);
      return gas === "ok" && !valueToCall
        ? Promise.resolve(GAS_UNITS)
        : Promise.reject(new Error("insufficient funds for gas"));
    },
    getFeeData: () => Promise.resolve({ maxFeePerGas: FEE, gasPrice: FEE }),
    getBlock: () => Promise.resolve(chain.latest),
    call: (tx: { data: string }) => {
      const holder = `0x${tx.data.slice(-40)}`.toLowerCase();
      return Promise.resolve(
        coder.encode(["uint256"], [balances[holder]?.token ?? BigInt(0)])
      );
    },
  };
  return {
    executeWithFailover: (fn: (p: unknown) => unknown) =>
      Promise.resolve().then(() => fn(provider)),
    getProvider: () => provider,
  } as unknown as RpcProviderManager;
}

const nativeNeed = (valueWei: bigint, gasPaidByWallet = true): SpendNeed => ({
  to: BACKUP,
  data: "0x",
  valueWei,
  token: null,
  gasPaidByWallet,
});

const tokenNeed = (amount: bigint): SpendNeed => ({
  to: TOKEN,
  data: "0x",
  valueWei: BigInt(0),
  token: {
    address: TOKEN,
    amount,
    symbol: "USDC",
    decimals: 6,
    shown: (raw) => raw / BigInt(2),
  },
  gasPaidByWallet: false,
});

const own: SigningWallet = {
  id: "w-own",
  address: OWN,
  turnkeySubOrgId: "sub-own",
  isPrimary: false,
  source: WALLET_SOURCE.WORKFLOW,
  fallbackWalletId: "w-backup",
};

const backupRow = {
  id: "w-backup",
  walletAddress: BACKUP,
  turnkeySubOrgId: "sub-backup",
  isPrimary: true,
  label: "Backup",
};

type Refusal = Extract<SpendChoice, { ok: false }>;

function decide(
  balances: Balances,
  need: SpendNeed,
  overrides: Partial<Parameters<typeof walletForSpend>[0]> = {}
): Promise<SigningWallet | Refusal> {
  return walletForSpend({
    // The shape the workflow executor gives every step.
    context: {
      executionId: "run-1",
      organizationId: "org-1",
      workflowId: "wf-1",
    },
    organizationId: "org-1",
    chainId: 1,
    rpcManager: fakeRpc(balances),
    rpcScope: orgScope("org-1"),
    chosen: own,
    need: () => Promise.resolve(need),
    ...overrides,
  }).then((choice) => (choice.ok ? choice.wallet : choice));
}

describe("spendCover", () => {
  it("counts gas only when the wallet pays it", async () => {
    const rpc = fakeRpc({ [OWN]: { native: BigInt(100) } });
    expect(
      (await spendCover(rpc, 1, OWN, nativeNeed(BigInt(100), false))).state
    ).toBe("covered");
    expect(await spendCover(rpc, 1, OWN, nativeNeed(BigInt(100)))).toEqual({
      state: "short",
      asset: SPEND_ASSET.NATIVE,
      assetKey: SPEND_ASSET.NATIVE,
      neededWei: BigInt(100) + GAS_COST,
      balanceWei: BigInt(100),
    });
  });

  it("is unknown when the balance cannot be read", async () => {
    const rpc = fakeRpc({ [OWN]: { native: null } });
    expect((await spendCover(rpc, 1, OWN, nativeNeed(BigInt(1)))).state).toBe(
      "unknown"
    );
  });

  it("prices gas as the send will: the strategy's limit and the step's fee cap", async () => {
    const rpc = fakeRpc({ [OWN]: { native: BigInt(1_000_000) } });
    const capped = {
      ...nativeNeed(BigInt(0)),
      gas: { gasLimitOverride: BigInt(50_000), maxFeeOverride: BigInt(3) },
    };
    expect(await spendCover(rpc, 1, OWN, capped)).toEqual({
      state: "covered",
      covered: [{ assetKey: SPEND_ASSET.NATIVE, amount: BigInt(150_000) }],
    });
  });

  it("asks the node with the call data each holder would send", async () => {
    const estimated: string[] = [];
    const rpc = fakeRpc(
      { [OWN]: { native: BigInt(1_000_000) } },
      "ok",
      estimated
    );
    await spendCover(rpc, 1, OWN, {
      ...nativeNeed(BigInt(0)),
      dataFor: (holder) => `0xfeed${holder.slice(2)}`,
    });
    expect(estimated).toEqual([`0xfeed${OWN.slice(2)}`]);
  });

  it("when gas cannot be estimated, is short below the cheapest send and unknown above it", async () => {
    const floor = GAS_UNITS * FEE;
    const poor = fakeRpc({ [OWN]: { native: floor - BigInt(1) } }, "fails");
    expect(await spendCover(poor, 1, OWN, nativeNeed(BigInt(0)))).toMatchObject(
      {
        state: "short",
        neededWei: floor,
      }
    );
    const rich = fakeRpc({ [OWN]: { native: floor } }, "fails");
    expect((await spendCover(rich, 1, OWN, nativeNeed(BigInt(0)))).state).toBe(
      "unknown"
    );
  });

  it("checks the token before the native balance", async () => {
    const rpc = fakeRpc({
      [OWN]: { native: BigInt(1_000_000), token: BigInt(5) },
    });
    expect(await spendCover(rpc, 1, OWN, tokenNeed(BigInt(6)))).toMatchObject({
      state: "short",
      asset: SPEND_ASSET.TOKEN,
      neededWei: BigInt(6),
      balanceWei: BigInt(5),
    });
    expect((await spendCover(rpc, 1, OWN, tokenNeed(BigInt(5)))).state).toBe(
      "covered"
    );
  });
});

describe("walletForSpend", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findActiveWalletRow.mockResolvedValue(backupRow);
    mocks.checkGasCredits.mockResolvedValue({ allowed: true });
  });

  it("reads balances through the read RPC, never the private relay that sends", async () => {
    const relay = fakeRpc({
      [OWN]: { native: null },
      [BACKUP]: { native: null },
    });
    const wallet = await decide({}, nativeNeed(BigInt(100)), {
      rpcManager: relay,
      readRpc: fakeRpc({
        [OWN]: { native: BigInt(1) },
        [BACKUP]: { native: BigInt(1_000_000) },
      }),
    });
    expect((wallet as SigningWallet).source).toBe(WALLET_SOURCE.FALLBACK);
  });

  it("stays on the workflow's wallet when no read RPC can be had", async () => {
    mocks.readRpcFor.mockRejectedValueOnce(new Error("no chain config"));
    const wallet = await decide(
      { [OWN]: { native: BigInt(1) }, [BACKUP]: { native: BigInt(1_000_000) } },
      nativeNeed(BigInt(100))
    );
    expect(wallet).toBe(own);
  });

  it("counts gas for a sponsorable send once the org's gas credits are out", async () => {
    // The token is covered on both; only the fallback holds gas.
    const balances = {
      [OWN]: { native: BigInt(0), token: BigInt(1_000_000) },
      [BACKUP]: { native: BigInt(1_000_000), token: BigInt(1_000_000) },
    };
    expect(await decide(balances, tokenNeed(BigInt(10)))).toBe(own);
    mocks.checkGasCredits.mockResolvedValue({ allowed: false });
    const wallet = await decide(balances, tokenNeed(BigInt(10)));
    expect((wallet as SigningWallet).source).toBe(WALLET_SOURCE.FALLBACK);
  });

  it("keeps the workflow's wallet when it can pay, and closes its shortfall", async () => {
    const wallet = await decide(
      { [OWN]: { native: BigInt(1_000_000) } },
      nativeNeed(BigInt(1))
    );
    expect(wallet).toBe(own);
    expect(mocks.closeShortfalls).toHaveBeenCalledWith("org-1", "w-own", 1, [
      { assetKey: SPEND_ASSET.NATIVE, amount: BigInt(1) + GAS_COST },
    ]);
    expect(mocks.recordShortfall).not.toHaveBeenCalled();
  });

  it("moves to the fallback when short and the fallback covers it", async () => {
    const wallet = await decide(
      { [OWN]: { native: BigInt(1) }, [BACKUP]: { native: BigInt(1_000_000) } },
      nativeNeed(BigInt(100))
    );
    expect(wallet).toMatchObject({
      id: "w-backup",
      address: BACKUP,
      source: WALLET_SOURCE.FALLBACK,
    });
    expect(mocks.addRunFallbackChain).toHaveBeenCalledWith("run-1", 1);
    expect(mocks.recordShortfall).toHaveBeenCalledWith(
      expect.objectContaining({
        walletId: "w-own",
        fallbackWalletId: "w-backup",
        workflowId: "wf-1",
        symbol: "ETH",
        decimals: 18,
      })
    );
  });

  it("notes the wallet it chose on the step, for the step's log", async () => {
    const context = {
      executionId: "run-1",
      organizationId: "org-1",
      workflowId: "wf-1",
    };
    await decide(
      { [OWN]: { native: BigInt(1) }, [BACKUP]: { native: BigInt(1_000_000) } },
      nativeNeed(BigInt(100)),
      { context }
    );
    expect(takeStepWallet(context)).toEqual({
      walletId: "w-backup",
      address: BACKUP,
      source: "fallback",
    });
  });

  it("refuses when both are short, naming both wallets and what each holds", async () => {
    mocks.findActiveWalletRow.mockImplementation((_org: string, id: string) =>
      Promise.resolve(id === "w-own" ? { label: "Ops" } : backupRow)
    );
    const refused = await decide(
      { [OWN]: { native: BigInt(1) }, [BACKUP]: { native: BigInt(2) } },
      nativeNeed(BigInt(100))
    );
    expect(refused).toMatchObject({
      ok: false,
      code: SPEND_REFUSAL.INSUFFICIENT_BALANCE,
    });
    const message = (refused as Refusal).message;
    expect(message).toMatch(INSUFFICIENT_BALANCE_PATTERN);
    expect(message).toContain(`Ops (${getAddress(OWN)}) holds`);
    expect(message).toContain(`Backup (${getAddress(BACKUP)}) holds`);
    expect(mocks.addRunFallbackChain).not.toHaveBeenCalled();
  });

  it("names the workflow's wallet generically when its row is gone", async () => {
    mocks.findActiveWalletRow.mockImplementation((_org: string, id: string) =>
      Promise.resolve(id === "w-own" ? null : backupRow)
    );
    const refused = await decide(
      { [OWN]: { native: BigInt(1) }, [BACKUP]: { native: BigInt(2) } },
      nativeNeed(BigInt(100))
    );
    expect((refused as Refusal).message).toContain(
      `The workflow's wallet (${getAddress(OWN)}) holds`
    );
  });

  it("stays when the fallback's balance is short but the workflow's cannot be read", async () => {
    const wallet = await decide(
      { [OWN]: { native: null }, [BACKUP]: { native: BigInt(2) } },
      nativeNeed(BigInt(100))
    );
    expect(wallet).toBe(own);
  });

  it("stays when the balance cannot be read", async () => {
    const wallet = await decide(
      { [OWN]: { native: null }, [BACKUP]: { native: BigInt(1_000_000) } },
      nativeNeed(BigInt(100))
    );
    expect(wallet).toBe(own);
  });

  it("stays when the fallback's balance cannot be read", async () => {
    const wallet = await decide(
      { [OWN]: { native: BigInt(1) }, [BACKUP]: { native: null } },
      nativeNeed(BigInt(100))
    );
    expect(wallet).toBe(own);
  });

  it("passes through without a fallback, outside a run, or off the workflow's wallet", async () => {
    const need = vi.fn(() => Promise.resolve(nativeNeed(BigInt(100))));
    const short = { [OWN]: { native: BigInt(1) } };
    expect(
      await decide(short, nativeNeed(BigInt(100)), {
        chosen: { ...own, fallbackWalletId: null },
        need,
      })
    ).toMatchObject({ id: "w-own" });
    // Direct execution: an execution id and the org, but no workflow.
    expect(
      await decide(short, nativeNeed(BigInt(100)), {
        context: { executionId: "x", organizationId: "org-1" },
        need,
      })
    ).toBe(own);
    const primary = { ...own, source: WALLET_SOURCE.PRIMARY };
    expect(
      await decide(short, nativeNeed(BigInt(100)), { chosen: primary, need })
    ).toBe(primary);
    expect(need).not.toHaveBeenCalled();
  });

  it("stays when the run cannot be marked as on the fallback, so a retry finds its send", async () => {
    mocks.addRunFallbackChain.mockRejectedValueOnce(new Error("db down"));
    const wallet = await decide(
      { [OWN]: { native: BigInt(1) }, [BACKUP]: { native: BigInt(1_000_000) } },
      nativeNeed(BigInt(100))
    );
    expect(wallet).toBe(own);
    expect(mocks.recordShortfall).not.toHaveBeenCalled();
  });

  it("sends from the fallback even when the shortfall record cannot be written", async () => {
    mocks.recordShortfall.mockRejectedValueOnce(new Error("db down"));
    const wallet = await decide(
      { [OWN]: { native: BigInt(1) }, [BACKUP]: { native: BigInt(1_000_000) } },
      nativeNeed(BigInt(100))
    );
    expect((wallet as SigningWallet).source).toBe(WALLET_SOURCE.FALLBACK);
  });

  it("prices a bundle at the fee cap its rising tips need, held to Max Fee", async () => {
    const rpc = fakeRpc({ [OWN]: { native: BigInt(1) } });
    const bundle = { blocks: 3, tipIncreasePercent: 200 };
    // Tips rise 1, 3, 9 but the send holds them to the chain's limit of 3.
    const raised = maxFeeForTips({
      estimatedMaxFee: FEE,
      firstTip: BigInt(1),
      increasePercent: 200,
      latest: 0,
      blocks: [1, 2, 3],
      tipLimit: TIP_LIMIT,
    });
    expect(raised).toBe(FEE - BigInt(1) + TIP_LIMIT);
    expect(
      await spendCover(rpc, 1, OWN, {
        ...nativeNeed(BigInt(0)),
        gas: { bundle },
      })
    ).toMatchObject({ neededWei: GAS_UNITS * BigInt(2) * raised });
    const capped = { bundle, maxFeeOverride: FEE + BigInt(1) };
    expect(
      await spendCover(rpc, 1, OWN, { ...nativeNeed(BigInt(0)), gas: capped })
    ).toMatchObject({ neededWei: GAS_UNITS * BigInt(2) * (FEE + BigInt(1)) });
  });

  it("prices a bundle's tips uncapped when the chain's tip limit cannot be read", async () => {
    mocks.priorityFeeLimit.mockRejectedValueOnce(new Error("no chain row"));
    const rpc = fakeRpc({ [OWN]: { native: BigInt(1) } });
    const raised = maxFeeForTips({
      estimatedMaxFee: FEE,
      firstTip: BigInt(1),
      increasePercent: 200,
      latest: 0,
      blocks: [1, 2, 3],
    });
    expect(
      await spendCover(rpc, 1, OWN, {
        ...nativeNeed(BigInt(0)),
        gas: { bundle: { blocks: 3, tipIncreasePercent: 200 } },
      })
    ).toMatchObject({ neededWei: GAS_UNITS * BigInt(2) * raised });
  });

  it("prices a bundle's later blocks at the base fee projected from the latest one", async () => {
    // Full blocks: the base fee rises 12.5% a block, past the estimate's room.
    chain.latest = {
      number: 100,
      baseFeePerGas: BigInt(1000),
      gasUsed: BigInt(30_000_000),
      gasLimit: BigInt(30_000_000),
    };
    try {
      const rpc = fakeRpc({ [OWN]: { native: BigInt(1) } });
      const bundle = { blocks: 3, tipIncreasePercent: 0 };
      const raised = maxFeeForTips({
        estimatedMaxFee: FEE,
        firstTip: BigInt(1),
        increasePercent: 0,
        latest: 100,
        blocks: [101, 102, 103],
        tipLimit: TIP_LIMIT,
        parent: {
          baseFee: BigInt(1000),
          gasUsed: BigInt(30_000_000),
          gasLimit: BigInt(30_000_000),
        },
      });
      expect(raised).toBeGreaterThan(BigInt(1000));
      expect(
        await spendCover(rpc, 1, OWN, {
          ...nativeNeed(BigInt(0)),
          gas: { bundle },
        })
      ).toMatchObject({ neededWei: GAS_UNITS * BigInt(2) * raised });
      // Send ahead 2: the window may start at 103, with two more blocks of growth.
      const ahead = maxFeeForTips({
        estimatedMaxFee: FEE,
        firstTip: BigInt(1),
        increasePercent: 0,
        latest: 100,
        firstTarget: 103,
        blocks: [103, 104, 105],
        tipLimit: TIP_LIMIT,
        parent: {
          baseFee: BigInt(1000),
          gasUsed: BigInt(30_000_000),
          gasLimit: BigInt(30_000_000),
        },
      });
      expect(ahead).toBeGreaterThan(raised);
      expect(
        await spendCover(rpc, 1, OWN, {
          ...nativeNeed(BigInt(0)),
          gas: { bundle: { ...bundle, aheadBlocks: 2 } },
        })
      ).toMatchObject({ neededWei: GAS_UNITS * BigInt(2) * ahead });
    } finally {
      chain.latest = null;
    }
  });

  it("prices a fixed Gas Limit as set, without an estimate", async () => {
    const estimated: string[] = [];
    const rpc = fakeRpc(
      { [OWN]: { native: BigInt(1_000_000) } },
      "fails",
      estimated
    );
    const fixed = {
      ...nativeNeed(BigInt(0)),
      gas: { gasLimitOverride: BigInt(500_000) },
    };
    expect(await spendCover(rpc, 1, OWN, fixed)).toMatchObject({
      state: "short",
      neededWei: BigInt(500_000) * FEE,
    });
    expect(estimated).toEqual([]);
  });

  it("on Arc, counts USDC sent and gas against the one native balance", async () => {
    const ARC = 5042;
    const ARC_USDC = "0x3600000000000000000000000000000000000000";
    // 1 USDC at 6 decimals is 1e18 native units; the wallet holds exactly that.
    const wallet = await decide(
      {
        [OWN]: { native: BigInt(10) ** BigInt(18), token: BigInt(1_000_000) },
        [BACKUP]: { native: BigInt(10) ** BigInt(19) },
      },
      {
        to: ARC_USDC,
        // transfer(recipient, 1 USDC): the estimate must send no native value.
        data: "0xa9059cbb",
        valueWei: BigInt(0),
        token: {
          address: ARC_USDC,
          amount: BigInt(1_000_000),
          symbol: "USDC",
          decimals: 6,
        },
        gasPaidByWallet: true,
      },
      { chainId: ARC }
    );
    expect((wallet as SigningWallet).source).toBe(WALLET_SOURCE.FALLBACK);
  });

  it("records a token shortfall in the units the step took, with a plain symbol", async () => {
    await decide(
      {
        [OWN]: { native: BigInt(1_000_000), token: BigInt(2) },
        [BACKUP]: { native: BigInt(1_000_000), token: BigInt(50) },
      },
      {
        ...tokenNeed(BigInt(20)),
        token: {
          ...(tokenNeed(BigInt(20)).token as NonNullable<SpendNeed["token"]>),
          symbol: "US*DC <b>\n",
        },
      }
    );
    expect(mocks.recordShortfall).toHaveBeenCalledWith(
      expect.objectContaining({
        symbol: "USDCb",
        decimals: 6,
        shortfall: expect.objectContaining({
          assetKey: TOKEN,
          neededWei: BigInt(10),
          balanceWei: BigInt(1),
        }),
      })
    );
  });

  it("closes a token shortfall only up to the amount the step was seen to hold", async () => {
    await decide(
      { [OWN]: { native: BigInt(1_000_000), token: BigInt(50) } },
      tokenNeed(BigInt(20))
    );
    expect(mocks.closeShortfalls).toHaveBeenCalledWith(
      "org-1",
      "w-own",
      1,
      expect.arrayContaining([{ assetKey: TOKEN, amount: BigInt(10) }])
    );
  });

  it("does not count gas on Tempo, where fees come from the token", async () => {
    // Counting gas would make the own wallet short and move to the funded fallback.
    const wallet = await decide(
      {
        [OWN]: { native: BigInt(100) },
        [BACKUP]: { native: BigInt(1_000_000) },
      },
      nativeNeed(BigInt(100)),
      { chainId: TEMPO }
    );
    expect(wallet).toBe(own);
    expect(mocks.recordShortfall).not.toHaveBeenCalled();
  });
});
