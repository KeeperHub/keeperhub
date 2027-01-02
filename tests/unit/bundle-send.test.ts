/**
 * The bundle send inside a nonce session: targets after the lock, refusals
 * before signing, one signed transaction per target at one nonce, the row
 * recorded before any builder hears of it, and the nonce confirmed, released
 * or left pending by what the chain shows.
 */
import { ethers } from "ethers";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const logs = vi.hoisted(() => ({
  logInfo: vi.fn(),
  logSystemError: vi.fn(),
  logWarn: vi.fn(),
}));
vi.mock("@/lib/logging", () => ({
  ErrorCategory: {
    DATABASE: "database",
    WORKFLOW_ENGINE: "workflow_engine",
    EXTERNAL_SERVICE: "external_service",
  },
  logInfo: logs.logInfo,
  logWarn: logs.logWarn,
  logUserError: vi.fn(),
  logSystemError: logs.logSystemError,
  logSystemWarn: vi.fn(),
}));
vi.mock("@/keeperhub-executor/lib/broadcast-marker", () => ({
  markBroadcast: () => {
    h.events.push("marked");
  },
}));
vi.mock("@/lib/execute/native-balance", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/execute/native-balance")>()),
  getNativeSymbol: async () => "ETH",
}));

const h = vi.hoisted(() => ({
  events: [] as string[],
  // Per target block: a gas estimate, or an error to throw.
  simulations: new Map<number, bigint | Error>(),
  // The options of every target simulation, in call order.
  simOptions: [] as unknown[],
  sendBundle: vi.fn(),
  recordBundle: vi.fn(),
  confirmNonce: vi.fn(),
  markNonceDropped: vi.fn(),
  getGasConfig: vi.fn(),
  priorityFeeLimit: vi.fn(),
  claimRun: vi.fn(),
  recordSignedWithNonce: vi.fn(),
  // Set: the real client posts through safeFetch below.
  realClient: false,
  safeFetch: vi.fn(),
}));

vi.mock("@/lib/web3/next-block-simulation", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/web3/next-block-simulation")>();
  return {
    ...actual,
    simulateSendAtNextBlock: async (
      _manager: unknown,
      request: { options: { targetBlock?: number } }
    ) => {
      const block = request.options.targetBlock ?? 0;
      h.events.push(`simulate:${block}`);
      h.simOptions.push(request.options);
      const answer = h.simulations.get(block);
      if (answer instanceof Error) {
        throw answer;
      }
      return { gasEstimate: answer ?? BigInt(50_000), simulation: {} };
    },
  };
});
vi.mock("@/lib/web3/gas-strategy", () => ({
  getGasStrategy: () => ({
    getGasConfig: h.getGasConfig,
    priorityFeeLimit: h.priorityFeeLimit,
  }),
}));
vi.mock("@/lib/web3/bundles/run-record", () => ({
  claimRun: h.claimRun,
  recordSignedWithNonce: h.recordSignedWithNonce,
}));
vi.mock("@/lib/web3/bundles/run-settle", () => ({ settleLive: vi.fn() }));
vi.mock("@/lib/web3/nonce-manager", () => ({
  getNonceManager: () => ({
    getNextNonce: (session: { currentNonce: number }) => {
      h.events.push("nonce");
      const nonce = session.currentNonce;
      session.currentNonce += 1;
      return nonce;
    },
    // Returns this step's hashes at the nonce: this send's unless a test adds earlier ones.
    recordBundle: async (...args: unknown[]) => {
      h.events.push("record");
      const earlier = await h.recordBundle(...args);
      return [
        ...(args[2] as { hashes: string[] }).hashes,
        ...((earlier as string[] | undefined) ?? []),
      ];
    },
    confirmNonce: async (...args: unknown[]) => {
      h.events.push("confirm");
      await h.confirmNonce(...args);
    },
    markNonceDropped: async (...args: unknown[]) => {
      h.events.push("dropped");
      await h.markNonceDropped(...args);
    },
  }),
}));
vi.mock("@/lib/safe-fetch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/safe-fetch")>()),
  safeFetch: (...args: unknown[]) => h.safeFetch(...args),
}));
vi.mock("@/lib/web3/bundles/client", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/web3/bundles/client")>();
  return {
    sendBundle: async (
      options: Parameters<typeof actual.sendBundle>[0]
    ): Promise<BuilderAnswer[]> => {
      h.events.push(`send:${options.targetBlock}`);
      chain.sent = true;
      return h.realClient
        ? await actual.sendBundle(options)
        : await h.sendBundle(options);
    },
  };
});

import { ExecutionErrorType } from "@/lib/errors/execution-error-type";
import { ORG_HALTED_REASON } from "@/lib/execute/org-circuit-breaker";
import { bundlePaidRevertsTotal } from "@/lib/metrics/collectors/prometheus";
import { RpcProviderManager } from "@/lib/rpc/providers";
import {
  BUNDLE_PRE_RECORD_MS,
  BUNDLE_RUN_MARGIN_MS,
  LONGEST_BUNDLE_HOLD_MS,
  MAX_BUNDLE_WINDOW_MS,
} from "@/lib/web3/bundles/bundle-history";
import type { BuilderAnswer } from "@/lib/web3/bundles/client";
import { bundleRunRecorder } from "@/lib/web3/bundles/run-recorder";
import {
  BundleRecordError,
  BundleSigningError,
  builderAnswerLabel,
  runTimeRefusal,
  STEP_HOLD,
  sendBundleInSession,
  WINDOW_HOLD,
  walletBusyRefusal,
} from "@/lib/web3/bundles/send-bundle";
import {
  NextBlockSimulationUnsupportedError,
  TriggerBlockNotReachedError,
} from "@/lib/web3/next-block-simulation";

type BundleSendInput = Parameters<typeof sendBundleInSession>[0];

/** An eth_call error as ethers v6 builds it from a node's JSON-RPC error answer: CALL_EXCEPTION, whatever it says. */
function nodeCallError(answer: {
  code: number;
  message: string;
  data?: string;
}): Error {
  const provider = new ethers.JsonRpcProvider("http://127.0.0.1:1", 1, {
    staticNetwork: true,
  });
  try {
    return provider.getRpcError(
      {
        method: "eth_call",
        params: [{ to: `0x${"cc".repeat(20)}`, data: "0x" }],
        id: 1,
        jsonrpc: "2.0",
      },
      { id: 1, error: answer }
    );
  } finally {
    provider.destroy();
  }
}

const gwei = (value: string): bigint => ethers.parseUnits(value, "gwei");
const wallet = new ethers.Wallet(`0x${"11".repeat(32)}`);
const LATEST = 1000;
const NONCE = 42;

type Chain = {
  block: number;
  // Blocks move only once a bundle went out, one per block read.
  sent: boolean;
  stalled: boolean;
  minedCount: number;
  // The block the nonce was used at: a count asked for an earlier block is the count before it was used.
  usedAt?: number;
  balance: bigint;
  receipts: Map<string, { status: number; blockNumber: number }>;
  callReverts: boolean;
  // The call runs out of gas under this limit and passes without one.
  callNeedsGas?: bigint;
  // The re-check eth_call fails without a revert (an RPC error).
  callFails: boolean;
  // Or fails with this error.
  callError?: unknown;
  readsFail: boolean;
  // Reads that never answer (RPC failover stuck), after the bundle went out.
  readsHang: boolean;
  callHangs: boolean;
  // A second endpoint for the used-elsewhere re-read; null when there is none.
  fallback: {
    getTransactionReceipt: (hash: string) => Promise<unknown>;
    getBlockNumber: () => Promise<number>;
    getBlock: (block: number, prefetch: boolean) => Promise<unknown>;
  } | null;
  // Mines the first signed tx whose target equals the block once it is reached.
  mineAt?: number;
  // The tx mined at mineAt reverted (status 0).
  mineReverted?: boolean;
  // Mines a transaction that is not ours at this block.
  otherAt?: number;
  // The count moves at otherAt, but no block read shows the transaction (a lagging node).
  otherUnseen?: boolean;
  // This hash's receipt shows from `head` on, after `misses` empty reads there (a lagging index).
  lateReceipt?: { hash: () => string; head: number; misses: number };
  // Transactions from the wallet per block, as a block read with them returns.
  txs: Map<number, MinedTx[]>;
  // The latest block's base fee; 10 gwei when unset.
  baseFee?: bigint;
  // Numbers the next latest-block reads return before `block` (a lagging RPC).
  latestReads?: number[];
  // Latest-block reads made.
  latestCount: number;
  // The block the signed transactions start at, when not latest + 1 (sent ahead).
  firstTarget?: number;
  // Slots missed between the head and its parent (or a head a reorg may replace).
  missedBeforeHead?: number;
};

const PARENT_HASH = "0xparent";
const BUILDER_COINBASE = "0x00000000000000000000000000000000000b1d00";
// Block LATEST's time; every block one 12 s slot after its parent.
const LATEST_TIME = 1_800_000_000;
const blockTime = (number: number): number =>
  LATEST_TIME + 12 * (number - LATEST);

type MinedTx = { from: string; nonce: number; hash: string };

const OTHER_HASH = `0x${"ee".repeat(32)}`;

/** A block read with its transactions, from the mocked chain. */
const blockWithTxs = async (block: number) => ({
  number: block,
  prefetchedTransactions: chain.txs.get(block) ?? [],
});

let chain: Chain;
let signed: string[];

function stubProvider() {
  return {
    getBlock: async (tag?: unknown, prefetch?: boolean) => {
      if (prefetch) {
        return await blockWithTxs(tag as number);
      }
      // A parent read by hash (Not before): one slot before its child.
      if (typeof tag === "string" && tag.startsWith(PARENT_HASH)) {
        const number = Number(tag.slice(PARENT_HASH.length));
        // A missed slot right before the head puts the parent a slot earlier still.
        return {
          number,
          timestamp: blockTime(number) - 12 * (chain.missedBeforeHead ?? 0),
        };
      }
      chain.latestCount += 1;
      const number = chain.latestReads?.shift() ?? chain.block;
      return {
        number,
        timestamp: blockTime(number),
        parentHash: `${PARENT_HASH}${number - 1}`,
        baseFeePerGas: chain.baseFee ?? gwei("10"),
        gasUsed: BigInt(15_000_000),
        gasLimit: BigInt(30_000_000),
        miner: BUILDER_COINBASE,
        extraData: "0x6275696c646572",
      };
    },
    getBlockNumber: async () => {
      if (chain.readsFail) {
        throw new Error("rpc down");
      }
      if (chain.readsHang && chain.sent) {
        return await new Promise<number>(() => undefined);
      }
      if (chain.sent && !chain.stalled) {
        chain.block += 1;
      }
      if (chain.mineAt !== undefined && chain.block === chain.mineAt) {
        const raw = signed[chain.mineAt - (chain.firstTarget ?? LATEST + 1)];
        chain.receipts.set(ethers.keccak256(raw), {
          status: chain.mineReverted ? 0 : 1,
          blockNumber: chain.block,
        });
        chain.minedCount = NONCE + 1;
        chain.usedAt ??= chain.block;
      }
      if (chain.otherAt !== undefined && chain.block === chain.otherAt) {
        chain.minedCount = NONCE + 1;
        chain.usedAt ??= chain.block;
        if (!chain.otherUnseen) {
          chain.txs.set(chain.block, [
            { from: wallet.address, nonce: NONCE, hash: OTHER_HASH },
          ]);
        }
      }
      return chain.block;
    },
    getTransactionCount: async (_address: string, tag?: unknown) => {
      // A node has no state for a block past its head.
      if (typeof tag === "number" && tag > chain.block) {
        throw new Error("header not found");
      }
      return typeof tag === "number" &&
        chain.usedAt !== undefined &&
        tag < chain.usedAt
        ? NONCE
        : chain.minedCount;
    },
    getBalance: async () => chain.balance,
    getTransactionReceipt: async (hash: string) => {
      const late = chain.lateReceipt;
      if (late && late.hash() === hash && chain.block >= late.head) {
        if (late.misses > 0) {
          late.misses -= 1;
          return null;
        }
        chain.receipts.set(hash, {
          status: 1,
          blockNumber: chain.otherAt ?? 0,
        });
      }
      const receipt = chain.receipts.get(hash);
      return receipt
        ? { ...receipt, gasUsed: BigInt(40_000), gasPrice: gwei("11") }
        : null;
    },
    call: async (tx: { gasLimit?: bigint }) => {
      if (chain.callHangs) {
        return await new Promise<string>(() => undefined);
      }
      const outOfGas =
        chain.callNeedsGas !== undefined &&
        tx.gasLimit !== undefined &&
        tx.gasLimit < chain.callNeedsGas;
      if (chain.callError) {
        throw chain.callError;
      }
      if (chain.callReverts || outOfGas) {
        throw Object.assign(new Error("execution reverted"), {
          code: "CALL_EXCEPTION",
        });
      }
      if (chain.callFails) {
        throw new Error("request timeout");
      }
      return "0x";
    },
  };
}

function manager() {
  const provider = stubProvider();
  return {
    executeWithFailover: <T>(operation: (p: typeof provider) => Promise<T>) =>
      operation(provider),
    getFallbackProvider: () => chain.fallback,
  };
}

// The real failover manager over two stub endpoints, one try each.
function failoverManager(
  primary: unknown,
  fallback: unknown
): BundleSendInput["rpcManager"] {
  const real = new RpcProviderManager({
    config: {
      primaryRpcUrl: "https://primary.example",
      fallbackRpcUrl: "https://fallback.example",
      chainId: 1,
      maxRetries: 1,
    },
  });
  Object.assign(real, { primaryProvider: primary, fallbackProvider: fallback });
  return real;
}

// An endpoint whose latest block stays at `block`.
const behindAt = (block: number) => ({
  getBlock: async () => ({
    number: block,
    baseFeePerGas: gwei("10"),
    gasUsed: BigInt(15_000_000),
    gasLimit: BigInt(30_000_000),
  }),
});

const signer = {
  provider: {},
  populateTransaction: async (tx: ethers.TransactionRequest) => tx,
  signTransaction: async (tx: ethers.TransactionRequest) => {
    h.events.push("sign");
    const raw = await wallet.signTransaction(tx);
    signed.push(raw);
    return raw;
  },
};

function input(overrides: Partial<BundleSendInput> = {}): BundleSendInput {
  return {
    session: {
      walletAddress: wallet.address,
      chainId: 1,
      executionId: "exec-1",
      currentNonce: NONCE,
      startedAt: new Date(),
    },
    signer: signer as unknown as ethers.Signer,
    rpcManager: manager() as unknown as BundleSendInput["rpcManager"],
    chainId: 1,
    call: { from: wallet.address, to: `0x${"cc".repeat(20)}`, data: "0x1234" },
    gas: {},
    blocks: 3,
    tipIncreasePercent: 20,
    isHalted: () => Promise.resolve(false),
    builders: [{ name: "alpha", url: "https://alpha.example" }],
    unknownBuilders: [],
    searcher: wallet,
    workflowId: "wf-1",
    node: { id: "write-1", name: "Write", iterationIndex: 2 },
    progress: { sent: false },
    timing: { pollMs: 1, windowMs: 60_000 },
    ...overrides,
  };
}

const accept = (options: { targetBlock: number }): BuilderAnswer[] => [
  {
    builder: "alpha",
    delivery: "accepted",
    bundleHash: `0x${String(options.targetBlock).padStart(64, "0")}`,
  },
];

beforeEach(() => {
  vi.clearAllMocks();
  h.events = [];
  h.realClient = false;
  h.simulations = new Map();
  h.simOptions = [];
  h.sendBundle.mockImplementation(accept);
  h.getGasConfig.mockResolvedValue({
    gasLimit: BigInt(60_000),
    maxFeePerGas: gwei("30"),
    maxPriorityFeePerGas: gwei("1"),
  });
  h.priorityFeeLimit.mockResolvedValue(gwei("500"));
  chain = {
    block: LATEST,
    sent: false,
    stalled: false,
    minedCount: NONCE,
    balance: ethers.parseEther("10"),
    receipts: new Map(),
    callReverts: false,
    callNeedsGas: undefined,
    callFails: false,
    readsFail: false,
    readsHang: false,
    callHangs: false,
    fallback: null,
    txs: new Map(),
    latestCount: 0,
  };
  signed = [];
});

const nothingSigned = (progress: { sent: boolean }): void => {
  expect(h.events).not.toContain("sign");
  expect(h.events).not.toContain("record");
  expect(h.events.some((e) => e.startsWith("send:"))).toBe(false);
  expect(progress.sent).toBe(false);
};

describe("sendBundleInSession", () => {
  it("lands at target 1: confirms the nonce with the mined hash", async () => {
    chain.mineAt = LATEST + 1;
    const progress = { sent: false };
    const outcome = await sendBundleInSession(input({ progress }));
    expect(outcome.kind).toBe("included");
    if (outcome.kind !== "included") {
      return;
    }
    expect(outcome.mined.hash).toBe(ethers.keccak256(signed[0]));
    expect(progress.sent).toBe(true);
    expect(h.confirmNonce).toHaveBeenCalledWith(
      expect.anything(),
      NONCE,
      outcome.mined.hash
    );
    expect(h.markNonceDropped).not.toHaveBeenCalled();
    expect(outcome.report).toEqual({
      targetBlocks: [1001, 1002, 1003],
      targetTipsGwei: ["1", "1.2", "1.44"],
      builders: [{ name: "alpha", accepted: true }],
    });
  });

  it("a bundle transaction mined although it reverts, with no public copy, is paid: fee kept, builder logged and counted", async () => {
    chain.mineAt = LATEST + 1;
    chain.mineReverted = true;
    const before =
      (await bundlePaidRevertsTotal.get()).values.find(
        (value) => value.labels.chain_id === "1"
      )?.value ?? 0;
    const outcome = await sendBundleInSession(input());
    expect(outcome.kind).toBe("included");
    if (outcome.kind !== "included") {
      return;
    }
    expect(outcome.mined.succeeded).toBe(false);
    expect(outcome.mined.gasUnits).toBe(BigInt(40_000));
    expect(outcome.mined.feeWei).toBe(BigInt(40_000) * gwei("11"));
    expect(outcome.paidRevert).toEqual({ publicCopy: false, lostRace: false });
    expect(logs.logWarn).toHaveBeenCalledWith(
      "[Bundle] A bundle transaction was mined although it reverts",
      expect.objectContaining({
        chain_id: "1",
        tx_hash: ethers.keccak256(signed[0]),
        block_number: String(LATEST + 1),
        miner: BUILDER_COINBASE,
        extra_data: "0x6275696c646572",
        source: "platform",
      })
    );
    const after = (await bundlePaidRevertsTotal.get()).values.find(
      (value) => value.labels.chain_id === "1"
    )?.value;
    expect(after).toBe(before + 1);
  });

  it("a landed bundle that succeeded is no paid revert", async () => {
    chain.mineAt = LATEST + 1;
    const outcome = await sendBundleInSession(input());
    expect(outcome.kind).toBe("included");
    expect(outcome.kind === "included" && outcome.paidRevert).toBeUndefined();
    expect(logs.logWarn).not.toHaveBeenCalledWith(
      "[Bundle] A bundle transaction was mined although it reverts",
      expect.anything()
    );
  });

  it("signs one transaction per target at one nonce, rising 1x, 1.2x, 1.44x", async () => {
    await sendBundleInSession(input());
    const txs = signed.map((raw) => ethers.Transaction.from(raw));
    expect(txs.map((tx) => tx.nonce)).toEqual([NONCE, NONCE, NONCE]);
    expect(txs.map((tx) => tx.maxPriorityFeePerGas)).toEqual([
      gwei("1"),
      gwei("1.2"),
      gwei("1.44"),
    ]);
    // No Max Fee set: the estimate's 29 gwei of base-fee room plus the 1.44 top tip.
    expect(new Set(txs.map((tx) => tx.maxFeePerGas))).toEqual(
      new Set([gwei("30.44")])
    );
    expect(new Set(txs.map((tx) => tx.gasLimit))).toEqual(
      new Set([BigInt(60_000)])
    );
  });

  it("gives the run's recorder its offer before the record, its hashes in it, then each builder's answer", async () => {
    const recorder = {
      notSent: vi.fn(),
      claim: vi.fn(() => {
        h.events.push("claim");
        return undefined;
      }),
      outcome: vi.fn(),
      signed: vi.fn(async () => undefined),
      answered: vi.fn(),
      replayed: vi.fn(),
      finish: vi.fn(),
    };
    h.recordBundle.mockImplementationOnce(
      async (
        _session: unknown,
        _nonce: unknown,
        bundle: { inTransaction: (tx: unknown) => unknown }
      ) => {
        await bundle.inTransaction("tx");
        return [];
      }
    );
    await sendBundleInSession(input({ recorder }));
    expect(recorder.claim).toHaveBeenCalledWith({
      chainId: 1,
      walletAddress: wallet.address,
      nonce: NONCE,
      lastTargetBlock: 1003,
      tipWei: gwei("1"),
      maxFeeWei: gwei("30.44"),
      // A parent at its gas target keeps 10 gwei; then at most 1/8 more, twice.
      projectedBaseFeeWei: BigInt(12_656_250_000),
      gasEstimate: BigInt(50_000),
      gasLimit: BigInt(60_000),
    });
    expect(h.events.indexOf("claim")).toBeLessThan(h.events.indexOf("record"));
    expect(recorder.signed).toHaveBeenCalledWith(
      "tx",
      ["1", "1.2", "1.44"].map((tip, index) => ({
        number: LATEST + 1 + index,
        tipWei: gwei(tip).toString(),
        hash: ethers.keccak256(signed[index]),
      }))
    );
    // Each block with its own builders' answers.
    expect(recorder.answered.mock.calls).toEqual(
      [1001, 1002, 1003].map((block) => [block, accept({ targetBlock: block })])
    );
    expect(recorder.notSent).not.toHaveBeenCalled();
  });

  // Manual fee: whatever its row does, the send is the one without a recorder.
  describe.each([
    ["at the start of the budget", 0],
    ["near the end of the budget", BUNDLE_PRE_RECORD_MS - 1000],
  ])("a fixed fee's row never changes the send, %s", (_when, usedMs) => {
    const sendWith = async (recorder: BundleSendInput["recorder"]) => {
      signed.length = 0;
      h.events = [];
      chain.block = LATEST;
      chain.sent = false;
      chain.receipts.clear();
      h.recordBundle.mockImplementationOnce(
        async (
          _session: unknown,
          _nonce: unknown,
          bundle: { inTransaction?: (tx: unknown) => unknown }
        ) => {
          await bundle.inTransaction?.("tx");
          return [];
        }
      );
      const send = input({ recorder });
      send.session.startedAt = new Date(Date.now() - usedMs);
      const started = Date.now();
      const outcome = await sendBundleInSession(send);
      return {
        seen: { outcome, signed: [...signed], events: h.events },
        ms: Date.now() - started,
      };
    };
    it.each<[string, () => Promise<unknown>, number]>([
      ["hangs", () => new Promise(() => undefined), 0],
      ["takes 3 s", () => new Promise((end) => setTimeout(end, 3000)), 0],
      ["fails", () => Promise.reject(new Error("db down")), 1],
      ["is quick", () => Promise.resolve("claimed"), 1],
    ])("its claim %s", async (_how, claim, hashWrites) => {
      vi.stubEnv("BUNDLE_AUTO_FEE_ROLLOUT", "all");
      const plain = await sendWith(undefined);
      h.claimRun.mockReset().mockImplementation(claim);
      const recorded = await sendWith(
        bundleRunRecorder(
          { sendMode: "bundle" },
          {
            organizationId: "org-1",
            workflowId: "wf-1",
            executionId: "exec-1",
            nodeId: "write-1",
          }
        )
      );
      expect(h.claimRun).toHaveBeenCalledTimes(1);
      expect(plain.seen.signed).toHaveLength(3);
      expect(recorded.seen).toEqual(plain.seen);
      expect(recorded.ms).toBeLessThan(plain.ms + 500);
      // While the claim is out its row is not written to inside the nonce record.
      expect(h.recordSignedWithNonce).toHaveBeenCalledTimes(hashWrites);
      vi.unstubAllEnvs();
    });
  });

  // Every fee and block setting: what the recorder gets is what was signed.
  const LOWEST = BigInt(1);
  const HIGHEST = gwei("10000");
  const feeChoices = [undefined, LOWEST, gwei("2.5"), HIGHEST];
  const SETTINGS = feeChoices.flatMap((priority) =>
    feeChoices.flatMap((max) =>
      [0, 20, 100].flatMap((increase) =>
        [1, 3, 5].flatMap((blocks) =>
          [undefined, 24].map((ahead) => ({
            priority,
            max,
            increase,
            blocks,
            ahead,
          }))
        )
      )
    )
  );
  it.each(SETTINGS)(
    "records what it signs: Priority Fee $priority, Max Fee $max, tip increase $increase%, $blocks blocks, Not before $ahead",
    async ({ priority, max, increase, blocks, ahead }) => {
      h.getGasConfig.mockResolvedValue({
        gasLimit: BigInt(60_000),
        maxPriorityFeePerGas: priority ?? gwei("1"),
        maxFeePerGas: max ?? gwei("29") + (priority ?? gwei("1")),
      });
      chain.balance = ethers.parseEther("100");
      const claim = vi.fn(async (_offer: unknown) => undefined);
      const signedRows = vi.fn(
        async (_tx: unknown, _rows: unknown) => undefined
      );
      const notSent = vi.fn();
      h.recordBundle.mockImplementationOnce(
        async (
          _session: unknown,
          _nonce: unknown,
          bundle: { inTransaction: (tx: unknown) => unknown }
        ) => {
          await bundle.inTransaction("tx");
          return [];
        }
      );
      h.sendBundle.mockImplementation(() => [
        { builder: "alpha", delivery: "refused" },
      ]);
      const progress = { sent: false };
      await sendBundleInSession(
        input({
          progress,
          blocks,
          tipIncreasePercent: increase,
          gas: { priorityFeeOverride: priority, maxFeeOverride: max },
          ...(ahead !== undefined && {
            sendAhead: { notBefore: LATEST_TIME + ahead, blocks: 2 },
          }),
          recorder: {
            claim,
            signed: signedRows,
            notSent,
            answered: vi.fn(),
          } as unknown as BundleSendInput["recorder"],
        })
      );
      h.recordBundle.mockReset();
      if (!progress.sent) {
        // Max Fee under the base fee, also when a later run may fit because the blocks are ahead.
        expect(max !== undefined && max < gwei("10")).toBe(true);
        expect(claim).not.toHaveBeenCalled();
        expect(notSent.mock.calls.flat()).toEqual(["gas-too-high"]);
        return;
      }
      const txs = signed.map((raw) => ethers.Transaction.from(raw));
      const stored = signedRows.mock.calls[0][1] as {
        number: number;
        tipWei: string;
        hash: string;
      }[];
      const first = ahead === undefined ? LATEST + 1 : LATEST + 2;
      expect(stored.map((row) => row.number)).toEqual(
        Array.from({ length: stored.length }, (_, index) => first + index)
      );
      for (const row of stored) {
        const tx = txs.find((each) => each.hash === row.hash);
        expect(tx?.maxPriorityFeePerGas?.toString()).toBe(row.tipWei);
      }
      const offer = claim.mock.calls[0][0] as Record<string, unknown>;
      expect(offer).toMatchObject({
        nonce: NONCE,
        gasLimit: txs[0].gasLimit,
        maxFeeWei: txs[0].maxFeePerGas,
        tipWei: BigInt(stored[0].tipWei),
        lastTargetBlock: stored.at(-1)?.number,
      });
      expect(
        txs.every((tx) => (tx.maxFeePerGas ?? BigInt(0)) <= (max ?? HIGHEST))
      ).toBe(true);
      expect(notSent).not.toHaveBeenCalled();
    }
  );

  it.each<[string, string | undefined, () => Partial<BundleSendInput>]>([
    [
      "a low wallet",
      "wallet-too-low",
      () => {
        chain.balance = BigInt(1);
        return {};
      },
    ],
    [
      "gas above the cap",
      "gas-too-high",
      () => ({ gas: { maxFeeOverride: gwei("5") } }),
    ],
    [
      "the organization's value cap",
      "value-cap",
      () => ({
        valueLease: {
          at: async () => ({ allowed: false, reason: "cap" }),
        } as unknown as BundleSendInput["valueLease"],
      }),
    ],
    // The recorder reads "refused" and its cause from the result.
    [
      "the organization halted while the step ran",
      undefined,
      () => ({
        valueLease: {
          at: async () => ({ allowed: false, reason: ORG_HALTED_REASON }),
        } as unknown as BundleSendInput["valueLease"],
      }),
    ],
  ])("tells the recorder nothing was sent: %s", async (_why, reason, setUp) => {
    const notSent = vi.fn();
    const recorder = { notSent } as unknown as BundleSendInput["recorder"];
    const progress = { sent: false };
    await sendBundleInSession(input({ ...setUp(), recorder, progress }));
    expect(notSent.mock.calls).toEqual(reason ? [[reason]] : []);
    nothingSigned(progress);
  });

  it("records the row with every hash before the first builder request, and marks the broadcast first", async () => {
    await sendBundleInSession(input());
    const record = h.events.indexOf("record");
    const marked = h.events.indexOf("marked");
    const firstSend = h.events.findIndex((e) => e.startsWith("send:"));
    expect(record).toBeGreaterThan(-1);
    expect(record).toBeLessThan(marked);
    expect(marked).toBeLessThan(firstSend);
    expect(h.events.indexOf("nonce")).toBeGreaterThan(
      h.events.lastIndexOf("simulate:1003")
    );
    expect(h.recordBundle).toHaveBeenCalledWith(expect.anything(), NONCE, {
      hashes: signed.map((raw) => ethers.keccak256(raw)),
      lastTargetBlock: 1003,
      workflowId: "wf-1",
      gasPrice: gwei("30.44").toString(),
      node: { id: "write-1", name: "Write", iterationIndex: 2 },
    });
  });

  it("with Max Fee set above the estimate, raises the cap up to it so the tips are paid", async () => {
    await sendBundleInSession(
      input({ gas: { maxFeeOverride: gwei("60") }, tipIncreasePercent: 100 })
    );
    const txs = signed.map((raw) => ethers.Transaction.from(raw));
    expect(txs.map((tx) => tx.maxPriorityFeePerGas)).toEqual([
      gwei("1"),
      gwei("2"),
      gwei("4"),
    ]);
    // 29 gwei of base-fee room plus the 4 gwei top tip, under the 60 gwei Max Fee.
    expect(new Set(txs.map((tx) => tx.maxFeePerGas))).toEqual(
      new Set([gwei("33")])
    );
  });

  it("with Max Fee empty, holds the raised cap to the highest Max Fee a user may set", async () => {
    h.getGasConfig.mockResolvedValue({
      gasLimit: BigInt(60_000),
      maxFeePerGas: gwei("9000"),
      maxPriorityFeePerGas: gwei("1000"),
    });
    h.priorityFeeLimit.mockResolvedValue(gwei("20000"));
    await sendBundleInSession(input({ tipIncreasePercent: 100 }));
    const txs = signed.map((raw) => ethers.Transaction.from(raw));
    expect(txs.map((tx) => tx.maxPriorityFeePerGas)).toEqual([
      gwei("1000"),
      gwei("2000"),
      gwei("4000"),
    ]);
    expect(new Set(txs.map((tx) => tx.maxFeePerGas))).toEqual(
      new Set([gwei("10000")])
    );
  });

  it("stops the later tips at the chain's tip limit", async () => {
    h.priorityFeeLimit.mockResolvedValue(gwei("1.5"));
    await sendBundleInSession(input({ tipIncreasePercent: 100 }));
    const txs = signed.map((raw) => ethers.Transaction.from(raw));
    // Blocks 2 and 3 share the 1.5 gwei tip, so one transaction covers both.
    expect(txs.map((tx) => tx.maxPriorityFeePerGas)).toEqual([
      gwei("1"),
      gwei("1.5"),
    ]);
    expect(new Set(txs.map((tx) => tx.maxFeePerGas))).toEqual(
      new Set([gwei("30.5")])
    );
  });

  it("with an estimate below the base fee ahead, raises the cap to the last target's base fee", async () => {
    // The base fee rose past the estimate: 8 gwei of room, but block 3 may reach 12.66.
    h.getGasConfig.mockResolvedValue({
      gasLimit: BigInt(60_000),
      maxFeePerGas: gwei("9"),
      maxPriorityFeePerGas: gwei("1"),
    });
    const outcome = await sendBundleInSession(
      input({ gas: { maxFeeOverride: gwei("60") }, tipIncreasePercent: 0 })
    );
    expect(outcome.kind).not.toBe("refused");
    const txs = signed.map((raw) => ethers.Transaction.from(raw));
    expect(new Set(txs.map((tx) => tx.maxFeePerGas))).toEqual(
      new Set([gwei("12.65625") + gwei("1")])
    );
  });

  it("with Max Fee set below the raised cap, signs at that Max Fee", async () => {
    h.getGasConfig.mockResolvedValue({
      gasLimit: BigInt(60_000),
      maxFeePerGas: gwei("13"),
      maxPriorityFeePerGas: gwei("1"),
    });
    await sendBundleInSession(
      input({ gas: { maxFeeOverride: gwei("13") }, tipIncreasePercent: 100 })
    );
    const txs = signed.map((raw) => ethers.Transaction.from(raw));
    expect(txs.map((tx) => tx.maxPriorityFeePerGas)).toEqual([
      gwei("1"),
      gwei("2"),
      gwei("4"),
    ]);
    expect(new Set(txs.map((tx) => tx.maxFeePerGas))).toEqual(
      new Set([gwei("13")])
    );
  });

  it("signs once when every tip is the same", async () => {
    await sendBundleInSession(input({ tipIncreasePercent: 0 }));
    expect(signed).toHaveLength(1);
    expect(h.recordBundle.mock.calls[0][2].hashes).toHaveLength(1);
  });

  it("uses the largest estimate over the targets that passed", async () => {
    h.simulations.set(1001, BigInt(30_000));
    h.simulations.set(1002, BigInt(90_000));
    await sendBundleInSession(input());
    expect(h.getGasConfig.mock.calls[0][1]).toBe(BigInt(90_000));
  });

  it("not picked: decided past the margin, releases the nonce", async () => {
    const outcome = await sendBundleInSession(input());
    expect(outcome).toMatchObject({
      kind: "not-included",
      reason: "not-picked",
    });
    // Decided only once a block past lastTarget + 2 showed the nonce unused.
    expect(chain.block).toBeGreaterThan(1005);
    // Marked decided, so a replay returns the same miss.
    expect(h.markNonceDropped).toHaveBeenCalledWith(
      expect.anything(),
      NONCE,
      "not-picked"
    );
    expect(h.confirmNonce).not.toHaveBeenCalled();
  });

  it("no longer needed: the call now reverts on the latest state", async () => {
    chain.callReverts = true;
    const outcome = await sendBundleInSession(input());
    expect(outcome).toMatchObject({
      kind: "not-included",
      reason: "no-longer-needed",
    });
  });

  it("no longer needed: the call now runs out of gas at the signed gas limit", async () => {
    chain.callNeedsGas = BigInt(10_000_000);
    const outcome = await sendBundleInSession(input());
    expect(outcome).toMatchObject({
      kind: "not-included",
      reason: "no-longer-needed",
    });
  });

  it.each([
    ["header not found", { code: -32_000, message: "header not found" }],
    [
      "header not found and empty data",
      { code: -32_000, message: "header not found", data: "0x" },
    ],
    ["a rate limit", { code: -32_005, message: "rate limit exceeded" }],
  ])(
    "a re-check the node answers with %s (CALL_EXCEPTION in ethers) is not-picked, not a revert",
    async (_name, answer) => {
      chain.callError = nodeCallError(answer);
      const outcome = await sendBundleInSession(input());
      expect(outcome).toMatchObject({
        kind: "not-included",
        reason: "not-picked",
      });
    }
  );

  it.each([
    ["revert data", { code: 3, message: "execution reverted", data: "0x" }],
    [
      "revert data and no revert words",
      { code: -32_000, message: "call failed", data: "0xdeadbeef" },
    ],
    [
      "Nethermind's VM execution error",
      { code: -32_015, message: "VM execution error.", data: "Reverted 0x" },
    ],
    ["code 3 and no words", { code: 3, message: "" }],
    ["out-of-gas words", { code: -32_000, message: "out of gas" }],
  ])(
    "a re-check the node answers with %s is no longer needed",
    async (_name, answer) => {
      chain.callError = nodeCallError(answer);
      const outcome = await sendBundleInSession(input());
      expect(outcome).toMatchObject({
        kind: "not-included",
        reason: "no-longer-needed",
      });
    }
  );

  it("a decided miss whose re-check fails is not-picked, never not-checked: the nonce is released", async () => {
    chain.callFails = true;
    const outcome = await sendBundleInSession(input());
    expect(outcome).toMatchObject({
      kind: "not-included",
      reason: "not-picked",
    });
    expect(h.markNonceDropped).toHaveBeenCalledWith(
      expect.anything(),
      NONCE,
      "not-picked"
    );
  });

  it("watches when builders gave no answers at all (no refusal to stop on)", async () => {
    h.sendBundle.mockResolvedValue([]);
    const outcome = await sendBundleInSession(input());
    expect(outcome).toMatchObject({
      kind: "not-included",
      reason: "not-picked",
    });
  });

  it("no builder accepted: releases the nonce and stops", async () => {
    h.sendBundle.mockResolvedValue([
      { builder: "alpha", delivery: "refused", error: "bad bundle" },
    ]);
    const outcome = await sendBundleInSession(
      input({ unknownBuilders: ["ghost"] })
    );
    expect(outcome.kind).toBe("no-builder-accepted");
    expect(h.markNonceDropped).toHaveBeenCalled();
    expect(outcome.report?.builders).toEqual([
      { name: "alpha", accepted: false, error: "bad bundle" },
      {
        name: "ghost",
        accepted: false,
        error: "not in this network's builder list",
      },
    ]);
  });

  it("a rate-limited builder may hold the bundle: the nonce is kept and the targets are watched", async () => {
    h.sendBundle.mockResolvedValue([
      {
        builder: "alpha",
        delivery: "unknown",
        rateLimited: true,
        error: "rate limited",
      },
      { builder: "beta", delivery: "refused", error: "bad bundle" },
      {
        builder: "gamma",
        delivery: "refused",
        notSent: true,
        error: "not sent: over the request rate for this builder",
      },
    ]);
    const outcome = await sendBundleInSession(input());
    // Nothing landed: the watch ends it as a miss, never "no builder accepted".
    expect(outcome).toMatchObject({
      kind: "not-included",
      reason: "not-picked",
    });
    expect(h.markNonceDropped).not.toHaveBeenCalledWith(
      expect.anything(),
      NONCE,
      "no-builder-accepted"
    );
  });

  it("refusals and unsent requests alone hold nothing: releases the nonce at once", async () => {
    h.sendBundle.mockResolvedValue([
      { builder: "beta", delivery: "refused", error: "bad bundle" },
      {
        builder: "gamma",
        delivery: "refused",
        notSent: true,
        error: "not sent: over the request rate for this builder",
      },
    ]);
    const outcome = await sendBundleInSession(input());
    expect(outcome).toEqual({
      kind: "no-builder-accepted",
      report: expect.anything(),
    });
    expect(h.markNonceDropped).toHaveBeenCalledWith(
      expect.anything(),
      NONCE,
      "no-builder-accepted"
    );
  });

  it("ends early only when no answer could mean a builder holds the bundle (oracle over every pair of answers)", async () => {
    const kinds: Record<string, BuilderAnswer> = {
      accepted: { builder: "x", delivery: "accepted" },
      refused: { builder: "x", delivery: "refused", error: "no" },
      unknown: { builder: "x", delivery: "unknown", error: "HTTP 503" },
      rateLimited: {
        builder: "x",
        delivery: "unknown",
        rateLimited: true,
        error: "rate limited",
      },
      notSent: {
        builder: "x",
        delivery: "refused",
        notSent: true,
        error: "not sent",
      },
    };
    const holdsNothing = new Set(["refused", "notSent"]);
    for (const first of Object.keys(kinds)) {
      for (const second of Object.keys(kinds)) {
        vi.clearAllMocks();
        h.sendBundle.mockResolvedValue([
          { ...kinds[first], builder: "a" },
          { ...kinds[second], builder: "b" },
        ]);
        chain.block = LATEST;
        chain.sent = false;
        const outcome = await sendBundleInSession(input());
        const ends = holdsNothing.has(first) && holdsNothing.has(second);
        expect({ first, second, kind: outcome.kind }).toEqual({
          first,
          second,
          kind: ends
            ? "no-builder-accepted"
            : expect.not.stringMatching(/^no-builder-accepted$/),
        });
        expect({
          first,
          second,
          dropped: h.markNonceDropped.mock.calls.some(
            (call) => call[2] === "no-builder-accepted"
          ),
        }).toEqual({ first, second, dropped: ends });
      }
    }
  });

  it("refuses before recording when the run's time left is under the row's window plus the margin", async () => {
    const progress = { sent: false };
    const outcome = await sendBundleInSession(
      input({ progress, runDeadline: Date.now() + MAX_BUNDLE_WINDOW_MS })
    );
    expect(outcome).toMatchObject({
      kind: "refused",
      errorClass: ExecutionErrorType.USER,
    });
    expect(outcome.kind === "refused" && outcome.error).toContain(
      "before its time limit"
    );
    expect(h.events).not.toContain("record");
    expect(h.events.some((e) => e.startsWith("send:"))).toBe(false);
    expect(progress.sent).toBe(false);
  });

  it("sends when the run has room for the window and the margin", async () => {
    const outcome = await sendBundleInSession(
      input({
        runDeadline:
          Date.now() + MAX_BUNDLE_WINDOW_MS + BUNDLE_RUN_MARGIN_MS + 60_000,
      })
    );
    expect(outcome.kind).not.toBe("refused");
    expect(h.events).toContain("record");
  });

  it("every builder answers 3xx: keeps the nonce and watches (the host read the signed bytes)", async () => {
    h.realClient = true;
    h.safeFetch.mockImplementation(async () =>
      Response.redirect("https://elsewhere.example/", 308)
    );
    const outcome = await sendBundleInSession(
      input({
        builders: [
          { name: "alpha", url: "https://alpha.example" },
          { name: "beta", url: "https://beta.example" },
        ],
      })
    );
    expect(h.safeFetch).toHaveBeenCalled();
    expect(outcome.kind).not.toBe("no-builder-accepted");
    expect(outcome).toMatchObject({
      kind: "not-included",
      reason: "not-picked",
    });
    // Dropped only by the watch's decided miss, never for "no-builder-accepted".
    expect(h.markNonceDropped).not.toHaveBeenCalledWith(
      expect.anything(),
      NONCE,
      "no-builder-accepted"
    );
    expect(outcome.report?.builders).toEqual([
      { name: "alpha", accepted: null, error: "redirect not followed" },
      { name: "beta", accepted: null, error: "redirect not followed" },
    ]);
  });

  it("keeps watching when a builder's answer is unknown", async () => {
    h.sendBundle.mockResolvedValue([
      { builder: "alpha", delivery: "unknown", error: "no answer in time" },
    ]);
    const outcome = await sendBundleInSession(input());
    expect(outcome.kind).toBe("not-included");
    expect(outcome.report?.builders).toEqual([
      { name: "alpha", accepted: null, error: "no answer in time" },
    ]);
  });

  it("reports each builder over every target: accepted wins, then unknown, then the first refusal", async () => {
    const byTarget: Record<number, BuilderAnswer[]> = {
      1001: [
        { builder: "a", delivery: "refused", error: "x" },
        { builder: "b", delivery: "refused", error: "first" },
        { builder: "c", delivery: "refused", error: "first" },
      ],
      1002: [
        { builder: "a", delivery: "accepted" },
        { builder: "b", delivery: "unknown", error: "timeout" },
        { builder: "c", delivery: "refused", error: "second" },
      ],
      1003: [],
    };
    h.sendBundle.mockImplementation(
      async (options: { targetBlock: number }) => byTarget[options.targetBlock]
    );
    const outcome = await sendBundleInSession(input());
    expect(outcome.report?.builders).toEqual([
      { name: "a", accepted: true },
      { name: "b", accepted: null, error: "timeout" },
      { name: "c", accepted: false, error: "first" },
    ]);
  });

  it("skips a reverting target and sends the rest", async () => {
    h.simulations.set(1001, new Error("execution reverted: too soon"));
    const outcome = await sendBundleInSession(input());
    expect(outcome.report).toMatchObject({
      targetBlocks: [1002, 1003],
      targetTipsGwei: ["1.2", "1.44"],
      bundleTargetsSkipped: [{ block: 1001, reason: "simulation-failed" }],
    });
  });

  it("throws the first simulation error when every target fails, before any nonce", async () => {
    const revert = new Error("execution reverted: closed");
    for (const block of [1001, 1002, 1003]) {
      h.simulations.set(block, revert);
    }
    const progress = { sent: false };
    await expect(sendBundleInSession(input({ progress }))).rejects.toBe(revert);
    expect(h.events).not.toContain("nonce");
    nothingSigned(progress);
  });

  it("rethrows an RPC that cannot simulate", async () => {
    h.simulations.set(
      1002,
      new NextBlockSimulationUnsupportedError("no overrides")
    );
    await expect(sendBundleInSession(input())).rejects.toBeInstanceOf(
      NextBlockSimulationUnsupportedError
    );
  });

  it("sends nothing when the base fee is above the highest fee cap, and blames the network", async () => {
    chain.baseFee = gwei("20000");
    h.getGasConfig.mockResolvedValue({
      gasLimit: BigInt(60_000),
      maxFeePerGas: gwei("9000"),
      maxPriorityFeePerGas: gwei("1"),
    });
    const progress = { sent: false };
    const outcome = await sendBundleInSession(input({ progress }));
    expect(outcome).toMatchObject({ kind: "refused", errorClass: "external" });
    // The next base fee is exactly 20000 gwei (half-full parent).
    expect(outcome.kind === "refused" && outcome.error).toBe(
      "The fee cap of 10,000 gwei, the most a bundle step signs, is below the base fee the target blocks may reach (20,000 gwei), so nothing was sent. Run it again when the base fee is lower; scheduled runs try again on their own."
    );
    expect(h.events).not.toContain("nonce");
    nothingSigned(progress);
  });

  it("at the highest Max Fee a user may set, does not advise raising it", async () => {
    chain.baseFee = gwei("20000");
    h.getGasConfig.mockResolvedValue({
      gasLimit: BigInt(60_000),
      maxFeePerGas: gwei("10000"),
      maxPriorityFeePerGas: gwei("1"),
    });
    const outcome = await sendBundleInSession(
      input({ gas: { maxFeeOverride: gwei("10000") } })
    );
    expect(outcome).toMatchObject({ kind: "refused", errorClass: "external" });
    expect(outcome.kind === "refused" && outcome.error).toBe(
      "Max fee 10,000 gwei is below the base fee the target blocks may reach (20,000 gwei), so nothing was sent. Run it again when the base fee is lower; scheduled runs try again on their own."
    );
  });

  it("names the user's own Max Fee when it skips every target, a network failure (the base fee moved)", async () => {
    h.getGasConfig.mockResolvedValue({
      gasLimit: BigInt(60_000),
      maxFeePerGas: gwei("9"),
      maxPriorityFeePerGas: gwei("1"),
    });
    const outcome = await sendBundleInSession(
      input({ gas: { maxFeeOverride: gwei("9") } })
    );
    expect(outcome).toMatchObject({ kind: "refused", errorClass: "external" });
    expect(outcome.kind === "refused" && outcome.error).toBe(
      "Max fee 9 gwei is below the base fee the target blocks may reach (10 gwei), so nothing was sent. Raise the max fee or leave it empty."
    );
  });

  it("keeps the simulation error when some targets reverted and the rest were fee-skipped", async () => {
    const revert = new Error("execution reverted: closed");
    h.simulations.set(1001, revert);
    h.getGasConfig.mockResolvedValue({
      gasLimit: BigInt(60_000),
      maxFeePerGas: gwei("9"),
      maxPriorityFeePerGas: gwei("1"),
    });
    await expect(
      sendBundleInSession(input({ gas: { maxFeeOverride: gwei("9") } }))
    ).rejects.toBe(revert);
  });

  it("refuses a wallet that cannot hold gasLimit x maxFee + value, before signing", async () => {
    const value = ethers.parseEther("1");
    // One wei short of 60k gas at the 30.44 gwei Max Fee plus the value.
    chain.balance = BigInt(60_000) * gwei("30.44") + value - BigInt(1);
    const progress = { sent: false };
    const outcome = await sendBundleInSession(
      input({ progress, call: { ...input().call, value } })
    );
    expect(outcome).toMatchObject({ kind: "refused" });
    expect(outcome.kind === "refused" && outcome.error).toContain(
      "Insufficient ETH balance"
    );
    nothingSigned(progress);

    chain.balance += BigInt(1);
    expect(
      (await sendBundleInSession(input({ call: { ...input().call, value } })))
        .kind
    ).not.toBe("refused");
  });

  it("refuses a nonce behind a transaction still pending, before signing", async () => {
    chain.minedCount = NONCE - 1;
    const progress = { sent: false };
    const outcome = await sendBundleInSession(input({ progress }));
    expect(outcome).toMatchObject({ kind: "refused", errorClass: "external" });
    expect(outcome.kind === "refused" && outcome.error).toContain(
      "still waiting to be mined"
    );
    nothingSigned(progress);
  });

  it("refuses a nonce the chain already passed (a lagging node), before signing", async () => {
    chain.minedCount = NONCE + 1;
    const progress = { sent: false };
    const outcome = await sendBundleInSession(input({ progress }));
    expect(outcome).toMatchObject({ kind: "refused", errorClass: "external" });
    expect(outcome.kind === "refused" && outcome.error).toContain(
      "could not be read consistently"
    );
    nothingSigned(progress);
  });

  it("records the reservation the lease gives once at the signing key, and refuses before signing when the cap does", async () => {
    const asked: unknown[] = [];
    await sendBundleInSession(
      input({
        valueLease: {
          at: async (key) => {
            asked.push(key);
            return { allowed: true, reservationId: "res-fresh" };
          },
        },
      })
    );
    expect(asked).toEqual([
      {
        chainId: 1,
        walletAddress: wallet.address.toLowerCase(),
        nonce: NONCE,
      },
    ]);
    expect(h.recordBundle.mock.calls[0][2]).toMatchObject({
      valueReservationId: "res-fresh",
    });

    h.recordBundle.mockClear();
    h.events = [];
    const progress = { sent: false };
    const outcome = await sendBundleInSession(
      input({
        progress,
        valueLease: {
          at: async () => ({
            allowed: false,
            reason: "Daily spending cap exceeded",
          }),
        },
      })
    );
    expect(outcome).toMatchObject({
      kind: "refused",
      errorClass: "user",
      error: "Daily spending cap exceeded",
    });
    nothingSigned(progress);
    expect(h.recordBundle).not.toHaveBeenCalled();
  });

  it("names a failed row write as such: nothing was sent", async () => {
    h.recordBundle.mockRejectedValueOnce(new Error("db down"));
    const progress = { sent: false };
    await expect(
      sendBundleInSession(input({ progress }))
    ).rejects.toBeInstanceOf(BundleRecordError);
    expect(h.events.some((e) => e.startsWith("send:"))).toBe(false);
    expect(progress.sent).toBe(false);
  });

  it("refuses a first tip of 0, before signing", async () => {
    h.getGasConfig.mockResolvedValue({
      gasLimit: BigInt(60_000),
      maxFeePerGas: gwei("30"),
      maxPriorityFeePerGas: BigInt(0),
    });
    const progress = { sent: false };
    const outcome = await sendBundleInSession(input({ progress }));
    expect(outcome).toMatchObject({ kind: "refused", errorClass: "user" });
    nothingSigned(progress);
  });

  it("moves a target mined while signing to the skipped list and never sends it", async () => {
    const slow = {
      ...signer,
      signTransaction: async (tx: ethers.TransactionRequest) => {
        chain.block = LATEST + 1;
        return await signer.signTransaction(tx);
      },
    };
    const outcome = await sendBundleInSession(
      input({ signer: slow as unknown as ethers.Signer })
    );
    expect(outcome.report).toMatchObject({
      targetBlocks: [1002, 1003],
      bundleTargetsSkipped: [{ block: 1001, reason: "target-passed" }],
    });
    expect(h.events).not.toContain("send:1001");
    expect(h.recordBundle.mock.calls[0][2].hashes).toHaveLength(2);
  });

  it("calls the nonce used elsewhere only after the receipt lag in blocks, and confirms the row with the transaction that used it", async () => {
    chain.otherAt = LATEST + 1;
    const outcome = await sendBundleInSession(input());
    expect(outcome.kind).toBe("used-elsewhere");
    expect(chain.block).toBeGreaterThanOrEqual(LATEST + 3);
    // Confirmed with another hash, the held value counts 0 toward the cap.
    expect(h.confirmNonce).toHaveBeenCalledWith(
      expect.anything(),
      NONCE,
      OTHER_HASH
    );
    expect(h.markNonceDropped).not.toHaveBeenCalled();
  });

  describe("with the user's own RPC, verdicts that change the value cap read the platform", () => {
    // The platform's endpoints: a receipt map and blocks of their own.
    function platform(options: {
      receipts?: Map<string, unknown>;
      blocks?: Map<number, MinedTx[]>;
    }) {
      const node = {
        getTransactionReceipt: async (hash: string) =>
          options.receipts?.get(hash) ?? null,
        getBlockNumber: async () => chain.block,
        getBlock: async (block: number) => ({
          number: block,
          prefetchedTransactions: options.blocks?.get(block) ?? [],
        }),
      };
      return {
        executeWithFailover: <T>(operation: (p: typeof node) => Promise<T>) =>
          operation(node),
        getFallbackProvider: () => null,
      } as unknown as BundleSendInput["rpcManager"];
    }

    it("a nonce the user's RPC shows used by another transaction is never confirmed with it unless the platform shows it", async () => {
      chain.otherAt = LATEST + 1;
      const outcome = await sendBundleInSession(
        input({ verdictRpc: platform({}) })
      );
      expect(outcome).toMatchObject({
        kind: "not-included",
        reason: "not-checked",
      });
      expect(h.confirmNonce).not.toHaveBeenCalled();
    });

    it("used elsewhere when the platform shows the other transaction at the nonce", async () => {
      chain.otherAt = LATEST + 1;
      const blocks = new Map<number, MinedTx[]>([
        [
          LATEST + 1,
          [{ from: wallet.address, nonce: NONCE, hash: OTHER_HASH }],
        ],
      ]);
      const outcome = await sendBundleInSession(
        input({ verdictRpc: platform({ blocks }) })
      );
      expect(outcome.kind).toBe("used-elsewhere");
      expect(h.confirmNonce).toHaveBeenCalledWith(
        expect.anything(),
        NONCE,
        OTHER_HASH
      );
    });

    it("a landing only the user's RPC shows is reported, but its row is left pending for the platform to confirm", async () => {
      chain.mineAt = LATEST + 1;
      const outcome = await sendBundleInSession(
        input({ verdictRpc: platform({}) })
      );
      expect(outcome.kind).toBe("included");
      expect(h.confirmNonce).not.toHaveBeenCalled();
      expect(h.markNonceDropped).not.toHaveBeenCalled();
    });

    it("a landing the platform also shows confirms the row", async () => {
      chain.mineAt = LATEST + 1;
      const receipts = new Map<string, unknown>();
      const verdictRpc = platform({ receipts });
      // The platform has the mined hash's receipt once it is known.
      receipts.get = (hash: string) =>
        chain.receipts.has(hash)
          ? { blockNumber: LATEST + 1, status: 1 }
          : undefined;
      const outcome = await sendBundleInSession(input({ verdictRpc }));
      expect(outcome.kind).toBe("included");
      expect(h.confirmNonce).toHaveBeenCalledTimes(1);
    });

    const paidReverts = async (): Promise<number> =>
      (await bundlePaidRevertsTotal.get()).values.find(
        (value) => value.labels.chain_id === "1"
      )?.value ?? 0;

    it("a paid revert only the user's RPC shows is logged as such, with no builder named, and not counted", async () => {
      chain.mineAt = LATEST + 1;
      chain.mineReverted = true;
      const before = await paidReverts();
      const outcome = await sendBundleInSession(
        input({ verdictRpc: platform({}) })
      );
      expect(outcome.kind === "included" && outcome.paidRevert).toEqual({
        publicCopy: false,
        lostRace: false,
      });
      expect(logs.logWarn).toHaveBeenCalledWith(
        "[Bundle] A bundle transaction was mined although it reverts",
        expect.objectContaining({ source: "user-rpc" })
      );
      expect(await paidReverts()).toBe(before);
    });

    it("a revert the platform's receipt contradicts (it succeeded there) is not counted", async () => {
      chain.mineAt = LATEST + 1;
      chain.mineReverted = true;
      const receipts = new Map<string, unknown>();
      receipts.get = (hash: string) =>
        chain.receipts.has(hash)
          ? { blockNumber: LATEST + 1, status: 1 }
          : undefined;
      const before = await paidReverts();
      await sendBundleInSession(input({ verdictRpc: platform({ receipts }) }));
      expect(logs.logWarn).toHaveBeenCalledWith(
        "[Bundle] A bundle transaction was mined although it reverts",
        expect.objectContaining({ source: "user-rpc" })
      );
      expect(await paidReverts()).toBe(before);
    });

    it("a paid revert the platform's receipt shows is counted, with the block read on the platform", async () => {
      chain.mineAt = LATEST + 1;
      chain.mineReverted = true;
      const receipts = new Map<string, unknown>();
      receipts.get = (hash: string) =>
        chain.receipts.has(hash)
          ? { blockNumber: LATEST + 1, status: 0, gasUsed: BigInt(40_000) }
          : undefined;
      const verdictRpc = platform({ receipts });
      const before = await paidReverts();
      await sendBundleInSession(input({ verdictRpc }));
      expect(logs.logWarn).toHaveBeenCalledWith(
        "[Bundle] A bundle transaction was mined although it reverts",
        expect.objectContaining({
          source: "platform",
          block_number: String(LATEST + 1),
          // The platform's block has no miner: the user's RPC's is not used.
          miner: "unknown",
        })
      );
      expect(await paidReverts()).toBe(before + 1);
    });
  });

  it("still calls the nonce used elsewhere when confirming the row fails", async () => {
    chain.otherAt = LATEST + 1;
    h.confirmNonce.mockRejectedValueOnce(new Error("db down"));
    const outcome = await sendBundleInSession(input());
    expect(outcome.kind).toBe("used-elsewhere");
  });

  it("re-reads the receipts on the fallback before calling the nonce used elsewhere: a lagging index", async () => {
    chain.otherAt = LATEST + 1;
    const ours = (): string => ethers.keccak256(signed[0]);
    chain.fallback = {
      getTransactionReceipt: async (hash: string) =>
        hash === ours()
          ? {
              blockNumber: LATEST + 1,
              status: 1,
              gasUsed: BigInt(40_000),
              gasPrice: gwei("11"),
            }
          : null,
      getBlockNumber: async () => chain.block,
      getBlock: blockWithTxs,
    };
    const outcome = await sendBundleInSession(input());
    expect(outcome.kind).toBe("included");
    expect(h.confirmNonce).toHaveBeenCalledWith(
      expect.anything(),
      NONCE,
      ours()
    );
  });

  it("is included when the recheck finds our receipt that showed only after the watch said used elsewhere", async () => {
    // Our own transaction used the nonce at LATEST + 1; its receipt misses the watch's deciding read at LATEST + 3.
    chain.otherAt = LATEST + 1;
    chain.otherUnseen = true;
    const ours = (): string => ethers.keccak256(signed[0]);
    chain.lateReceipt = { hash: ours, head: LATEST + 3, misses: 1 };
    const outcome = await sendBundleInSession(input());
    // The watch decided at LATEST + 3 on a missed read (no later head was read); the recheck's read found it.
    expect(chain.lateReceipt.misses).toBe(0);
    expect(chain.block).toBe(LATEST + 3);
    expect(outcome).toMatchObject({
      kind: "included",
      mined: { hash: ours() },
    });
    expect(h.confirmNonce).toHaveBeenCalledWith(
      expect.anything(),
      NONCE,
      ours()
    );
  });

  it("is not-checked with the row pending when the re-read cannot answer", async () => {
    chain.otherAt = LATEST + 1;
    chain.fallback = {
      getTransactionReceipt: async () => {
        throw new Error("fallback down");
      },
      getBlockNumber: async () => chain.block,
      getBlock: blockWithTxs,
    };
    const outcome = await sendBundleInSession(input());
    expect(outcome).toMatchObject({
      kind: "not-included",
      reason: "not-checked",
    });
    expect(h.markNonceDropped).not.toHaveBeenCalled();
    expect(h.confirmNonce).not.toHaveBeenCalled();
  });

  it("is not-checked with the row pending when the count moved but no block shows the transaction that used the nonce", async () => {
    chain.otherAt = LATEST + 1;
    chain.otherUnseen = true;
    const outcome = await sendBundleInSession(input());
    expect(outcome).toMatchObject({
      kind: "not-included",
      reason: "not-checked",
    });
    expect(h.markNonceDropped).not.toHaveBeenCalled();
    expect(h.confirmNonce).not.toHaveBeenCalled();
  });

  it("is not-checked with the row pending when the fallback does not have the blocks yet", async () => {
    chain.otherAt = LATEST + 1;
    chain.fallback = {
      getTransactionReceipt: async () => null,
      getBlockNumber: async () => LATEST,
      getBlock: async () => null,
    };
    const outcome = await sendBundleInSession(input());
    expect(outcome).toMatchObject({
      kind: "not-included",
      reason: "not-checked",
    });
  });

  it("calls the nonce used elsewhere when the fallback finds another transaction at it and none of our receipts", async () => {
    chain.otherAt = LATEST + 1;
    chain.fallback = {
      getTransactionReceipt: async () => null,
      getBlockNumber: async () => chain.block,
      getBlock: blockWithTxs,
    };
    expect((await sendBundleInSession(input())).kind).toBe("used-elsewhere");
  });

  it("scans up from two blocks below the send's start and stops at the block that used the nonce", async () => {
    chain.otherAt = LATEST + 1;
    const read: number[] = [];
    chain.fallback = {
      getTransactionReceipt: async () => null,
      getBlockNumber: async () => chain.block,
      getBlock: async (block: number) => {
        read.push(block);
        return await blockWithTxs(block);
      },
    };
    expect((await sendBundleInSession(input())).kind).toBe("used-elsewhere");
    expect(chain.block).toBeGreaterThan(LATEST + 1);
    expect(read).toEqual([LATEST - 2, LATEST - 1, LATEST, LATEST + 1]);
  });

  it("is not-checked when the transaction at the nonce is ours but its receipt is not readable yet", async () => {
    chain.otherAt = LATEST + 1;
    chain.otherUnseen = true;
    // Our own hash at the nonce, with no receipt on any endpoint.
    chain.fallback = {
      getTransactionReceipt: async () => null,
      getBlockNumber: async () => chain.block,
      getBlock: async (block: number) => ({
        number: block,
        prefetchedTransactions:
          block === LATEST + 1
            ? [
                {
                  from: wallet.address.toLowerCase(),
                  nonce: NONCE,
                  hash: ethers
                    .keccak256(signed[0])
                    .toUpperCase()
                    .replace("0X", "0x"),
                },
              ]
            : [],
      }),
    };
    const outcome = await sendBundleInSession(input());
    expect(outcome).toMatchObject({
      kind: "not-included",
      reason: "not-checked",
    });
  });

  it("counts an earlier send of this step at this nonce as its landing, not as used elsewhere", async () => {
    chain.otherAt = LATEST + 1;
    chain.otherUnseen = true;
    const earlier = `0x${"dd".repeat(32)}`;
    h.recordBundle.mockResolvedValueOnce([earlier]);
    chain.receipts.set(earlier, { status: 1, blockNumber: LATEST + 1 });
    chain.txs.set(LATEST + 1, [
      { from: wallet.address, nonce: NONCE, hash: earlier },
    ]);
    const outcome = await sendBundleInSession(input());
    expect(outcome.kind).toBe("included");
    if (outcome.kind !== "included") {
      return;
    }
    expect(outcome.mined.hash).toBe(earlier);
    expect(h.confirmNonce).toHaveBeenCalledWith(
      expect.anything(),
      NONCE,
      earlier
    );
  });

  it("on a block trigger, waits for the RPC to reach that block and targets the blocks after it", async () => {
    const triggerBlock = { chainId: 1, number: LATEST };
    chain.latestReads = [LATEST - 1, LATEST - 1];
    const outcome = await sendBundleInSession(input({ triggerBlock }));
    expect(chain.latestCount).toBeGreaterThanOrEqual(3);
    expect(outcome.report).toMatchObject({
      targetBlocks: [LATEST + 1, LATEST + 2, LATEST + 3],
    });
    // Each target's check waits for the trigger block on its own RPC too.
    expect(h.simOptions).toEqual([
      { targetBlock: LATEST + 1, triggerBlock },
      { targetBlock: LATEST + 2, triggerBlock },
      { targetBlock: LATEST + 3, triggerBlock },
    ]);
  });

  it("refuses before signing when the RPC stays below the trigger block: nothing sent", async () => {
    chain.block = LATEST - 1;
    const progress = { sent: false };
    const outcome = await sendBundleInSession(
      input({ progress, triggerBlock: { chainId: 1, number: LATEST } })
    );
    expect(outcome).toMatchObject({
      kind: "refused",
      errorClass: ExecutionErrorType.EXTERNAL,
      error: expect.stringContaining(
        "has not reached the block that triggered the run, so nothing was sent"
      ),
    });
    expect(h.simOptions).toEqual([]);
    expect(h.events).not.toContain("nonce");
    nothingSigned(progress);
  });

  it("refuses before signing when a target's check finds its RPC below the trigger block", async () => {
    h.simulations.set(LATEST + 2, new TriggerBlockNotReachedError("lagging"));
    const progress = { sent: false };
    const outcome = await sendBundleInSession(
      input({ progress, triggerBlock: { chainId: 1, number: LATEST } })
    );
    expect(outcome).toMatchObject({
      kind: "refused",
      errorClass: ExecutionErrorType.EXTERNAL,
    });
    nothingSigned(progress);
  });

  it("through the RPC failover: both endpoints behind the trigger block is the trigger refusal, nothing sent", async () => {
    const progress = { sent: false };
    const outcome = await sendBundleInSession(
      input({
        progress,
        rpcManager: failoverManager(behindAt(LATEST - 1), behindAt(LATEST - 1)),
        triggerBlock: { chainId: 1, number: LATEST },
      })
    );
    expect(outcome).toMatchObject({
      kind: "refused",
      errorClass: ExecutionErrorType.EXTERNAL,
      error: expect.stringContaining(
        "has not reached the block that triggered the run, so nothing was sent"
      ),
    });
    expect(h.events).not.toContain("nonce");
    nothingSigned(progress);
    // Lag on both endpoints is not reported as an RPC outage.
    expect(logs.logSystemError).not.toHaveBeenCalled();
  });

  it("through the RPC failover: a fallback that reached the trigger block is used", async () => {
    const outcome = await sendBundleInSession(
      input({
        rpcManager: failoverManager(behindAt(LATEST - 1), stubProvider()),
        triggerBlock: { chainId: 1, number: LATEST },
      })
    );
    expect(outcome.kind).not.toBe("refused");
    expect(outcome.report).toMatchObject({
      targetBlocks: [LATEST + 1, LATEST + 2, LATEST + 3],
    });
    expect(h.events).toContain("sign");
  });

  it("does not wait for a trigger block on another chain", async () => {
    const outcome = await sendBundleInSession(
      input({ triggerBlock: { chainId: 8453, number: LATEST + 500 } })
    );
    expect(chain.latestCount).toBe(1);
    expect(outcome.report).toMatchObject({
      targetBlocks: [LATEST + 1, LATEST + 2, LATEST + 3],
    });
  });

  it("refuses before signing once the work since the lock passed its budget: nothing sent", async () => {
    const progress = { sent: false };
    const outcome = await sendBundleInSession(
      input({
        progress,
        session: {
          ...input().session,
          startedAt: new Date(Date.now() - BUNDLE_PRE_RECORD_MS - 1),
        },
      })
    );
    expect(outcome).toMatchObject({
      kind: "refused",
      errorClass: ExecutionErrorType.EXTERNAL,
      error: expect.stringContaining("nothing was sent"),
    });
    nothingSigned(progress);
  });

  it("stops a read stuck under the lock at the pre-send budget: nothing sent", async () => {
    h.getGasConfig.mockReturnValue(new Promise(() => undefined));
    const progress = { sent: false };
    const started = Date.now();
    const outcome = await sendBundleInSession(
      input({
        progress,
        session: {
          ...input().session,
          startedAt: new Date(Date.now() - BUNDLE_PRE_RECORD_MS + 50),
        },
      })
    );
    expect(outcome).toMatchObject({ kind: "refused" });
    expect(Date.now() - started).toBeLessThan(1000);
    nothingSigned(progress);
  });

  it("ends the watch at the window when a read is stuck in failover: not-checked, row pending", async () => {
    chain.readsHang = true;
    const started = Date.now();
    const outcome = await sendBundleInSession(
      input({ timing: { pollMs: 1, windowMs: 50 } })
    );
    expect(outcome).toMatchObject({
      kind: "not-included",
      reason: "not-checked",
    });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(h.markNonceDropped).not.toHaveBeenCalled();
  });

  it("a decided miss whose re-check is stuck past the window is not-picked, nonce released", async () => {
    chain.callHangs = true;
    const started = Date.now();
    const outcome = await sendBundleInSession(
      input({ timing: { pollMs: 1, windowMs: 300 } })
    );
    expect(outcome).toMatchObject({
      kind: "not-included",
      reason: "not-picked",
    });
    expect(Date.now() - started).toBeLessThan(1500);
    expect(h.markNonceDropped).toHaveBeenCalled();
  });

  it("is not-checked with the row pending when the chain stalls past the window", async () => {
    chain.stalled = true;
    const started = Date.now();
    const outcome = await sendBundleInSession(
      input({ timing: { pollMs: 1, windowMs: 40 } })
    );
    expect(outcome).toMatchObject({
      kind: "not-included",
      reason: "not-checked",
    });
    expect(Date.now() - started).toBeGreaterThanOrEqual(40);
    expect(h.markNonceDropped).not.toHaveBeenCalled();
    expect(h.confirmNonce).not.toHaveBeenCalled();
  });

  it("is not-checked with the row pending when the chain cannot be read after sending", async () => {
    h.sendBundle.mockImplementation(
      async (options: { targetBlock: number }) => {
        chain.readsFail = true;
        return accept(options);
      }
    );
    const outcome = await sendBundleInSession(
      input({ timing: { pollMs: 1, windowMs: 30 } })
    );
    expect(outcome).toMatchObject({
      kind: "not-included",
      reason: "not-checked",
    });
    expect(h.markNonceDropped).not.toHaveBeenCalled();
  });

  it("keeps a landing when confirming its nonce fails, and logs a system error", async () => {
    chain.mineAt = LATEST + 1;
    h.confirmNonce.mockRejectedValueOnce(new Error("db down"));
    const outcome = await sendBundleInSession(input());
    expect(outcome.kind).toBe("included");
    expect(logs.logSystemError).toHaveBeenCalled();
  });

  it("keeps a decided miss when releasing its nonce fails", async () => {
    h.markNonceDropped.mockRejectedValueOnce(new Error("db down"));
    const outcome = await sendBundleInSession(input());
    expect(outcome).toMatchObject({
      kind: "not-included",
      reason: "not-picked",
    });
    expect(logs.logSystemError).toHaveBeenCalled();
  });

  it("watches the chain even when sending to the builders threw", async () => {
    chain.mineAt = LATEST + 2;
    h.sendBundle.mockImplementationOnce(() => {
      throw new Error("socket hang up");
    });
    const outcome = await sendBundleInSession(input());
    expect(outcome.kind).toBe("included");
    expect(logs.logSystemError).toHaveBeenCalled();
  });

  it("holds only until the chain passes the targets when something throws after the row was recorded", async () => {
    logs.logInfo.mockImplementationOnce(() => {
      throw new Error("unexpected");
    });
    const outcome = await sendBundleInSession(
      input({ timing: { pollMs: 1, windowMs: 60_000 } })
    );
    expect(outcome).toMatchObject({
      kind: "not-included",
      reason: "not-checked",
    });
    // Released at the first block past lastTarget + 2, long before the window.
    expect(chain.block).toBe(1006);
    expect(h.markNonceDropped).not.toHaveBeenCalled();
  });

  it("waits out the window, row pending, when something throws and the chain stalls", async () => {
    logs.logInfo.mockImplementationOnce(() => {
      throw new Error("unexpected");
    });
    chain.stalled = true;
    const started = Date.now();
    const outcome = await sendBundleInSession(
      input({ timing: { pollMs: 1, windowMs: 40 } })
    );
    expect(outcome).toMatchObject({
      kind: "not-included",
      reason: "not-checked",
    });
    expect(Date.now() - started).toBeGreaterThanOrEqual(39);
    expect(h.markNonceDropped).not.toHaveBeenCalled();
  });

  it("names a signing failure as such, not a network error", async () => {
    const failing = {
      ...signer,
      signTransaction: async () => {
        throw new Error("turnkey timeout");
      },
    };
    await expect(
      sendBundleInSession(
        input({ signer: failing as unknown as ethers.Signer })
      )
    ).rejects.toBeInstanceOf(BundleSigningError);
  });
});

describe("runTimeRefusal", () => {
  const HOLD = { ms: 1000, doing: "waiting for the bundle's blocks" };

  it("passes with no known deadline or with room for the hold and the margin", () => {
    expect(runTimeRefusal(undefined, HOLD, 0)).toBeUndefined();
    expect(
      runTimeRefusal(1000 + BUNDLE_RUN_MARGIN_MS, HOLD, 0)
    ).toBeUndefined();
  });

  it("refuses with the seconds left and needed from here, and says what that time is for", () => {
    expect(runTimeRefusal(20_500, HOLD, 0)).toBe(
      `This run has 20 s left before its time limit, and the bundle step needs up to ${Math.ceil((1000 + BUNDLE_RUN_MARGIN_MS) / 1000)} s from here (waiting for the bundle's blocks, then finishing the run), so nothing was sent. Put fewer bundle steps (or loop iterations that send bundles) in one run, move the bundle step earlier in the run, or set Send as to Normal transaction.`
    );
    expect(runTimeRefusal(0, HOLD, 5000)).toContain("has 0 s left");
  });

  it("the two checks name different needs and say why: the whole step before the lock, the blocks after the record", () => {
    expect(runTimeRefusal(0, STEP_HOLD, 0)).toContain(
      `needs up to ${Math.ceil((LONGEST_BUNDLE_HOLD_MS + BUNDLE_RUN_MARGIN_MS) / 1000)} s from here (preparing the bundle, then waiting for its blocks,`
    );
    expect(runTimeRefusal(0, WINDOW_HOLD, 0)).toContain(
      `needs up to ${Math.ceil((MAX_BUNDLE_WINDOW_MS + BUNDLE_RUN_MARGIN_MS) / 1000)} s from here (waiting for the bundle's blocks,`
    );
  });
});

describe("walletBusyRefusal", () => {
  it("says the wallet was busy with another send, how long it waited, and what to do", () => {
    const text = walletBusyRefusal(100_000, 61_400, 0);
    expect(text).toContain(
      "The wallet was busy with another send on this network, and after waiting 61 s for it this run has 100 s left"
    );
    expect(text).toContain("Run it again once the wallet is free");
    expect(text).not.toContain("fewer bundle steps");
  });
});

describe("sendBundleInSession with Not before (send ahead)", () => {
  // From latest 1000 (its parent 999 at LATEST_TIME - 12): U = 999 + ceil((nb - parent time) / 12).
  const sendAhead = (notBefore: number, blocks = 2) => ({
    sendAhead: { notBefore, blocks },
  });

  it("waits under the lock while U is too far ahead: nothing signed or sent", async () => {
    const progress = { sent: false };
    // U = 999 + 6 = 1005 > 1000 + 1 + 2.
    const outcome = await sendBundleInSession(
      input({ progress, ...sendAhead(LATEST_TIME + 60) })
    );
    expect(outcome).toEqual({
      kind: "waiting",
      report: {
        notBefore: LATEST_TIME + 60,
        firstAllowedBlock: 1005,
        latestBlock: LATEST,
        sendAheadBlocks: 2,
      },
    });
    nothingSigned(progress);
    expect(h.events.some((e) => e.startsWith("simulate:"))).toBe(false);
  });

  it("sends ahead for U, U+1, U+2, tips rising from U, minTimestamp to every builder", async () => {
    // U = 999 + 4 = 1003 = latest + 1 + Send ahead.
    const notBefore = LATEST_TIME + 36;
    chain.firstTarget = 1003;
    chain.mineAt = 1003;
    const outcome = await sendBundleInSession(input(sendAhead(notBefore)));
    expect(outcome.kind).toBe("included");
    expect(
      h.simOptions.map((o) => (o as { targetBlock: number }).targetBlock)
    ).toEqual([1003, 1004, 1005]);
    expect(outcome.report).toMatchObject({
      targetBlocks: [1003, 1004, 1005],
      targetTipsGwei: ["1", "1.2", "1.44"],
      notBefore,
      firstAllowedBlock: 1003,
      latestBlock: LATEST,
      sendAheadBlocks: 2,
    });
    const sent = h.sendBundle.mock.calls.map(
      ([options]) => options as { targetBlock: number; minTimestamp?: number }
    );
    expect(sent.map((o) => [o.targetBlock, o.minTimestamp])).toEqual([
      [1003, notBefore],
      [1004, notBefore],
      [1005, notBefore],
    ]);
    // The row's window ends at the last target, as in step 4.
    expect(h.recordBundle.mock.calls[0][2]).toMatchObject({
      lastTargetBlock: 1005,
    });
  });

  it("works U out again from its own latest block: a newer head brings U within reach", async () => {
    // At 1000, U = 1005 waits; the session reads 1002: U = 1005 <= 1002 + 1 + 2.
    chain.block = 1002;
    chain.firstTarget = 1005;
    const notBefore = LATEST_TIME + 60;
    const outcome = await sendBundleInSession(input(sendAhead(notBefore)));
    expect(outcome.report).toMatchObject({
      targetBlocks: [1005, 1006, 1007],
      firstAllowedBlock: 1005,
      latestBlock: 1002,
    });
  });

  it("counts U from the head's parent, so a head that may be replaced cannot make it early", async () => {
    // Parent 999 at T - 24 (a slot missed before the head at T): U = 999 + 5 = 1004.
    // Counted from the head it would be 1003, one slot early if the head is reorged out.
    chain.missedBeforeHead = 1;
    chain.firstTarget = 1004;
    const outcome = await sendBundleInSession(
      input({ ...sendAhead(LATEST_TIME + 36, 3), blocks: 2 })
    );
    expect(outcome.report).toMatchObject({
      targetBlocks: [1004, 1005],
      firstAllowedBlock: 1004,
    });
  });

  it("keeps the simulation error over waiting when U's targets reverted and the rest were fee-skipped", async () => {
    // U = 999 + 60 / 12 = 1004: 1004 reverts, 1005's worst-case base fee is above 12.5 gwei.
    const revert = new Error("execution reverted: closed");
    h.simulations.set(1004, revert);
    const progress = { sent: false };
    await expect(
      sendBundleInSession(
        input({
          progress,
          ...sendAhead(LATEST_TIME + 48, 3),
          blocks: 2,
          gas: { maxFeeOverride: gwei("12.5") },
        })
      )
    ).rejects.toBe(revert);
    nothingSigned(progress);
  });

  it("targets the next block when U has passed (a late run)", async () => {
    const outcome = await sendBundleInSession(
      input(sendAhead(LATEST_TIME - 600))
    );
    expect(outcome.report).toMatchObject({
      targetBlocks: [1001, 1002, 1003],
      targetTipsGwei: ["1", "1.2", "1.44"],
      firstAllowedBlock: 1000,
    });
  });

  it.each([
    ["0", 0],
    ["a time already passed", LATEST_TIME - 600],
    ["the latest block's own time", LATEST_TIME],
  ])(
    "sends no minTimestamp for a Not before of %s",
    async (_label, notBefore) => {
      const outcome = await sendBundleInSession(input(sendAhead(notBefore)));
      expect(outcome.report).toMatchObject({ notBefore });
      expect(h.sendBundle).toHaveBeenCalled();
      for (const [options] of h.sendBundle.mock.calls) {
        expect(options).not.toHaveProperty("minTimestamp");
      }
    }
  );

  it("sends no minTimestamp without Not before", async () => {
    await sendBundleInSession(input());
    for (const [options] of h.sendBundle.mock.calls) {
      expect(options).not.toHaveProperty("minTimestamp");
    }
  });
});

describe("builderAnswerLabel", () => {
  it.each([
    [{ builder: "a", delivery: "accepted" }, "accepted"],
    [{ builder: "a", delivery: "refused" }, "refused"],
    [{ builder: "a", delivery: "unknown" }, "unknown"],
    [{ builder: "a", delivery: "unknown", rateLimited: true }, "rate_limited"],
    [{ builder: "a", delivery: "refused", notSent: true }, "not_sent"],
  ] as const)("counts %o as %s", (answer, label) => {
    expect(builderAnswerLabel(answer as BuilderAnswer)).toBe(label);
  });
});
