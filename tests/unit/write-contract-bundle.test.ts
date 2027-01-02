/**
 * Send as Bundle in Write Contract: the refusals before anything is sent, the
 * in-flight skip, and how each send outcome becomes the step's output and the
 * run-outcome signals the finalizer reads.
 */

import { ethers } from "ethers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { platformScope } from "@/lib/rpc/engine/scope";
import { PlatformRpcPurpose } from "@/lib/rpc/engine/types";

vi.mock("server-only", () => ({}));
const mockOrgHalt = vi.hoisted(() => vi.fn());
vi.mock("@/lib/execute/org-halt-gate", () => ({
  orgHaltRefusal: (...args: unknown[]) => Promise.resolve(mockOrgHalt(...args)),
}));
vi.mock("@/lib/logging", () => ({
  ErrorCategory: {
    CONFIGURATION: "configuration",
    NETWORK_RPC: "network_rpc",
    EXTERNAL_SERVICE: "external_service",
    WORKFLOW_ENGINE: "workflow_engine",
    DATABASE: "database",
  },
  logInfo: vi.fn(),
  logWarn: vi.fn(),
  logUserError: vi.fn(),
  logSystemError: vi.fn(),
  logSystemWarn: vi.fn(),
}));

const h = vi.hoisted(() => ({
  chainBuilders: [] as { name: string; url: string }[],
  inFlight: vi.fn(),
  send: vi.fn(),
  affordable: true,
  sessions: 0,
  // The options the last nonce session was asked for, and an error it throws instead.
  sessionOptions: undefined as unknown,
  sessionError: undefined as Error | undefined,
  // linkBundleReservation calls: a replay's own reservation joins the row's nonce.
  links: [] as unknown[][],
  // What the max fee cap check says: an error while the cap is below the next base fee.
  capError: undefined as string | undefined,
  capChecks: 0,
  // Hands the cap check to the real one, which reads eth_feeHistory.
  realCapCheck: false,
  realSend: undefined as ((...args: unknown[]) => unknown) | undefined,
  signs: 0,
  // When the nonce session took the lock; a signer init that never ends.
  sessionStartedAt: undefined as Date | undefined,
  signerHangs: false,
  // The scopes rpc.evm was asked for (KeeperHub's endpoints for verdicts).
  platformAsks: [] as unknown[],
  // Operator switches turned off, and the organization's bundle sends this hour.
  switchesOff: new Set<string>(),
  // Switches that count as off only because no read of them has worked yet.
  switchesUnread: new Set<string>(),
  // An operator pauses bundle sends while the step waits for the wallet.
  pauseInSession: false,
  // The hour's bundle sends the session reads once it holds the wallet.
  sentInSession: undefined as number | undefined,
  sentThisHour: 0 as number | Error,
  sentEstimated: false,
  sends: [] as [number, string][],
  keyProblems: [] as string[],
  // Whether the nonce session (the wallet lock) is held, and receipts read while it was.
  inSession: false,
  receiptsInSession: 0,
  // bundleInFlight calls (the full check: other runs' rows and chain reads), apart from replayOf.
  fullChecks: 0,
}));

vi.mock("@/lib/platform-switches", () => ({
  isSwitchedOff: async (name: string) =>
    h.switchesOff.has(name) || h.switchesUnread.has(name),
  switchState: async (name: string) => {
    if (h.switchesUnread.has(name)) {
      return "unread";
    }
    return h.switchesOff.has(name) ? "off" : "on";
  },
}));
vi.mock("@/lib/web3/bundles/org-quota", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/web3/bundles/org-quota")>()),
  orgBundleSendsInHour: async () => {
    if (h.sentThisHour instanceof Error) {
      throw h.sentThisHour;
    }
    return { sends: h.sentThisHour, estimated: h.sentEstimated };
  },
}));
vi.mock("@/lib/metrics/bundle-metrics", () => ({
  recordBundleSend: (chainId: number, outcome: string) => {
    h.sends.push([chainId, outcome]);
  },
  recordSearcherKeyProblem: (reason: string) => {
    h.keyProblems.push(reason);
  },
  recordBuilderAnswer: () => undefined,
}));

vi.mock("@/lib/rpc/engine", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/rpc/engine")>();
  return {
    ...actual,
    rpc: {
      ...actual.rpc,
      evm: async (scope: unknown, chainId: number) => {
        h.platformAsks.push({ scope, chainId });
        return { manager: { platform: true } };
      },
    },
  };
});

vi.mock("@/lib/web3/nonce-manager", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/web3/nonce-manager")>()),
  linkBundleReservation: async (...args: unknown[]) => {
    h.links.push(args);
  },
}));

vi.mock("@/lib/web3/bundles/builders", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/web3/bundles/builders")>()),
  loadChainBuilders: async () => h.chainBuilders,
}));
vi.mock("@/lib/web3/bundles/in-flight", () => ({
  bundleInFlight: (...args: unknown[]) => {
    h.fullChecks += 1;
    return h.inFlight(...args);
  },
  // The replay part alone: the same answers, a replay or nothing.
  replayOf: async (...args: unknown[]) => {
    const found = await h.inFlight(...args);
    return found?.kind === "replay" ? found : undefined;
  },
}));
vi.mock("@/lib/web3/bundles/send-bundle", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/web3/bundles/send-bundle")>();
  // A test may hand the send to the real code, over the stubs below.
  h.realSend = actual.sendBundleInSession as (...args: unknown[]) => unknown;
  return {
    ...actual,
    sendBundleInSession: (...args: unknown[]) => h.send(...args),
  };
});
// Only the real send reaches these: every target simulates, and the cap is Max Fee.
vi.mock("@/lib/web3/next-block-simulation", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/lib/web3/next-block-simulation")
  >()),
  simulateSendAtNextBlock: async () => ({
    gasEstimate: BigInt(50_000),
    simulation: {},
  }),
}));
vi.mock("@/lib/web3/gas-strategy", () => ({
  getGasStrategy: () => ({
    getGasConfig: async () => ({
      gasLimit: BigInt(60_000),
      maxFeePerGas: BigInt(30e9),
      maxPriorityFeePerGas: BigInt(1e9),
    }),
    priorityFeeLimit: async () => BigInt(500e9),
  }),
}));
vi.mock("@/lib/web3/gas-preflight", () => ({
  preflightGasBalance: async () =>
    h.affordable
      ? { affordable: true }
      : { affordable: false, message: "Insufficient funds for gas" },
}));
vi.mock("@/lib/web3/max-fee-check", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/web3/max-fee-check")>();
  return {
    maxFeeBelowBaseFeeError: async (
      ...args: Parameters<typeof actual.maxFeeBelowBaseFeeError>
    ) => {
      h.capChecks += 1;
      return h.realCapCheck
        ? await actual.maxFeeBelowBaseFeeError(...args)
        : await Promise.resolve(h.capError);
    },
  };
});
vi.mock("@/lib/web3/transaction-manager", () => ({
  withNonceSession: async (
    _context: unknown,
    _wallet: string,
    fn: (session: unknown) => Promise<unknown>,
    options?: unknown
  ) => {
    h.sessionOptions = options;
    if (h.sessionError) {
      throw h.sessionError;
    }
    h.sessions += 1;
    if (h.pauseInSession) {
      h.switchesOff.add("bundle_send");
    }
    if (h.sentInSession !== undefined) {
      h.sentThisHour = h.sentInSession;
    }
    h.inSession = true;
    try {
      return await fn({
        currentNonce: 1,
        startedAt: h.sessionStartedAt ?? new Date(),
      });
    } finally {
      h.inSession = false;
    }
  },
}));
vi.mock("@/lib/web3/wallet-helpers", () => ({
  initializeWalletSigner: async () =>
    h.signerHangs
      ? await new Promise<never>(() => undefined)
      : {
          provider: {},
          signTransaction: async () => {
            h.signs += 1;
            return "0x";
          },
        },
}));
vi.mock("@/lib/execute/native-balance", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/execute/native-balance")>()),
  getNativeSymbol: async () => "ETH",
}));
vi.mock("@/lib/web3/chain-adapter", () => ({
  getChainAdapter: () => ({
    getTransactionUrl: async (hash: string) =>
      `https://scan.example/tx/${hash}`,
  }),
}));

// The step's recorder is real; only its writes are caught.
const rows = vi.hoisted(() => ({
  ending: vi.fn(async (..._args: unknown[]) => undefined),
  notSent: vi.fn(async (..._args: unknown[]) => undefined),
}));
vi.mock("@/lib/web3/bundles/run-record", () => ({
  claimRun: async () => "claimed",
  recordSigned: vi.fn(),
  recordSignedWithNonce: vi.fn(),
  recordEthPrice: vi.fn(),
  recordEnding: rows.ending,
  recordNotSent: rows.notSent,
}));
vi.mock("@/lib/web3/bundles/run-settle", () => ({ settleLive: vi.fn() }));

import { db } from "@/lib/db";
import { ExecutionErrorType } from "@/lib/errors/execution-error-type";
import { logInfo, logSystemError, logSystemWarn } from "@/lib/logging";
import {
  BUNDLE_PRE_RECORD_MS,
  BUNDLE_RUN_MARGIN_MS,
  LONGEST_BUNDLE_HOLD_MS,
} from "@/lib/web3/bundles/bundle-history";
import { DeadlinePassedError } from "@/lib/web3/bundles/inclusion";
import { bundleRunRecorder } from "@/lib/web3/bundles/run-recorder";
import { getOrgSearcherWallet } from "@/lib/web3/bundles/searcher-key";
import {
  BundleRecordError,
  BundleSigningError,
  TOO_SLOW_ERROR,
} from "@/lib/web3/bundles/send-bundle";
import {
  NonceLockWaitEndedError,
  WalletBusyError,
} from "@/lib/web3/nonce-manager";
import {
  mergeSignals,
  runOutcomeCode,
  runOutcomeOf,
  runOutcomeReason,
  signalsOfStep,
} from "@/lib/workflow/executor/run-outcome";
import {
  bundleReservationEnd,
  RUN_OUTCOME_REASON,
  SKIP_REASON,
  skippedMetricReason,
  skipReasonOf,
  waitingStepLabel,
  waitingStepSentence,
  waitingStepTitle,
} from "@/lib/workflow/executor/run-outcome-keys";
import {
  DEFAULT_IN_APP_RUN_DEADLINE_MS,
  inAppRunDeadlineMs,
  RUN_DEADLINE_AT_ENV,
} from "@/lib/workflow/executor/runner-constants";
import {
  bundleOutputFields,
  sendRouteOutputFields,
} from "@/plugins/field-fragments";
import {
  type BundleRoute,
  bundleSendOutcome,
  bundleSignerRefusal,
  prepareBundleRoute,
  sentBundleResult,
  writeAsBundle,
} from "@/plugins/web3/steps/write-contract-bundle";
import {
  applyFailOnError,
  type WriteContractResult,
  writeContractCore,
} from "@/plugins/web3/steps/write-contract-core";

const SEARCHER_KEY = `0x${"33".repeat(32)}`;
const CONTEXT = {
  executionId: "exec-1",
  workflowId: "wf-1",
  nodeId: "write-1",
  nodeName: "Kick",
  nodeType: "web3/write-contract",
};
const BUILDERS = [
  { name: "flashbots", url: "https://relay.example" },
  { name: "titan", url: "https://titan.example" },
];

async function prepare(
  overrides: {
    context?: Record<string, unknown>;
    config?: Record<string, unknown>;
  } = {}
) {
  return await prepareBundleRoute({
    organizationId: "org-1",
    chainId: 1,
    context: { ...CONTEXT, ...overrides.context },
    config: overrides.config ?? {},
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  replayReceipt = null;
  vi.stubEnv("BUNDLE_SEND_ROLLOUT", "all");
  vi.stubEnv("BUNDLE_SEARCHER_PRIVATE_KEY", SEARCHER_KEY);
  h.chainBuilders = BUILDERS;
  h.inFlight.mockResolvedValue({ kind: "none" });
  h.affordable = true;
  h.sessions = 0;
  h.links = [];
  h.sessionOptions = undefined;
  h.sessionError = undefined;
  h.capError = undefined;
  h.capChecks = 0;
  h.realCapCheck = false;
  h.signs = 0;
  h.sessionStartedAt = undefined;
  h.signerHangs = false;
  h.platformAsks = [];
  h.switchesOff = new Set();
  h.sentEstimated = false;
  h.pauseInSession = false;
  h.switchesUnread.clear();
  h.sentInSession = undefined;
  h.sentThisHour = 0;
  h.sends = [];
  h.inSession = false;
  h.receiptsInSession = 0;
  h.fullChecks = 0;
  h.keyProblems = [];
});

describe("sentBundleResult: a resumed step that already sent its bundle", () => {
  const STEP = {
    mode: "bundle" as const,
    workflowId: "wf-1",
    executionId: "exec-1",
    node: { id: "write-1", name: "Kick" },
  };
  let receipt: () => Promise<unknown> = async () => replayReceipt;
  const readWallet = vi.fn(async () => `0x${"aa".repeat(20)}`);
  const early = () => ({
    route: STEP,
    chainId: 1,
    organizationId: "org-1",
    readWallet,
    rpcManager: {
      executeWithFailover: async (
        operation: (provider: unknown) => Promise<unknown>
      ) =>
        await operation({
          getBlockNumber: async () => 10,
          getTransactionReceipt: () => receipt(),
        }),
    } as never,
    traceExecuted: async () => undefined,
    contractAddress: `0x${"cc".repeat(20)}`,
    parsedAbi: ABI,
    abiFunction: "kick",
    gas: {},
  });
  // Whether a pending_transactions row this run recorded holds a bundle entry of it, and how many log rows
  // this step has in the run (this attempt's own included).
  function recorded(found: boolean, attempts = 1): void {
    vi.mocked(db.select).mockImplementation(
      (fields?: Record<string, unknown>) =>
        ({
          from: () => ({
            where: () =>
              Object.assign(Promise.resolve([]), {
                limit: () =>
                  fields && "walletAddress" in fields
                    ? Promise.resolve(
                        found ? [{ walletAddress: `0x${"bb".repeat(20)}` }] : []
                      )
                    : // The earlier-attempt read: a second log row of this step.
                      {
                        offset: async () =>
                          attempts > 1 ? [{ id: "log-2" }] : [],
                      },
              }),
          }),
        }) as never
    );
  }

  beforeEach(() => {
    receipt = async () => replayReceipt;
    // Reset, not clear: a test's unused mockRejectedValueOnce must not reach the next one.
    readWallet.mockReset();
    readWallet.mockResolvedValue(`0x${"aa".repeat(20)}`);
  });

  afterEach(() => {
    vi.mocked(db.select).mockRestore();
    vi.unstubAllEnvs();
  });

  it("a landed bundle: its landing, counted, before any refusal could run", async () => {
    recorded(true);
    replayReceipt = {
      blockNumber: 50,
      status: 1,
      gasUsed: BigInt(40_000),
      gasPrice: BigInt(11),
    };
    h.inFlight.mockResolvedValue({
      kind: "replay",
      nonce: 7,
      landedHash: "0xab",
    });
    expect(await sentBundleResult(early())).toMatchObject({
      success: true,
      included: true,
      transactionHash: "0xab",
    });
    expect(h.sends).toEqual([[1, "landed"]]);
  });

  it("a pending row still undecided: not-checked", async () => {
    recorded(true);
    h.inFlight.mockResolvedValue({ kind: "replay", nonce: 7 });
    expect(await sentBundleResult(early())).toMatchObject({
      included: false,
      notIncludedReason: "not-checked",
    });
  });

  it("a run that recorded no bundle row and a first attempt: two indexed reads, no wallet read, no replay query", async () => {
    recorded(false);
    expect(await sentBundleResult(early())).toBeUndefined();
    expect(readWallet).not.toHaveBeenCalled();
    expect(h.inFlight).not.toHaveBeenCalled();
  });

  it("uses the wallet the recorded row names: a failing wallet read does not hide the replay", async () => {
    recorded(true);
    readWallet.mockRejectedValueOnce(new Error("turnkey down"));
    h.inFlight.mockResolvedValue({
      kind: "replay",
      nonce: 7,
      missed: "not-picked",
    });
    expect(await sentBundleResult(early())).toMatchObject({
      included: false,
      notIncludedReason: "not-picked",
    });
    expect(readWallet).not.toHaveBeenCalled();
    expect(h.inFlight.mock.calls[0][0]).toMatchObject({
      walletAddress: `0x${"bb".repeat(20)}`,
    });
    // Only the replay part ran: no other-runs scan, no chain reads.
    expect(h.fullChecks).toBe(0);
  });

  it("a row another run took over names that run: an earlier attempt of this step still finds the replay", async () => {
    recorded(false, 2);
    h.inFlight.mockResolvedValue({
      kind: "replay",
      nonce: 7,
      publicHash: "0xcd",
    });
    replayReceipt = {
      blockNumber: 50,
      status: 1,
      gasUsed: BigInt(40_000),
      gasPrice: BigInt(11),
    };
    expect(await sentBundleResult(early())).toMatchObject({
      included: true,
      transactionHash: "0xcd",
    });
    expect(readWallet).toHaveBeenCalledTimes(1);
  });

  it("another run's bundle in flight is not a replay: nothing returned", async () => {
    recorded(true);
    h.inFlight.mockResolvedValue({ kind: "other", untilBlock: 12 });
    expect(await sentBundleResult(early())).toBeUndefined();
  });

  it("an unreadable check is logged and the step goes on", async () => {
    recorded(true);
    h.inFlight.mockRejectedValue(new Error("db down"));
    expect(await sentBundleResult(early())).toBeUndefined();
    expect(logSystemWarn).toHaveBeenCalledWith(
      "workflow_engine",
      expect.stringContaining(
        "Could not check whether this step already sent its bundle"
      ),
      expect.any(Error),
      { chain_id: "1" }
    );
  });

  it("a receipt that never comes is cut at the run's deadline: not-checked, not a stopped run", async () => {
    recorded(true);
    vi.stubEnv(
      RUN_DEADLINE_AT_ENV,
      String(Date.now() + BUNDLE_RUN_MARGIN_MS + 300)
    );
    receipt = () => new Promise(() => undefined);
    h.inFlight.mockResolvedValue({
      kind: "replay",
      nonce: 7,
      landedHash: "0xab",
    });
    const started = Date.now();
    expect(await sentBundleResult(early())).toMatchObject({
      included: false,
      notIncludedReason: "not-checked",
    });
    expect(Date.now() - started).toBeLessThan(3000);
  });
});

describe("prepareBundleRoute", () => {
  it("takes every builder of the network by default", async () => {
    const prepared = await prepare();
    expect(prepared.ok && prepared.route).toMatchObject({
      settings: { blocks: 3, tipIncreasePercent: 0 },
      builders: BUILDERS,
      unknownBuilders: [],
      workflowId: "wf-1",
      executionId: "exec-1",
      node: { id: "write-1", name: "Kick" },
    });
  });

  it("refuses a step inside a nested For Each, keeps a single one", async () => {
    const nested = await prepare({
      context: { iterationIndex: 0, loopDepth: 2 },
    });
    expect(nested).toEqual({
      ok: false,
      failure: {
        success: false,
        error: expect.stringContaining("inside another For Each"),
        errorClass: ExecutionErrorType.USER,
      },
    });
    expect((await prepare({ context: { iterationIndex: 0 } })).ok).toBe(true);
  });

  it("runs a step on a loop-back pass, which goes into its node key (pass 0 adds nothing)", async () => {
    const second = await prepare({
      context: { iterationIndex: 1, loopPass: 2 },
    });
    expect(second.ok && second.route.node).toEqual({
      id: "write-1",
      name: "Kick",
      iterationIndex: 1,
      loopPass: 2,
    });
    const first = await prepare({ context: { loopPass: 0 } });
    expect(first.ok && first.route.node).toEqual({
      id: "write-1",
      name: "Kick",
    });
  });

  it("names the step's loop iteration", async () => {
    const prepared = await prepare({ context: { iterationIndex: 4 } });
    expect(prepared.ok && prepared.route.node).toEqual({
      id: "write-1",
      name: "Kick",
      iterationIndex: 4,
    });
  });

  it("refuses an organization outside the rollout first", async () => {
    vi.stubEnv("BUNDLE_SEND_ROLLOUT", "orgs:org-2");
    vi.stubEnv("BUNDLE_SEARCHER_PRIVATE_KEY", "");
    const prepared = await prepare({ context: { workflowId: undefined } });
    expect(prepared).toEqual({
      ok: false,
      failure: {
        success: false,
        error: expect.stringContaining("not enabled for this organization"),
        errorClass: ExecutionErrorType.USER,
      },
    });
  });

  it.each([
    ["direct execution (no workflow)", { workflowId: undefined }],
    ["a node-test call", { nodeType: "action" }],
    ["a protocol write", { nodeType: "aave/supply" }],
    ["no node", { nodeId: undefined }],
  ])("refuses %s", async (_name, context) => {
    const prepared = await prepare({ context });
    expect(prepared.ok).toBe(false);
    expect(!prepared.ok && prepared.failure).toMatchObject({
      error: expect.stringContaining("only run in a Write Contract step"),
      errorClass: ExecutionErrorType.USER,
    });
  });

  it("accepts the legacy Write Contract node type", async () => {
    expect(
      (await prepare({ context: { nodeType: "Write Contract" } })).ok
    ).toBe(true);
  });

  it("refuses bad settings as a user error", async () => {
    const prepared = await prepare({ config: { bundleBlocks: 6 } });
    expect(!prepared.ok && prepared.failure.errorClass).toBe(
      ExecutionErrorType.USER
    );
  });

  it("refuses a network with no builders", async () => {
    h.chainBuilders = [];
    const prepared = await prepare();
    expect(!prepared.ok && prepared.failure.error).toContain(
      "no block builders"
    );
  });

  it("keeps unknown picked names beside known ones, refuses only unknown ones", async () => {
    const some = await prepare({
      config: { bundleBuilders: ["titan", "ghost"] },
    });
    expect(some.ok && some.route.builders).toEqual([BUILDERS[1]]);
    expect(some.ok && some.route.unknownBuilders).toEqual(["ghost"]);

    const none = await prepare({ config: { bundleBuilders: ["ghost"] } });
    expect(!none.ok && none.failure.error).toBe(
      'None of the picked builders ("ghost") is in this network\'s builder list. Pick from: flashbots, titan.'
    );
  });

  it("refuses a missing searcher key as a system error, without the value", async () => {
    vi.stubEnv("BUNDLE_SEARCHER_PRIVATE_KEY", "0xnot-a-key");
    const prepared = await prepare();
    expect(!prepared.ok && prepared.failure).toMatchObject({
      errorClass: ExecutionErrorType.SYSTEM,
    });
    expect(JSON.stringify(prepared)).not.toContain("not-a-key");
    expect(logSystemError).toHaveBeenCalled();
    expect(h.keyProblems).toEqual(["invalid"]);
    vi.stubEnv("BUNDLE_SEARCHER_PRIVATE_KEY", "");
    expect((await prepare()).ok).toBe(false);
    expect(h.keyProblems).toEqual(["invalid", "missing"]);
  });

  it("signs with the organization's own key, never the platform's", async () => {
    const { searcher } = await route();
    expect(searcher.address).toBe(
      getOrgSearcherWallet("org-1", SEARCHER_KEY).address
    );
    expect(searcher.address).not.toBe(new ethers.Wallet(SEARCHER_KEY).address);
  });

  it("never puts a builder URL in a refusal", async () => {
    const prepared = await prepare({ config: { bundleBuilders: ["ghost"] } });
    expect(JSON.stringify(prepared)).not.toContain("example");
  });
});

describe("bundleSignerRefusal", () => {
  it("lets the wallet (EOA) through and refuses Safe and Roles", () => {
    expect(
      bundleSignerRefusal({ kind: "eoa" } as never, "bundle")
    ).toBeUndefined();
    for (const kind of ["safe", "safe-role"]) {
      expect(bundleSignerRefusal({ kind } as never, "bundle")).toMatchObject({
        success: false,
        error: expect.stringContaining("Safe or Roles"),
        errorClass: ExecutionErrorType.USER,
      });
    }
  });

  it("names the step's own mode", () => {
    const refusal = bundleSignerRefusal(
      { kind: "safe" } as never,
      "bundle-and-public"
    );
    expect(!refusal?.success && refusal?.error).toContain(
      'Send as: Bundle and public (sendMode: "bundle-and-public") cannot send through a Safe'
    );
  });
});

const ABI = ["function kick()"];
const REPORT = {
  targetBlocks: [11, 12],
  targetTipsGwei: ["1", "1.2"],
  builders: [{ name: "flashbots", accepted: true }],
};

async function route(): Promise<BundleRoute> {
  const prepared = await prepare();
  if (!prepared.ok) {
    throw new Error("expected a route");
  }
  return prepared.route;
}

// A mined receipt for the landed-replay reads, else null.
let replayReceipt: Record<string, unknown> | null | Error = null;

type BundleWrite = Parameters<typeof writeAsBundle>[0];

async function write(
  overrides: Partial<BundleWrite> = {}
): Promise<WriteContractResult> {
  return await writeAsBundle({
    route: await route(),
    chainId: 1,
    organizationId: "org-1",
    walletAddress: `0x${"aa".repeat(20)}`,
    rpcUrl: "https://rpc.example",
    rpcManager: {
      executeWithFailover: async (
        operation: (provider: unknown) => Promise<unknown>
      ) =>
        await operation({
          getBlockNumber: async () => 10,
          getTransactionReceipt: async () => {
            h.receiptsInSession += h.inSession ? 1 : 0;
            if (replayReceipt instanceof Error) {
              throw replayReceipt;
            }
            return replayReceipt;
          },
        }),
    } as never,
    traceExecuted: async () => undefined,
    txContext: {} as never,
    contractAddress: `0x${"cc".repeat(20)}`,
    parsedAbi: ABI,
    abiFunction: "kick",
    functionKey: "kick",
    args: [],
    gas: {},
    ...overrides,
  });
}

// A bundle that landed and succeeded at block 12.
const landed = (hash: string) => ({
  kind: "included",
  gasLimit: BigInt(60_000),
  mined: {
    hash,
    blockNumber: 12,
    succeeded: true,
    gasUnits: BigInt(40_000),
    feeWei: BigInt(40_000) * BigInt(11),
  },
  report: REPORT,
});

const signals = (output: WriteContractResult) =>
  signalsOfStep("web3/write-contract", output);

describe("writeAsBundle", () => {
  it("while an operator pauses bundle sends, ends like a waiting run (Skipped, its own reason), nothing sent, counted refused", async () => {
    h.switchesOff.add("bundle_send");
    const result = await write();
    expect(result).toEqual({
      success: true,
      route: "waiting",
      included: false,
      paused: true,
    });
    expect(h.sessions).toBe(0);
    expect(h.send).not.toHaveBeenCalled();
    expect(h.sends).toEqual([[1, "refused"]]);
    // No failure: the run ends Skipped with the paused reason and code, and the value is released.
    const runSignals = signals(result);
    expect(runSignals).toMatchObject({ waiting: true, paused: true });
    expect(runOutcomeOf(runSignals)).toBe("skipped");
    expect(runOutcomeCode("skipped", runSignals)).toBe("bundle-paused");
    expect(runOutcomeReason("skipped", runSignals)).toBe(
      "Skipped: KeeperHub had paused bundle sends, so the bundle step sent no transaction and paid no gas. Runs send again once KeeperHub turns bundle sends back on."
    );
    expect(
      skipReasonOf({
        status: "skipped",
        errorCode: "bundle-paused",
        error: RUN_OUTCOME_REASON.paused,
      })
    ).toBe(SKIP_REASON.bundlePaused);
    expect(
      skippedMetricReason("bundle-paused", RUN_OUTCOME_REASON.paused)
    ).toBe("bundle_paused");
    expect(bundleReservationEnd(result)).toBe("release");
    expect(waitingStepLabel(result)).toBe("Bundles paused");
    expect(waitingStepSentence(result)).toBe(
      "KeeperHub had paused bundle sends, so this step sent no transaction and paid no gas. Runs send again once KeeperHub turns bundle sends back on."
    );
  });

  it("documents the paused output for API and MCP callers", () => {
    const descriptionOf = (
      fields: { field: string; description: string }[],
      name: string
    ) => fields.find((entry) => entry.field === name)?.description ?? "";
    expect(descriptionOf(bundleOutputFields(), "paused")).toContain(
      "true when KeeperHub had paused bundle sends"
    );
    expect(descriptionOf(sendRouteOutputFields(), "route")).toContain(
      "KeeperHub had paused bundle sends, with paused true"
    );
    expect(descriptionOf(sendRouteOutputFields(), "included")).toContain(
      "(a paused one included)"
    );
    expect(descriptionOf(bundleOutputFields(), "switchUnread")).toContain(
      "skipReason bundle-switch-unread), billed like any run"
    );
    expect(descriptionOf(sendRouteOutputFields(), "route")).toContain(
      "with switchUnread true"
    );
  });

  it("checks the pause again inside the session, after the wallet wait, before anything is signed", async () => {
    h.pauseInSession = true;
    const result = await write();
    expect(result).toEqual({
      success: true,
      route: "waiting",
      included: false,
      paused: true,
    });
    expect(h.sessions).toBe(1);
    expect(h.send).not.toHaveBeenCalled();
    expect(h.signs).toBe(0);
    expect(h.sends).toEqual([[1, "refused"]]);
  });

  it("reads the halt inside the session, after the wallet wait: nothing signed", async () => {
    mockOrgHalt.mockReturnValueOnce({
      success: false,
      error: "halted",
      errorClass: "user",
      broadcastAttempted: false,
    });
    const result = await write();
    expect(result).toMatchObject({
      success: false,
      error: "halted",
      broadcastAttempted: false,
    });
    expect(h.sessions).toBe(1);
    expect(h.send).not.toHaveBeenCalled();
    expect(h.signs).toBe(0);
  });

  it("when the switch could not be read yet, sends nothing too, but with its own code: billed, not paused", async () => {
    h.switchesUnread.add("bundle_send");
    const result = await write();
    expect(result).toEqual({
      success: true,
      route: "waiting",
      included: false,
      switchUnread: true,
    });
    expect(h.sessions).toBe(0);
    expect(h.send).not.toHaveBeenCalled();
    const runSignals = signals(result);
    expect(runSignals).toMatchObject({ waiting: true, switchUnread: true });
    expect(runSignals.paused).toBeUndefined();
    expect(runOutcomeOf(runSignals)).toBe("skipped");
    expect(runOutcomeCode("skipped", runSignals)).toBe("bundle-switch-unread");
    expect(runOutcomeReason("skipped", runSignals)).toBe(
      "Skipped: KeeperHub could not check whether bundle sends are on, so the bundle step sent no transaction and paid no gas. Run it again; scheduled runs try again on their own."
    );
    expect(
      skipReasonOf({
        status: "skipped",
        errorCode: "bundle-switch-unread",
        error: RUN_OUTCOME_REASON.switchUnread,
      })
    ).toBe(SKIP_REASON.bundleSwitchUnread);
    expect(
      skippedMetricReason(
        "bundle-switch-unread",
        RUN_OUTCOME_REASON.switchUnread
      )
    ).toBe("bundle_switch_unread");
    expect(bundleReservationEnd(result)).toBe("release");
    expect(waitingStepLabel(result)).toBe("Not sent");
    expect(waitingStepTitle(result)).toBe(
      "Not sent: KeeperHub could not check whether bundle sends are on, so this step sent no transaction and paid no gas. Run it again; scheduled runs try again on their own."
    );
  });

  it("a run with an unread-switch step and an operator-paused one keeps the unread code, so it is not free", () => {
    const merged = mergeSignals(
      signals({
        success: true,
        route: "waiting",
        included: false,
        paused: true,
      }),
      signals({
        success: true,
        route: "waiting",
        included: false,
        switchUnread: true,
      })
    );
    // Not the paused code, so never free (switch-off-billing reads the paused code only).
    expect(runOutcomeCode("skipped", merged)).toBe("bundle-switch-unread");
  });

  it("a Not before wait keeps its own code and label next to a paused step", () => {
    const waiting = signals({
      success: true,
      route: "waiting",
      included: false,
    });
    expect(waiting.paused).toBeUndefined();
    expect(runOutcomeCode("skipped", waiting)).toBe("bundle-waiting");
    expect(waitingStepLabel({ route: "waiting" })).toBe("Waiting");
  });

  it("refuses an organization at its hourly bundle limit before the wallet: a user error", async () => {
    vi.stubEnv("BUNDLE_SEND_ORG_HOURLY_LIMIT", "5");
    h.sentThisHour = 5;
    const result = await write();
    expect(result).toEqual({
      success: false,
      error:
        'This step is set to Send as: Bundle (sendMode: "bundle"), but this organization made 5 bundle sends in the last hour (each run of a bundle step that sends counts once, whatever its number of blocks), and the limit is 5 an hour, so nothing was sent. Later runs send again once the hour\'s count is under 5, or set Send as to Normal transaction (sendMode: "transaction").',
      errorClass: ExecutionErrorType.USER,
      broadcastAttempted: false,
    });
    // An estimated count says so.
    h.sentThisHour = 7;
    h.sentEstimated = true;
    const estimated = await write();
    expect(!estimated.success && estimated.error).toContain(
      "this organization made about 7 bundle sends in the last hour"
    );
    h.sentEstimated = false;
    // One send reads in the singular.
    vi.stubEnv("BUNDLE_SEND_ORG_HOURLY_LIMIT", "1");
    h.sentThisHour = 1;
    const single = await write();
    expect(!single.success && single.error).toContain(
      "this organization made 1 bundle send in the last hour"
    );
    vi.stubEnv("BUNDLE_SEND_ORG_HOURLY_LIMIT", "5");
    expect(h.sessions).toBe(0);
    h.sentThisHour = 4;
    h.send.mockResolvedValue({
      kind: "not-included",
      reason: "not-included",
      report: REPORT,
    });
    await write();
    expect(h.sessions).toBe(1);
  });

  it("checks the hourly limit again inside the session: sends that filled the hour while it waited refuse it, nothing signed", async () => {
    vi.stubEnv("BUNDLE_SEND_ORG_HOURLY_LIMIT", "5");
    h.sentThisHour = 4;
    h.sentInSession = 5;
    const result = await write();
    expect(result).toMatchObject({
      success: false,
      errorClass: ExecutionErrorType.USER,
      broadcastAttempted: false,
    });
    expect(!result.success && result.error).toContain(
      "this organization made 5 bundle sends in the last hour"
    );
    expect(h.sessions).toBe(1);
    expect(h.send).not.toHaveBeenCalled();
    expect(h.signs).toBe(0);
  });

  it("sends on when the hour's count cannot be read", async () => {
    h.sentThisHour = new Error("db down");
    h.send.mockResolvedValue({
      kind: "not-included",
      reason: "not-included",
      report: REPORT,
    });
    await write();
    expect(h.sessions).toBe(1);
    expect(logSystemError).toHaveBeenCalled();
  });

  it("a replay still returns its result while paused or over the limit", async () => {
    h.switchesOff.add("bundle_send");
    h.sentThisHour = 10_000;
    h.inFlight.mockResolvedValue({
      kind: "replay",
      nonce: 7,
      missed: "no-longer-needed",
    });
    expect(await write()).toMatchObject({
      success: true,
      included: false,
      notIncludedReason: "no-longer-needed",
    });
    expect(h.sends).toEqual([[1, "not_landed"]]);
  });

  it("skips without the wallet lock while another run's bundle may land", async () => {
    h.inFlight.mockResolvedValue({ kind: "other", untilBlock: 15 });
    const result = await write();
    expect(result).toEqual({
      success: true,
      route: "skipped-in-flight",
      included: false,
      inFlightUntilBlock: 15,
    });
    expect(h.sessions).toBe(0);
    expect(h.send).not.toHaveBeenCalled();
    expect(signals(result)).toEqual({
      bundleSent: false,
      skippedInFlight: true,
      notIncluded: false,
      waiting: false,
    });
    expect(h.inFlight).toHaveBeenCalledWith(
      expect.objectContaining({
        workflowId: "wf-1",
        chainId: 1,
        walletAddress: `0x${"aa".repeat(20)}`,
        step: { executionId: "exec-1", nodeId: "write-1" },
      })
    );
  });

  it("matches its own earlier send by its loop-back pass too", async () => {
    h.inFlight.mockResolvedValue({ kind: "other", untilBlock: 15 });
    const second = await prepare({ context: { loopPass: 2 } });
    if (!second.ok) {
      throw new Error("expected a route");
    }
    await write({ route: second.route });
    expect(h.inFlight).toHaveBeenCalledWith(
      expect.objectContaining({
        step: { executionId: "exec-1", nodeId: "write-1", loopPass: 2 },
      })
    );
  });

  it("checks again under the lock: a row recorded while it waited skips it before signing", async () => {
    h.inFlight
      .mockResolvedValueOnce({ kind: "none" })
      .mockResolvedValueOnce({ kind: "other", untilBlock: 12 });
    const result = await write();
    expect(result).toMatchObject({ route: "skipped-in-flight" });
    expect(h.sessions).toBe(1);
    expect(h.send).not.toHaveBeenCalled();
  });

  it("a replay of this step while its bundle may land never signs again: not-checked, not skipped", async () => {
    h.inFlight.mockResolvedValue({ kind: "replay" });
    const result = await write();
    expect(result).toEqual({
      success: true,
      route: "bundle",
      included: false,
      notIncludedReason: "not-checked",
    });
    expect(h.send).not.toHaveBeenCalled();
    expect(signals(result)).toEqual({
      bundleSent: true,
      skippedInFlight: false,
      notIncluded: true,
      waiting: false,
    });
  });

  it("a replay of a step whose bundle landed returns the landing, signs nothing and keeps its own value charge", async () => {
    replayReceipt = {
      blockNumber: 50,
      status: 1,
      gasUsed: BigInt(40_000),
      gasPrice: BigInt(11),
    };
    h.inFlight.mockResolvedValue({
      kind: "replay",
      nonce: 7,
      landedHash: "0xab",
    });
    const result = await write();
    expect(result).toMatchObject({
      success: true,
      route: "bundle",
      included: true,
      includedBlock: 50,
      transactionHash: "0xab",
    });
    expect(result).not.toHaveProperty("targetBlocks");
    expect(h.send).not.toHaveBeenCalled();
    expect(h.sessions).toBe(0);
    expect(bundleReservationEnd(result)).toBe("settle");
  });

  it("a replay of a confirmed bundle transaction that reverted keeps the paid gas and the builder text", async () => {
    replayReceipt = {
      blockNumber: 50,
      status: 0,
      gasUsed: BigInt(40_000),
      gasPrice: BigInt(11),
    };
    h.inFlight.mockResolvedValue({
      kind: "replay",
      nonce: 7,
      landedHash: "0xab",
    });
    const result = await write();
    expect(result).toMatchObject({
      success: false,
      gasUsed: "440000",
      gasUsedUnits: "40000",
    });
    expect(!result.success && result.error).toMatch(
      /^The bundle's transaction \(0xab\) was mined in block 50 and reverted: a block builder broke the bundle rules/
    );
    expect(h.send).not.toHaveBeenCalled();
  });

  it("finds a landed replay under the lock too (reconcile confirmed it), and reads its receipt after the lock", async () => {
    replayReceipt = {
      blockNumber: 50,
      status: 1,
      gasUsed: BigInt(40_000),
      gasPrice: BigInt(11),
    };
    h.inFlight
      .mockResolvedValueOnce({ kind: "none" })
      .mockResolvedValueOnce({ kind: "replay", nonce: 7, landedHash: "0xab" });
    expect(await write()).toMatchObject({
      included: true,
      transactionHash: "0xab",
    });
    expect(h.send).not.toHaveBeenCalled();
    expect(h.sessions).toBe(1);
    expect(logInfo).toHaveBeenCalledWith(
      "[Bundle] Replay of a step that already sent its bundle",
      expect.objectContaining({ workflow_id: "wf-1" })
    );
  });

  it("finds a replay whose public copy went out under the lock, and reads its receipt after the lock", async () => {
    replayReceipt = {
      blockNumber: 50,
      status: 1,
      gasUsed: BigInt(40_000),
      gasPrice: BigInt(11),
    };
    h.inFlight
      .mockResolvedValueOnce({ kind: "none" })
      .mockResolvedValueOnce({ kind: "replay", nonce: 7, publicHash: "0xcd" });
    expect(await write()).toMatchObject({
      included: true,
      transactionHash: "0xcd",
    });
    expect(h.sessions).toBe(1);
    expect(h.receiptsInSession).toBe(0);
    expect(h.send).not.toHaveBeenCalled();
  });

  it("a replay of a decided miss returns that miss, signs nothing and holds its value", async () => {
    h.inFlight.mockResolvedValue({
      kind: "replay",
      nonce: 7,
      missed: "no-longer-needed",
    });
    const result = await write();
    expect(result).toEqual({
      success: true,
      route: "bundle",
      included: false,
      notIncludedReason: "no-longer-needed",
    });
    expect(h.send).not.toHaveBeenCalled();
    expect(h.sessions).toBe(0);
    expect(bundleReservationEnd(result)).toBe("hold");
  });

  it("a replay of a bundle no builder accepted fails again as it did, signing nothing", async () => {
    h.inFlight.mockResolvedValue({
      kind: "replay",
      nonce: 7,
      missed: "no-builder-accepted",
    });
    const result = await write();
    expect(result).toMatchObject({
      success: false,
      errorClass: ExecutionErrorType.EXTERNAL,
      route: "bundle",
      included: false,
      broadcastAttempted: true,
    });
    const error = result.success ? "" : result.error;
    expect(error).toBe(
      "No block builder accepted the bundle, so it is not expected to be included. This step ran again after a crash and sent nothing new; the first attempt's builder answers are not kept."
    );
    expect(error).not.toContain("builders output");
    expect(h.send).not.toHaveBeenCalled();
    // Each builder that answered still read the signed bytes: the value is held.
    expect(bundleReservationEnd(result)).toBe("hold");
  });

  it("a replay links its own reservation to the replayed row's nonce, so the cap counts it once", async () => {
    h.inFlight.mockResolvedValue({
      kind: "replay",
      nonce: 7,
      missed: "not-picked",
    });
    const valueLease = {
      at: async () => ({ allowed: true as const, reservationId: "res-2" }),
    };
    await write({ route: { ...(await route()), valueLease } });
    expect(h.links).toEqual([
      [
        "res-2",
        { chainId: 1, walletAddress: `0x${"aa".repeat(20)}`, nonce: 7 },
      ],
    ]);
  });

  it("hands the send its lease as is; a reused reservation is never re-linked by a replay", async () => {
    h.send.mockResolvedValue({
      kind: "not-included",
      reason: "not-picked",
      report: REPORT,
    });
    const valueLease = {
      reusedAt: {
        chainId: 1,
        walletAddress: `0x${"aa".repeat(20)}`,
        nonce: 7,
      },
      at: async () => ({ allowed: true as const, reservationId: "res-fresh" }),
    };
    await write({ route: { ...(await route()), valueLease } });
    const sent = h.send.mock.calls[0][0] as { valueLease?: unknown };
    // One adapter: the send asks the lease itself at the signing key.
    expect(sent.valueLease).toBe(valueLease);

    h.inFlight.mockResolvedValue({
      kind: "replay",
      nonce: 9,
      missed: "not-picked",
    });
    await write({ route: { ...(await route()), valueLease } });
    expect(h.links).toEqual([]);
  });

  it("a replay with no reservation (no value) links nothing", async () => {
    h.inFlight.mockResolvedValue({ kind: "replay", nonce: 7 });
    await write();
    expect(h.links).toEqual([]);
  });

  it("a landed replay whose receipt cannot be read is not-checked (the sweep settles the run)", async () => {
    replayReceipt = new Error("rpc down");
    h.inFlight.mockResolvedValue({
      kind: "replay",
      nonce: 7,
      landedHash: "0xab",
    });
    expect(await write()).toEqual({
      success: true,
      route: "bundle",
      included: false,
      notIncludedReason: "not-checked",
    });
  });

  it("a failed row write is logged as a system database error, nothing sent", async () => {
    h.send.mockRejectedValueOnce(new BundleRecordError("db down"));
    const result = await write();
    expect(result).toMatchObject({
      success: false,
      broadcastAttempted: false,
      errorClass: ExecutionErrorType.SYSTEM,
    });
    expect(logSystemError).toHaveBeenCalledWith(
      "database",
      expect.any(String),
      expect.anything(),
      expect.anything()
    );
  });

  describe("with a max fee cap below the next base fee", () => {
    const CAP = { maxFeeOverride: BigInt(1e9) };
    const CAP_ERROR =
      "Max fee 1 gwei is below the next block's base fee of 2 gwei, so the transaction could not be included. Raise the max fee or leave it empty.";
    beforeEach(() => {
      h.capError = CAP_ERROR;
    });

    it("a replay of a landed step still returns the landing", async () => {
      replayReceipt = {
        blockNumber: 50,
        status: 1,
        gasUsed: BigInt(40_000),
        gasPrice: BigInt(11),
      };
      h.inFlight.mockResolvedValue({
        kind: "replay",
        nonce: 7,
        landedHash: "0xab",
      });
      const result = await write({ gas: CAP });
      expect(result).toMatchObject({
        success: true,
        route: "bundle",
        included: true,
        transactionHash: "0xab",
      });
      expect(h.send).not.toHaveBeenCalled();
    });

    it("another run's bundle in flight still ends skipped in flight", async () => {
      h.inFlight.mockResolvedValue({ kind: "other", untilBlock: 15 });
      const result = await write({ gas: CAP });
      expect(result).toEqual({
        success: true,
        route: "skipped-in-flight",
        included: false,
        inFlightUntilBlock: 15,
      });
    });

    it("with nothing in flight fails as an external error, before the gas check and the lock", async () => {
      h.affordable = false;
      const result = await write({ gas: CAP });
      expect(result).toEqual({
        success: false,
        error: CAP_ERROR,
        errorClass: ExecutionErrorType.EXTERNAL,
      });
      expect(h.capChecks).toBe(1);
      expect(h.sessions).toBe(0);
      expect(h.send).not.toHaveBeenCalled();
    });

    it("leaves the check out without a cap", async () => {
      h.send.mockResolvedValue(landed("0xcd"));
      const result = await write();
      expect(result).toMatchObject({ success: true, included: true });
      expect(h.capChecks).toBe(0);
    });
  });

  it("checks gas before taking the lock", async () => {
    h.affordable = false;
    const result = await write();
    expect(result).toMatchObject({ success: false });
    expect(h.sessions).toBe(0);
  });

  it("not included: success with the reason and no transactionHash", async () => {
    h.send.mockResolvedValue({
      kind: "not-included",
      reason: "no-longer-needed",
      report: REPORT,
    });
    const result = await write();
    expect(result).toEqual({
      success: true,
      route: "bundle",
      included: false,
      notIncludedReason: "no-longer-needed",
      ...REPORT,
    });
    expect(result).not.toHaveProperty("transactionHash");
    expect(signals(result)).toEqual({
      bundleSent: true,
      skippedInFlight: false,
      notIncluded: true,
      waiting: false,
    });
  });

  it("included: the mined hash, fee and block", async () => {
    const hash = `0x${"ab".repeat(32)}`;
    h.send.mockResolvedValue({
      kind: "included",
      gasLimit: BigInt(60_000),
      mined: {
        hash,
        blockNumber: 12,
        succeeded: true,
        gasUnits: BigInt(40_000),
        feeWei: BigInt(40_000) * BigInt(11),
      },
      report: REPORT,
    });
    const result = await write();
    expect(result).toMatchObject({
      success: true,
      route: "bundle",
      included: true,
      includedBlock: 12,
      transactionHash: hash,
      chainId: 1,
      transactionLink: `https://scan.example/tx/${hash}`,
      gasUsed: "440000",
      gasUsedUnits: "40000",
      effectiveGasPrice: "11",
      ...REPORT,
    });
    expect(signals(result)).toEqual({
      bundleSent: true,
      skippedInFlight: false,
      notIncluded: false,
      waiting: false,
    });
  });

  it("included: traces the landed call once and returns it as executedCall", async () => {
    const hash = `0x${"ab".repeat(32)}`;
    h.send.mockResolvedValue(landed(hash));
    const call = { functionName: "kick", args: [] } as never;
    const traceExecuted = vi.fn(async () => call);
    const result = await write({ traceExecuted });
    expect(traceExecuted).toHaveBeenCalledTimes(1);
    expect(traceExecuted).toHaveBeenCalledWith(hash, {
      target: `0x${"cc".repeat(20)}`,
      abi: ABI,
      functionName: "kick",
    });
    expect(result).toMatchObject({ success: true, executedCall: call });
  });

  it("included: a trace that finds nothing leaves executedCall out, still a success", async () => {
    h.send.mockResolvedValue(landed(`0x${"ab".repeat(32)}`));
    const traceExecuted = vi.fn(async () => undefined);
    const result = await write({ traceExecuted });
    expect(traceExecuted).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(true);
    expect((result as { executedCall?: unknown }).executedCall).toBeUndefined();
  });

  it("no builder accepted: an external error that failOnError=false may soften", async () => {
    h.send.mockResolvedValue({ kind: "no-builder-accepted", report: REPORT });
    const result = await write();
    expect(result).toMatchObject({
      success: false,
      errorClass: ExecutionErrorType.EXTERNAL,
      route: "bundle",
      included: false,
      broadcastAttempted: true,
      ...REPORT,
    });
    expect(!result.success && result.error).toContain(
      "not expected to be included"
    );
    expect(!result.success && result.error).toContain("builders output");
    const softened = applyFailOnError(result, false);
    expect(softened).toMatchObject({
      success: true,
      route: "bundle",
      included: false,
      builders: REPORT.builders,
    });
    expect(softened).not.toHaveProperty("notIncludedReason");
  });

  it("used elsewhere is a user error naming a send from outside KeeperHub", async () => {
    h.send.mockResolvedValue({ kind: "used-elsewhere", report: REPORT });
    const result = await write();
    expect(result).toMatchObject({
      success: false,
      errorClass: ExecutionErrorType.USER,
      broadcastAttempted: true,
    });
    expect(!result.success && result.error).toContain("outside KeeperHub");
    expect(!result.success && result.error).not.toContain("no other workflow");
    expect(result).not.toHaveProperty("transactionHash");
  });

  it("an error before sending is pre-broadcast with no class; one after sending is not-checked", async () => {
    h.send.mockRejectedValueOnce(new Error("estimate failed"));
    const before = await write();
    expect(before).toMatchObject({ success: false, broadcastAttempted: false });
    expect(before).not.toHaveProperty("errorClass");

    h.send.mockImplementationOnce(
      async (input: { progress: { sent: boolean; report?: unknown } }) => {
        input.progress.sent = true;
        input.progress.report = REPORT;
        throw new Error("socket hang up");
      }
    );
    const after = await write();
    expect(after).toEqual({
      success: true,
      route: "bundle",
      included: false,
      notIncludedReason: "not-checked",
      ...REPORT,
    });
    // It was sent: its value stays charged.
    expect(bundleReservationEnd(after)).toBe("settle");
    expect(logSystemError).toHaveBeenCalled();
  });

  it("a signing failure says so and is not logged as a network error", async () => {
    h.send.mockRejectedValueOnce(new BundleSigningError("turnkey timeout"));
    const result = await write();
    expect(result).toMatchObject({ success: false, broadcastAttempted: false });
    expect(!result.success && result.error).toContain(
      "Signing the bundle failed"
    );
    expect(logSystemError).toHaveBeenCalledWith(
      "external_service",
      expect.any(String),
      expect.anything(),
      expect.anything()
    );
  });

  it("maps a timing error's Simulate at advice to one bundle message", async () => {
    h.send.mockRejectedValueOnce(
      new Error(
        'Next-block simulation: the RPC\'s latest block is 99s old. On a fork or test node, set "Simulate at" back to "Latest block".'
      )
    );
    const result = await write();
    expect(!result.success && result.error).toContain(
      "target blocks' times could not be predicted"
    );
    expect(!result.success && result.error).not.toContain("Simulate at");
  });

  it("a pre-send refusal from the send keeps its class and sends nothing", async () => {
    h.send.mockResolvedValue({
      kind: "refused",
      error: "A bundle needs a priority fee (tip) above 0",
      errorClass: ExecutionErrorType.USER,
      report: {},
    });
    expect(await write()).toEqual({
      success: false,
      error: "A bundle needs a priority fee (tip) above 0",
      errorClass: ExecutionErrorType.USER,
      broadcastAttempted: false,
    });
  });

  it("encodes the call for the send and passes the step's node", async () => {
    h.send.mockResolvedValue({
      kind: "not-included",
      reason: "not-picked",
      report: REPORT,
    });
    await write();
    const sent = h.send.mock.calls[0][0] as {
      call: { data: string };
      node: unknown;
      blocks: number;
      workflowId: string;
    };
    expect(sent.call.data).toBe(
      new ethers.Interface(ABI).encodeFunctionData("kick", [])
    );
    expect(sent.node).toEqual({ id: "write-1", name: "Kick" });
    expect(sent.blocks).toBe(3);
    expect(sent.workflowId).toBe("wf-1");
  });

  it("passes the block that triggered the run to the send", async () => {
    h.send.mockResolvedValue({
      kind: "not-included",
      reason: "not-picked",
      report: REPORT,
    });
    const triggerBlock = { chainId: 1, number: 9 };
    await write({ triggerBlock });
    expect(h.send.mock.calls[0][0]).toMatchObject({ triggerBlock });
  });
});

describe("Bundle and public and the public fallback in Write Contract", () => {
  const PUBLIC_HASH = `0x${"bb".repeat(32)}`;
  const COPY = { hash: PUBLIC_HASH, sentAtBlock: 10, accepted: true };

  async function publicRoute(): Promise<BundleRoute> {
    const prepared = await prepare({
      config: { sendMode: "bundle-and-public", bundleFallback: "public" },
    });
    if (!prepared.ok) {
      throw new Error("expected a route");
    }
    return prepared.route;
  }

  it("reads the mode from the config and keeps the fallback setting", async () => {
    const prepared = await prepare({
      config: { sendMode: "bundle", bundleFallback: "public" },
    });
    expect(prepared.ok && prepared.route).toMatchObject({
      mode: "bundle",
      settings: { fallback: "public" },
    });
    expect(await publicRoute()).toMatchObject({ mode: "bundle-and-public" });
  });

  it("names Bundle and public in its refusals", async () => {
    vi.stubEnv("BUNDLE_SEND_ROLLOUT", "orgs:org-2");
    const prepared = await prepare({
      config: { sendMode: "bundle-and-public" },
    });
    expect(!prepared.ok && prepared.failure.error).toBe(
      'This step is set to Send as: Bundle and public (sendMode: "bundle-and-public"), but bundles are not enabled for this organization. Set Send as to Normal transaction (sendMode: "transaction").'
    );
  });

  it("hands the mode and the fallback to the send", async () => {
    h.send.mockResolvedValue({
      kind: "not-included",
      reason: "not-picked",
      report: REPORT,
    });
    await write({ route: await publicRoute() });
    expect(h.send).toHaveBeenCalledWith(
      expect.objectContaining({
        sendMode: "bundle-and-public",
        fallback: "public",
      })
    );
  });

  it("routes every outcome by the mode", async () => {
    h.send.mockResolvedValue({
      kind: "not-included",
      reason: "not-picked",
      report: REPORT,
    });
    const result = await write({ route: await publicRoute() });
    expect(result).toMatchObject({
      success: true,
      route: "bundle-and-public",
      included: false,
      notIncludedReason: "not-picked",
    });
    expect(signals(result).bundleSent).toBe(true);
    h.send.mockResolvedValue(landed(`0x${"ab".repeat(32)}`));
    expect(await write({ route: await publicRoute() })).toMatchObject({
      route: "bundle-and-public",
      included: true,
    });
  });

  it("a copy out and not mined: success, not included, pending, with its hash and no reason", async () => {
    h.send.mockResolvedValue({
      kind: "public-pending",
      hash: PUBLIC_HASH,
      report: { ...REPORT, publicCopy: { ...COPY, accepted: null } },
    });
    const result = await write({ route: await publicRoute() });
    expect(result).toEqual({
      success: true,
      route: "bundle-and-public",
      included: false,
      pending: true,
      transactionHash: PUBLIC_HASH,
      chainId: 1,
      transactionLink: `https://scan.example/tx/${PUBLIC_HASH}`,
      ...REPORT,
      publicCopy: { ...COPY, accepted: null },
    });
    expect(result).not.toHaveProperty("notIncludedReason");
    // Never shown as Not included; the reservation keeps its charge.
    expect(signals(result)).toMatchObject({
      bundleSent: true,
      notIncluded: false,
    });
    expect(bundleReservationEnd(result)).toBe("settle");
  });

  it("a paid revert: an error with the gas paid, in the native token and units", async () => {
    h.send.mockResolvedValue({
      kind: "included",
      gasLimit: BigInt(60_000),
      mined: {
        hash: PUBLIC_HASH,
        blockNumber: 12,
        succeeded: false,
        gasUnits: BigInt(30_000),
        feeWei: BigInt(30_000) * BigInt(2e9),
      },
      report: { ...REPORT, publicCopy: COPY },
      paidRevert: { publicCopy: true, lostRace: false },
    });
    const result = await write({ route: await publicRoute() });
    expect(result).toMatchObject({
      success: false,
      route: "bundle-and-public",
      included: true,
      transactionHash: PUBLIC_HASH,
      gasUsed: "60000000000000",
      gasUsedUnits: "30000",
      broadcastAttempted: true,
    });
    expect(!result.success && result.error).toContain("reverted on-chain");
    expect(!result.success && result.error).toContain(
      "The public copy was mined and reverted, so the wallet paid its gas: 0.00006 ETH (30,000 gas units)."
    );
    expect(bundleReservationEnd(result)).toBe("release");
  });

  it("a lost race says another transaction made the call first", async () => {
    h.send.mockResolvedValue({
      kind: "included",
      gasLimit: BigInt(60_000),
      mined: {
        hash: PUBLIC_HASH,
        blockNumber: 21_400_422,
        succeeded: false,
        gasUnits: BigInt(30_000),
        feeWei: BigInt(30_000) * BigInt(2e9),
      },
      report: { ...REPORT, publicCopy: COPY },
      paidRevert: { publicCopy: true, lostRace: true },
    });
    const result = await write({ route: await publicRoute() });
    expect(!result.success && result.error).toMatch(
      new RegExp(
        `^Most likely another transaction made the call first: your public copy \\(${PUBLIC_HASH}\\) was mined in block 21400422 and reverted \\(.+\\), and the wallet paid its gas: 0\\.00006 ETH \\(30,000 gas units\\)\\.$`
      )
    );
  });

  it("a copy mined out of gas says so, never that another transaction made the call first", async () => {
    h.send.mockResolvedValue({
      kind: "included",
      gasLimit: BigInt(60_000),
      mined: {
        hash: PUBLIC_HASH,
        blockNumber: 12,
        succeeded: false,
        gasUnits: BigInt(60_000),
        feeWei: BigInt(60_000) * BigInt(2e9),
      },
      report: { ...REPORT, publicCopy: COPY },
      // lostRace reads a copy that used all its gas as out of gas.
      paidRevert: { publicCopy: true, lostRace: false },
    });
    const result = await write({ route: await publicRoute() });
    expect(!result.success && result.error).toContain(
      "used all 60000 gas, likely out of gas"
    );
    expect(!result.success && result.error).not.toContain(
      "another transaction made the call first"
    );
  });

  it("a bundle transaction a builder included although it reverts says so and keeps the gas the wallet paid", async () => {
    h.send.mockResolvedValue({
      kind: "included",
      gasLimit: BigInt(60_000),
      mined: {
        hash: PUBLIC_HASH,
        blockNumber: 21_400_422,
        succeeded: false,
        gasUnits: BigInt(30_000),
        feeWei: BigInt(30_000) * BigInt(2e9),
      },
      report: REPORT,
      paidRevert: { publicCopy: false, lostRace: false },
    });
    const result = await write();
    expect(result).toMatchObject({
      success: false,
      included: true,
      gasUsed: "60000000000000",
      gasUsedUnits: "30000",
      broadcastAttempted: true,
    });
    expect(!result.success && result.error).toMatch(
      new RegExp(
        `^The bundle's transaction \\(${PUBLIC_HASH}\\) was mined in block 21400422 and reverted: a block builder broke the bundle rules by including it, or the signed transaction was passed on and mined outside the bundle\\. .+\\. The wallet paid its gas: 0\\.00006 ETH \\(30,000 gas units\\)\\.$`
      )
    );
    expect(!result.success && result.error).not.toContain("public copy");
    // An unread fee names the gas units alone, never "gas units in gas".
    h.send.mockResolvedValue({
      kind: "included",
      gasLimit: BigInt(60_000),
      mined: {
        hash: PUBLIC_HASH,
        blockNumber: 21_400_422,
        succeeded: false,
        gasUnits: BigInt(30_000),
        feeWei: null,
      },
      report: REPORT,
      paidRevert: { publicCopy: false, lostRace: false },
    });
    const unread = await write();
    expect(!unread.success && unread.error).toMatch(
      /The wallet paid its gas: 30,000 gas units\.$/
    );
    expect(unread).not.toHaveProperty("gasUsed");
    // Still an error: it counts toward failure alerts.
    expect(bundleReservationEnd(result)).toBe("release");
  });

  it("a refused fallback is an external error that holds the value and names no reason", async () => {
    h.send.mockResolvedValue({
      kind: "fallback-refused",
      report: {
        ...REPORT,
        fallbackSent: false,
        fallbackNotSentReason: "refused",
        publicCopy: { ...COPY, accepted: false },
      },
    });
    const result = await write();
    expect(result).toMatchObject({
      success: false,
      errorClass: ExecutionErrorType.EXTERNAL,
      route: "bundle",
      included: false,
      broadcastAttempted: true,
      fallbackSent: false,
      fallbackNotSentReason: "refused",
    });
    expect(!result.success && result.error).toBe(
      "No public RPC could be reached or every RPC rejected it, so the fallback copy was not sent; nothing was mined and the wallet is free again. Check the network's RPC and the wallet's balance."
    );
    expect(bundleReservationEnd(result)).toBe("hold");
    // failOnError=false keeps the fallback outputs.
    expect(applyFailOnError(result, false)).toMatchObject({
      success: true,
      fallbackSent: false,
      fallbackNotSentReason: "refused",
      publicCopy: { accepted: false },
    });
  });

  it("Bundle and public, no builder accepted and no copy sent: says the copy was not sent either", async () => {
    h.send.mockResolvedValue({
      kind: "no-builder-accepted",
      report: {
        ...REPORT,
        publicCopy: {
          hash: PUBLIC_HASH,
          accepted: false,
          error: "no public RPC could be reached or every RPC rejected it",
        },
      },
    });
    const result = await write({ route: await publicRoute() });
    expect(result).toMatchObject({
      success: false,
      errorClass: ExecutionErrorType.EXTERNAL,
      route: "bundle-and-public",
    });
    expect(!result.success && result.error).toBe(
      "No block builder accepted the bundle, and its public copy was not sent (see publicCopy.error), so it is not expected to be included. See this step's builders output for each builder's answer."
    );
    // Plain Bundle keeps its words.
    h.send.mockResolvedValue({ kind: "no-builder-accepted", report: REPORT });
    const plain = await write();
    expect(!plain.success && plain.error).toBe(
      "No block builder accepted the bundle, so it is not expected to be included. See this step's builders output for each builder's answer."
    );
  });

  it("a fallback not sent keeps the miss and says why", async () => {
    h.send.mockResolvedValue({
      kind: "not-included",
      reason: "not-picked",
      report: {
        ...REPORT,
        fallbackSent: false,
        fallbackNotSentReason: "window-ending",
      },
    });
    const result = await write();
    expect(result).toMatchObject({
      success: true,
      route: "bundle",
      notIncludedReason: "not-picked",
      fallbackSent: false,
      fallbackNotSentReason: "window-ending",
    });
    expect(bundleReservationEnd(result)).toBe("hold");
  });

  it("skips behind a public copy with no block to wait for, naming its hash", async () => {
    h.inFlight.mockResolvedValue({ kind: "other", publicHash: PUBLIC_HASH });
    expect(await write()).toEqual({
      success: true,
      route: "skipped-in-flight",
      included: false,
      inFlightHash: PUBLIC_HASH,
    });
  });

  it("a throw after the public copy went out is pending on its hash, never not-checked", async () => {
    h.send.mockImplementationOnce(
      async (input: { progress: { sent: boolean; report?: unknown } }) => {
        input.progress.sent = true;
        input.progress.report = {
          ...REPORT,
          publicCopy: { ...COPY, accepted: null },
        };
        throw new Error("socket hang up");
      }
    );
    const result = await write({ route: await publicRoute() });
    expect(result).toMatchObject({
      success: true,
      route: "bundle-and-public",
      included: false,
      pending: true,
      transactionHash: COPY.hash,
    });
    expect(result).not.toHaveProperty("notIncludedReason");
  });

  it("a throw after a copy that never went out stays not-checked", async () => {
    h.send.mockImplementationOnce(
      async (input: { progress: { sent: boolean; report?: unknown } }) => {
        input.progress.sent = true;
        input.progress.report = {
          ...REPORT,
          publicCopy: { ...COPY, accepted: false },
        };
        throw new Error("socket hang up");
      }
    );
    const result = await write({ route: await publicRoute() });
    expect(result).toMatchObject({ notIncludedReason: "not-checked" });
    expect(result).not.toHaveProperty("transactionHash");
  });

  it("reads the wallet's mined count for the in-flight check", async () => {
    h.inFlight.mockResolvedValue({ kind: "other", publicHash: PUBLIC_HASH });
    await write();
    const [options] = h.inFlight.mock.calls[0] as [
      { readMinedCount: () => Promise<number> },
    ];
    expect(typeof options.readMinedCount).toBe("function");
  });

  it("a replay whose public copy was mined returns the landing", async () => {
    replayReceipt = {
      blockNumber: 12,
      status: 1,
      gasUsed: BigInt(40_000),
      gasPrice: BigInt(11),
    };
    h.inFlight.mockResolvedValue({
      kind: "replay",
      nonce: 1,
      publicHash: PUBLIC_HASH,
    });
    const result = await write({ route: await publicRoute() });
    expect(result).toMatchObject({
      success: true,
      route: "bundle-and-public",
      included: true,
      transactionHash: PUBLIC_HASH,
    });
    expect(h.send).not.toHaveBeenCalled();
  });

  it("a replay whose public copy was mined and reverted is a paid revert", async () => {
    replayReceipt = {
      blockNumber: 12,
      status: 0,
      gasUsed: BigInt(40_000),
      gasPrice: BigInt(11),
    };
    h.inFlight.mockResolvedValue({
      kind: "replay",
      nonce: 1,
      publicHash: PUBLIC_HASH,
    });
    const result = await write({ route: await publicRoute() });
    expect(result).toMatchObject({ success: false, gasUsedUnits: "40000" });
    expect(!result.success && result.error).toContain("public copy");
  });

  it.each([
    [
      "the public copy (any case)",
      PUBLIC_HASH.toUpperCase().replace("0X", "0x"),
      true,
    ],
    ["another target's transaction", `0x${"cc".repeat(32)}`, false],
  ])(
    "a replay of a confirmed revert whose hash is %s keeps the paid gas, blamed accordingly",
    async (_name, landedHash, publicCopy) => {
      replayReceipt = {
        blockNumber: 12,
        status: 0,
        gasUsed: BigInt(40_000),
        gasPrice: BigInt(11),
      };
      h.inFlight.mockResolvedValue({
        kind: "replay",
        nonce: 1,
        publicHash: PUBLIC_HASH,
        landedHash,
      });
      const result = await write({ route: await publicRoute() });
      expect(result).toMatchObject({
        success: false,
        gasUsed: "440000",
        gasUsedUnits: "40000",
      });
      const error = result.success ? "" : (result.error ?? "");
      expect(error.includes("a block builder broke the bundle rules")).toBe(
        !publicCopy
      );
      expect(error.includes("public copy was mined and reverted")).toBe(
        publicCopy
      );
    }
  );

  it.each([
    ["not mined yet", null],
    ["unreadable", new Error("rpc down")],
  ])(
    "a replay whose public copy is %s is pending on its hash, never not-checked",
    async (_name, receipt) => {
      replayReceipt = receipt;
      h.inFlight.mockResolvedValue({
        kind: "replay",
        nonce: 1,
        publicHash: PUBLIC_HASH,
      });
      const result = await write({ route: await publicRoute() });
      expect(result).toMatchObject({
        success: true,
        included: false,
        pending: true,
        transactionHash: PUBLIC_HASH,
      });
      expect(result).not.toHaveProperty("notIncludedReason");
    }
  );

  it("a replay of a refused fallback fails the same way", async () => {
    h.inFlight.mockResolvedValue({
      kind: "replay",
      nonce: 1,
      missed: "fallback-refused",
    });
    const result = await write();
    expect(result).toMatchObject({
      success: false,
      errorClass: ExecutionErrorType.EXTERNAL,
      route: "bundle",
      fallbackSent: false,
    });
    expect(h.send).not.toHaveBeenCalled();
  });
});

describe("bundleReservationEnd (value cap)", () => {
  const notIncluded = (reason: string): WriteContractResult => ({
    success: true,
    route: "bundle",
    included: false,
    notIncludedReason: reason,
    targetBlocks: [11, 12],
  });

  it("releases a skip, a failure before sending and a mined revert", () => {
    expect(
      bundleReservationEnd({ success: true, route: "skipped-in-flight" })
    ).toBe("release");
    expect(
      bundleReservationEnd({ success: false, route: "bundle", included: false })
    ).toBe("release");
    expect(
      bundleReservationEnd({ success: false, broadcastAttempted: false })
    ).toBe("release");
    expect(
      bundleReservationEnd({
        success: false,
        route: "bundle",
        included: true,
        broadcastAttempted: true,
      })
    ).toBe("release");
  });

  it("holds a send no builder accepted: each builder still read the signed bytes", () => {
    expect(
      bundleReservationEnd({
        success: false,
        route: "bundle",
        included: false,
        broadcastAttempted: true,
      })
    ).toBe("hold");
  });

  it("holds a decided miss: its signed transactions can still be mined", () => {
    expect(bundleReservationEnd(notIncluded("not-picked"))).toBe("hold");
    expect(bundleReservationEnd(notIncluded("no-longer-needed"))).toBe("hold");
  });

  it("keeps a replay's own charge: the crashed attempt's reservation lapses", () => {
    expect(
      bundleReservationEnd({
        success: true,
        route: "bundle",
        included: false,
        notIncludedReason: "not-checked",
      })
    ).toBe("settle");
    expect(
      bundleReservationEnd({ success: true, route: "bundle", included: true })
    ).toBe("settle");
  });

  it("settles an undecided bundle, a landing and any other write", () => {
    expect(bundleReservationEnd(notIncluded("not-checked"))).toBe("settle");
    const landed: WriteContractResult = {
      success: true,
      route: "bundle",
      included: true,
      targetBlocks: [11],
    };
    expect(bundleReservationEnd(landed)).toBe("settle");
    expect(
      bundleReservationEnd({ success: true, route: "public", included: true })
    ).toBe("settle");
  });
});

describe("bundle step vs the run's time limit", () => {
  const NEED_MS = LONGEST_BUNDLE_HOLD_MS + BUNDLE_RUN_MARGIN_MS;

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.mocked(db.select).mockRestore();
  });

  /** A run in the app (no runner deadline) that started `agoMs` ago. */
  function inAppRunStarted(agoMs: number): number {
    const startedAt = Date.now() - agoMs;
    vi.mocked(db.select).mockReturnValue({
      from: () => ({
        where: async () => [{ startedAt: new Date(startedAt) }],
      }),
    } as never);
    return startedAt;
  }

  it("a run in the app gets a deadline 600 s from its start: the lock wait and the send are bounded by it", async () => {
    const startedAt = inAppRunStarted(10_000);
    h.send.mockResolvedValue(landed("0xab"));
    await write();
    const deadline = startedAt + DEFAULT_IN_APP_RUN_DEADLINE_MS;
    expect(h.sessionOptions).toMatchObject({ waitUntil: deadline - NEED_MS });
    expect(h.send.mock.calls[0][0]).toMatchObject({ runDeadline: deadline });
  });

  it("a run in the app with too little of its 600 s left refuses before the wallet's lock (a For Each's later bundle steps)", async () => {
    inAppRunStarted(DEFAULT_IN_APP_RUN_DEADLINE_MS - NEED_MS + 5000);
    const result = await write();
    expect(result).toMatchObject({
      success: false,
      errorClass: ExecutionErrorType.USER,
      broadcastAttempted: false,
    });
    expect(!result.success && result.error).toContain("before its time limit");
    expect(h.sessions).toBe(0);
    expect(h.send).not.toHaveBeenCalled();
  });

  it("a run in the app follows JOB_ACTIVE_DEADLINE when set; the runner's own deadline wins over both", async () => {
    vi.stubEnv("JOB_ACTIVE_DEADLINE", "900");
    const startedAt = inAppRunStarted(10_000);
    h.send.mockResolvedValue(landed("0xab"));
    await write();
    expect(h.send.mock.calls[0][0]).toMatchObject({
      runDeadline: startedAt + 900_000,
    });
    const runner = Date.now() + NEED_MS + 60_000;
    vi.stubEnv(RUN_DEADLINE_AT_ENV, String(runner));
    await write();
    expect(h.send.mock.calls[1][0]).toMatchObject({ runDeadline: runner });
  });

  it.each([
    [undefined, 600_000],
    ["", 600_000],
    ["abc", 600_000],
    ["0", 600_000],
    ["-5", 600_000],
    ["300", 300_000],
  ])("inAppRunDeadlineMs with JOB_ACTIVE_DEADLINE=%s is %i ms", (value, ms) => {
    expect(
      inAppRunDeadlineMs(
        (value === undefined
          ? {}
          : { JOB_ACTIVE_DEADLINE: value }) as NodeJS.ProcessEnv
      )
    ).toBe(ms);
  });

  it("refuses before taking the wallet's lock when the run has less time left than a hold", async () => {
    vi.stubEnv(RUN_DEADLINE_AT_ENV, String(Date.now() + NEED_MS - 5000));
    const result = await write();
    expect(result).toMatchObject({
      success: false,
      errorClass: ExecutionErrorType.USER,
      broadcastAttempted: false,
    });
    expect(!result.success && result.error).toContain("before its time limit");
    expect(h.sessions).toBe(0);
    expect(h.sessionOptions).toBeUndefined();
    expect(h.send).not.toHaveBeenCalled();
  });

  it("bounds the lock wait by the time left, and passes the deadline to the send", async () => {
    const deadline = Date.now() + NEED_MS + 60_000;
    vi.stubEnv(RUN_DEADLINE_AT_ENV, String(deadline));
    h.send.mockResolvedValue(landed("0xab"));
    await write();
    expect(h.sessionOptions).toEqual({
      waitUntil: deadline - NEED_MS,
      readBudgetMs: BUNDLE_PRE_RECORD_MS,
    });
    expect(h.send.mock.calls[0][0]).toMatchObject({ runDeadline: deadline });
  });

  it("a lock wait that ran into the limit says the wallet was busy, nothing sent", async () => {
    vi.stubEnv(RUN_DEADLINE_AT_ENV, String(Date.now() + NEED_MS + 1000));
    h.sessionError = new NonceLockWaitEndedError("still in use");
    const result = await write();
    expect(result).toMatchObject({
      success: false,
      errorClass: ExecutionErrorType.USER,
      broadcastAttempted: false,
    });
    expect(!result.success && result.error).toContain(
      "The wallet was busy with another send on this network"
    );
    expect(h.send).not.toHaveBeenCalled();
  });

  it("a signer that has not answered by the end of the pre-record budget ends the step unsent, lock released", async () => {
    h.sessionStartedAt = new Date(Date.now() - BUNDLE_PRE_RECORD_MS);
    h.signerHangs = true;
    const result = await write();
    expect(result).toMatchObject({
      success: false,
      error: TOO_SLOW_ERROR,
      errorClass: ExecutionErrorType.EXTERNAL,
      broadcastAttempted: false,
    });
    expect(h.send).not.toHaveBeenCalled();
  });

  it("the in-flight check under the lock reads the chain within the pre-record budget, else counts it unreadable", async () => {
    h.sessionStartedAt = new Date(Date.now() - BUNDLE_PRE_RECORD_MS);
    const hanging = {
      executeWithFailover: () => new Promise<never>(() => undefined),
    } as never;
    let underLock: Promise<unknown> | undefined;
    let checks = 0;
    // The second check is the one under the lock.
    h.inFlight.mockImplementation(
      async (options: { readLatestBlock: () => Promise<number> }) => {
        checks += 1;
        if (checks === 2) {
          underLock = options.readLatestBlock();
        }
        return { kind: "none" };
      }
    );
    h.send.mockResolvedValue(landed("0xab"));
    await write({ rpcManager: hanging });
    await expect(underLock).rejects.toBeInstanceOf(DeadlinePassedError);
  });

  it("a session start whose own chain reads ran past the budget ends unsent", async () => {
    h.sessionError = new DeadlinePassedError("Deadline passed");
    const result = await write();
    expect(result).toMatchObject({
      success: false,
      error: TOO_SLOW_ERROR,
      broadcastAttempted: false,
    });
  });

  it("with the organization's own RPC, hands the send KeeperHub's endpoints for its verdicts; without, none", async () => {
    h.send.mockResolvedValue(landed("0xab"));
    const userRpc = {
      executeWithFailover: async (
        operation: (provider: unknown) => Promise<unknown>
      ) => await operation({ getBlockNumber: async () => 10 }),
      usesUserRpc: () => true,
    } as never;
    await write({ rpcManager: userRpc });
    expect(h.platformAsks).toEqual([
      { scope: platformScope(PlatformRpcPurpose.SEND_CHECK), chainId: 1 },
    ]);
    expect(h.send.mock.calls[0][0]).toMatchObject({
      verdictRpc: { platform: true },
    });
    await write();
    expect(h.platformAsks).toHaveLength(1);
    expect(h.send.mock.calls[1][0].verdictRpc).toBeUndefined();
  });

  it("under own RPC only, reads the verdicts on the organization's endpoints, never KeeperHub's", async () => {
    h.send.mockResolvedValue(landed("0xab"));
    const ownOnly = {
      executeWithFailover: async (
        operation: (provider: unknown) => Promise<unknown>
      ) => await operation({ getBlockNumber: async () => 10 }),
      usesUserRpc: () => true,
      ownRpcOnly: () => true,
    } as never;
    await write({ rpcManager: ownOnly });
    expect(h.platformAsks).toEqual([]);
    expect(h.send.mock.calls[0][0].verdictRpc).toBeUndefined();
  });

  it("a wallet with its queue full refuses at once with the wallet-busy text, nothing sent", async () => {
    h.sessionError = new WalletBusyError("0xabc", 1, 3);
    const result = await write();
    expect(result).toMatchObject({
      success: false,
      errorClass: ExecutionErrorType.USER,
      broadcastAttempted: false,
    });
    expect(!result.success && result.error).toMatch(/^Wallet is busy: /);
    expect(h.send).not.toHaveBeenCalled();
  });

  it("skips the landed call's trace when too little time is left to write the run", async () => {
    vi.stubEnv(RUN_DEADLINE_AT_ENV, String(Date.now() + NEED_MS + 1000));
    h.send.mockImplementation(async () => {
      // The bundle took most of the run: only the margin and a second are left.
      vi.stubEnv(
        RUN_DEADLINE_AT_ENV,
        String(Date.now() + BUNDLE_RUN_MARGIN_MS + 1000)
      );
      return landed(`0x${"ab".repeat(32)}`);
    });
    const traceExecuted = vi.fn(async () => ({}) as never);
    const result = await write({ traceExecuted });
    expect(traceExecuted).not.toHaveBeenCalled();
    expect(result).toMatchObject({ success: true, included: true });
    expect((result as { executedCall?: unknown }).executedCall).toBeUndefined();
  });

  it("stops waiting for a slow trace at the time left less the margin, still a success", async () => {
    vi.stubEnv(RUN_DEADLINE_AT_ENV, String(Date.now() + NEED_MS + 1000));
    h.send.mockImplementation(async () => {
      vi.stubEnv(
        RUN_DEADLINE_AT_ENV,
        String(Date.now() + BUNDLE_RUN_MARGIN_MS + 2500)
      );
      return landed(`0x${"ab".repeat(32)}`);
    });
    const traceExecuted = vi.fn(() => new Promise<undefined>(() => undefined));
    const started = Date.now();
    const result = await write({ traceExecuted });
    expect(traceExecuted).toHaveBeenCalledTimes(1);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(result).toMatchObject({ success: true, included: true });
    expect((result as { executedCall?: unknown }).executedCall).toBeUndefined();
  });

  it("waits without a limit when the run's deadline is unknown", async () => {
    h.send.mockResolvedValue(landed("0xab"));
    await write();
    expect(h.sessionOptions).toEqual({ readBudgetMs: BUNDLE_PRE_RECORD_MS });
    expect(h.send.mock.calls[0][0]).toMatchObject({ runDeadline: undefined });
  });
});

describe("writeAsBundle with Not before", () => {
  const LATEST = 1000;
  const LATEST_TIME = 1_800_000_000;
  // Latest 1000; its parent 999 one slot earlier. Ethereum: 12 s slots.
  const chainManager = (fail = false) =>
    ({
      executeWithFailover: async (
        operation: (provider: unknown) => Promise<unknown>
      ) =>
        await operation({
          getBlockNumber: async () => LATEST,
          getTransactionReceipt: async () => replayReceipt,
          getBlock: async (tag: unknown) => {
            if (fail) {
              throw new Error("rpc down");
            }
            return tag === "latest"
              ? { number: LATEST, timestamp: LATEST_TIME, parentHash: "0xp" }
              : { number: LATEST - 1, timestamp: LATEST_TIME - 12 };
          },
        }),
    }) as never;

  // Send ahead 2, saved on the step: a stored value is kept over the default 0.
  async function aheadRoute(
    notBefore: unknown,
    sendAheadBlocks: unknown = 2
  ): Promise<BundleRoute> {
    const prepared = await prepare({ config: { notBefore, sendAheadBlocks } });
    if (!prepared.ok) {
      throw new Error("expected a route");
    }
    return prepared.route;
  }

  it("ends waiting before the gas check and the wallet lock: nothing signed, value released", async () => {
    // U = 999 + ceil(72 / 12) = 1005, more than Send ahead 2 + 1 blocks away.
    h.affordable = false;
    const result = await write({
      route: await aheadRoute(LATEST_TIME + 60),
      rpcManager: chainManager(),
    });
    expect(result).toEqual({
      success: true,
      route: "waiting",
      included: false,
      notBefore: LATEST_TIME + 60,
      firstAllowedBlock: 1005,
      latestBlock: LATEST,
      sendAheadBlocks: 2,
    });
    expect(h.sessions).toBe(0);
    expect(h.send).not.toHaveBeenCalled();
    expect(signals(result)).toEqual({
      bundleSent: false,
      skippedInFlight: false,
      notIncluded: false,
      waiting: true,
    });
    expect(bundleReservationEnd(result)).toBe("release");
  });

  it("keeps waiting through a base-fee spike: the cap is checked only when it is about to send", async () => {
    h.capError = "Max fee 1 gwei is below the next block's base fee of 2 gwei";
    const result = await write({
      route: await aheadRoute(LATEST_TIME + 60),
      rpcManager: chainManager(),
      gas: { maxFeeOverride: BigInt(1e9) },
    });
    expect(result).toMatchObject({ success: true, route: "waiting" });
    expect(h.capChecks).toBe(0);
  });

  it("checks replay and in flight first: a replay whose Not before moved returns its result", async () => {
    h.inFlight.mockResolvedValue({
      kind: "replay",
      nonce: 7,
      missed: "not-picked",
    });
    const replayed = await write({
      route: await aheadRoute(LATEST_TIME + 6000),
      rpcManager: chainManager(),
    });
    expect(replayed).toMatchObject({
      route: "bundle",
      included: false,
      notIncludedReason: "not-picked",
    });
    h.inFlight.mockResolvedValue({ kind: "other", untilBlock: 15 });
    const skipped = await write({
      route: await aheadRoute(LATEST_TIME + 6000),
      rpcManager: chainManager(),
    });
    expect(skipped).toMatchObject({ route: "skipped-in-flight" });
  });

  it("goes to the wallet lock when U is close enough, handing Not before to the send", async () => {
    h.send.mockResolvedValue({
      kind: "included",
      gasLimit: BigInt(60_000),
      mined: {
        hash: "0xab",
        blockNumber: 1003,
        succeeded: true,
        gasUnits: BigInt(1),
        feeWei: BigInt(1),
      },
      report: { ...REPORT, notBefore: LATEST_TIME + 36 },
    });
    const result = await write({
      route: await aheadRoute(LATEST_TIME + 36),
      rpcManager: chainManager(),
    });
    expect(h.sessions).toBe(1);
    expect(h.send.mock.calls[0][0]).toMatchObject({
      sendAhead: { notBefore: LATEST_TIME + 36, blocks: 2 },
    });
    expect(result).toMatchObject({
      success: true,
      notBefore: LATEST_TIME + 36,
    });
  });

  it("a pause that starts during the Not before check is caught inside the session: nothing signed", async () => {
    const manager = chainManager() as unknown as {
      executeWithFailover: (
        operation: (provider: unknown) => Promise<unknown>
      ) => Promise<unknown>;
    };
    const read = manager.executeWithFailover;
    manager.executeWithFailover = async (operation) => {
      const answer = await read(operation);
      // The Not before read before the wallet lock: an operator pauses meanwhile.
      h.switchesOff.add("bundle_send");
      return answer;
    };
    const result = await write({
      route: await aheadRoute(LATEST_TIME + 36),
      rpcManager: manager as never,
    });
    expect(result).toEqual({
      success: true,
      route: "waiting",
      included: false,
      paused: true,
    });
    expect(h.sessions).toBe(1);
    expect(h.send).not.toHaveBeenCalled();
    expect(h.signs).toBe(0);
  });

  it("waits with Send ahead unset (0) where a saved Send ahead 2 sends", async () => {
    // U = 999 + ceil(48 / 12) = 1003: within 2 + 1 of latest 1000, not within 0 + 1.
    const result = await write({
      route: await aheadRoute(LATEST_TIME + 36, ""),
      rpcManager: chainManager(),
    });
    expect(result).toMatchObject({
      route: "waiting",
      firstAllowedBlock: 1003,
      sendAheadBlocks: 0,
    });
    expect(h.sessions).toBe(0);
    expect(h.send).not.toHaveBeenCalled();
  });

  it("ends waiting when U, worked out again under the lock, is still too far", async () => {
    const report = {
      notBefore: LATEST_TIME + 36,
      firstAllowedBlock: 1004,
      latestBlock: 1000,
      sendAheadBlocks: 2,
    };
    h.send.mockResolvedValue({ kind: "waiting", report });
    const result = await write({
      route: await aheadRoute(LATEST_TIME + 36),
      rpcManager: chainManager(),
    });
    expect(result).toEqual({
      success: true,
      route: "waiting",
      included: false,
      ...report,
    });
  });

  describe("a Max Fee the worst-case base fee projection passes over", () => {
    const gwei = (value: number): bigint => BigInt(Math.round(value * 1e9));
    // Half-full blocks: the base fee stays flat at `baseFee`, which eth_feeHistory gives as the next one.
    const feeChain = (baseFee: bigint) =>
      ({
        executeWithFailover: async (
          operation: (provider: unknown) => Promise<unknown>
        ) =>
          await operation({
            send: async (method: string) =>
              method === "eth_feeHistory"
                ? {
                    baseFeePerGas: [
                      ethers.toBeHex(baseFee),
                      ethers.toBeHex(baseFee),
                    ],
                  }
                : null,
            getBlock: async (tag: unknown) =>
              tag === "latest"
                ? {
                    number: LATEST,
                    timestamp: LATEST_TIME,
                    parentHash: "0xp",
                    baseFeePerGas: baseFee,
                    gasUsed: BigInt(15_000_000),
                    gasLimit: BigInt(30_000_000),
                  }
                : { number: LATEST - 1, timestamp: LATEST_TIME - 12 },
          }),
      }) as never;

    async function capRoute(notBefore: number): Promise<BundleRoute> {
      const prepared = await prepare({
        config: { notBefore, sendAheadBlocks: 3, bundleBlocks: 2 },
      });
      if (!prepared.ok) {
        throw new Error("expected a route");
      }
      return prepared.route;
    }

    beforeEach(() => {
      h.send.mockImplementation(async (...args: unknown[]) =>
        h.realSend?.(...args)
      );
    });

    it("waits when every target from U is fee-skipped: nothing signed, value released", async () => {
      // U = 999 + 60 / 12 = 1004 = latest + 4; 10 gwei x (9/8)^3 > 12.5 gwei there.
      const result = await write({
        route: await capRoute(LATEST_TIME - 12 + 60),
        rpcManager: feeChain(gwei(10)),
        gas: { maxFeeOverride: gwei(12.5) },
      });
      expect(result).toEqual({
        success: true,
        route: "waiting",
        included: false,
        bundleTargetsSkipped: [
          { block: 1004, reason: "max-fee-below-projected-base-fee" },
          { block: 1005, reason: "max-fee-below-projected-base-fee" },
        ],
        notBefore: LATEST_TIME + 48,
        firstAllowedBlock: 1004,
        latestBlock: LATEST,
        sendAheadBlocks: 3,
      });
      expect(h.sessions).toBe(1);
      expect(h.signs).toBe(0);
      expect(bundleReservationEnd(result)).toBe("release");
      expect(waitingStepSentence(result)).toContain("Max Fee held back");
    });

    it("waits, not fails, on a cap below the next base fee when the targets start past the next block", async () => {
      h.realCapCheck = true;
      // U = latest + 4: the pre-lock check leaves the cap to the in-session projection.
      const result = await write({
        route: await capRoute(LATEST_TIME - 12 + 60),
        rpcManager: feeChain(gwei(10)),
        gas: { maxFeeOverride: gwei(9.9) },
      });
      expect(result).toMatchObject({
        success: true,
        route: "waiting",
        firstAllowedBlock: 1004,
        bundleTargetsSkipped: [
          { block: 1004, reason: "max-fee-below-projected-base-fee" },
          { block: 1005, reason: "max-fee-below-projected-base-fee" },
        ],
      });
      expect(h.capChecks).toBe(0);
      expect(h.signs).toBe(0);
      expect(bundleReservationEnd(result)).toBe("release");
    });

    it("still fails that cap before the lock when the first target is the next block", async () => {
      h.realCapCheck = true;
      // U = 999 + 24 / 12 = 1001 = latest + 1.
      const result = await write({
        route: await capRoute(LATEST_TIME + 12),
        rpcManager: feeChain(gwei(10)),
        gas: { maxFeeOverride: gwei(9.9) },
      });
      expect(result).toEqual({
        success: false,
        error:
          "Max fee 9.9 gwei is below the next block's base fee of 10.0 gwei, so the transaction could not be included. Raise the max fee or leave it empty.",
        errorClass: ExecutionErrorType.EXTERNAL,
      });
      expect(h.capChecks).toBe(1);
      expect(h.sessions).toBe(0);
      expect(h.signs).toBe(0);
      expect(bundleReservationEnd(result)).toBe("release");
    });

    it("waits at latest + 2 when the projection one block on passes over the cap", async () => {
      h.realCapCheck = true;
      // U = 999 + 36 / 12 = 1002 = latest + 2; 10 gwei x 9/8 = 11.25 gwei there.
      const result = await write({
        route: await capRoute(LATEST_TIME + 24),
        rpcManager: feeChain(gwei(10)),
        gas: { maxFeeOverride: gwei(11) },
      });
      expect(result).toMatchObject({
        success: true,
        route: "waiting",
        firstAllowedBlock: 1002,
        latestBlock: LATEST,
      });
      // Sending ahead from latest + 2 leaves the cap to the session.
      expect(h.capChecks).toBe(0);
      expect(h.sessions).toBe(1);
      expect(h.signs).toBe(0);
      expect(bundleReservationEnd(result)).toBe("release");
    });

    it("still refuses at latest + 1, where the base fee is exact, as a network failure", async () => {
      // U = 999 + 24 / 12 = 1001 = latest + 1; its base fee 13 gwei is above the cap.
      const result = await write({
        route: await capRoute(LATEST_TIME + 12),
        rpcManager: feeChain(gwei(13)),
        gas: { maxFeeOverride: gwei(12.5) },
      });
      expect(result).toMatchObject({
        success: false,
        errorClass: ExecutionErrorType.EXTERNAL,
        broadcastAttempted: false,
        error:
          "Max fee 12.5 gwei is below the base fee the target blocks may reach (13 gwei), so nothing was sent. Raise the max fee or leave it empty.",
      });
      expect(h.signs).toBe(0);
      expect(bundleReservationEnd(result)).toBe("release");
      expect(applyFailOnError(result, false)).toMatchObject({
        success: true,
        error: expect.stringContaining("Max fee 12.5 gwei"),
      });
    });
  });

  it("fails before the lock when the latest block cannot be read", async () => {
    const result = await write({
      route: await aheadRoute(LATEST_TIME + 60),
      rpcManager: chainManager(true),
    });
    expect(result).toMatchObject({
      success: false,
      errorClass: ExecutionErrorType.EXTERNAL,
      broadcastAttempted: false,
      error: expect.stringContaining("check Not before"),
    });
    expect(h.sessions).toBe(0);
  });

  it("keeps a user RPC preference's class when the latest block cannot be read", async () => {
    const { RpcUserEndpointError } = await import("@/lib/rpc/providers");
    const redirecting = {
      executeWithFailover: async () => {
        throw new RpcUserEndpointError(
          "RPC failed on both endpoints: redirect"
        );
      },
    } as never;
    const result = await write({
      route: await aheadRoute(LATEST_TIME + 60),
      rpcManager: redirecting,
    });
    expect(result).toMatchObject({
      success: false,
      errorClass: ExecutionErrorType.USER,
      broadcastAttempted: false,
      error: expect.stringContaining("check Not before"),
    });
    expect(h.sessions).toBe(0);
  });

  it("says the RPC lags the block trigger when it never reaches the trigger block", async () => {
    const { TriggerBlockNotReachedError } = await import(
      "@/lib/web3/next-block-simulation"
    );
    const lagging = {
      executeWithFailover: async () => {
        throw new TriggerBlockNotReachedError("behind");
      },
    } as never;
    const result = await write({
      route: await aheadRoute(LATEST_TIME + 60),
      rpcManager: lagging,
      triggerBlock: { chainId: 1, number: 2000 },
    });
    expect(result).toMatchObject({
      success: false,
      errorClass: ExecutionErrorType.EXTERNAL,
      error: expect.stringContaining(
        "has not reached the block that triggered"
      ),
    });
  });

  // A run-time Not before refusal is data on the route; the step fails with it after the in-flight check.
  async function refusedRoute(config: Record<string, unknown>) {
    const prepared = await prepare({ config });
    if (!prepared.ok) {
      throw new Error("expected a route");
    }
    expect(prepared.route.settings.sendAhead).toBeUndefined();
    return prepared.route;
  }

  const unsent = (error: unknown) => ({
    success: false,
    errorClass: ExecutionErrorType.USER,
    broadcastAttempted: false,
    error,
  });

  it("refuses a run-time Not before that looks like milliseconds", async () => {
    const result = await write({
      route: await refusedRoute({ notBefore: "1796126400000" }),
      rpcManager: chainManager(),
    });
    expect(result).toEqual(
      unsent(expect.stringContaining("Use seconds: 1796126400."))
    );
  });

  it("fails a templated Not before that the run filled in empty, nothing sent", async () => {
    // The executor marks a Not before saved as a template; it rendered "".
    const result = await write({
      route: await refusedRoute({
        notBefore: "",
        _notBeforeFromTemplate: true,
      }),
      rpcManager: chainManager(),
    });
    expect(result).toEqual(
      unsent(
        "Not before (notBefore) resolved to an empty value, so nothing was sent."
      )
    );
    expect(h.sessions).toBe(0);
    expect(h.send).not.toHaveBeenCalled();
    // Left empty in the editor: no Not before, sends as without it.
    const plain = await prepare({ config: { notBefore: "" } });
    expect(plain.ok && plain.route.settings).not.toHaveProperty(
      "notBeforeRefusal"
    );
  });

  it.each([
    [
      "0",
      true,
      "Not before (notBefore) resolved to 0, which usually means the time is not set yet, so nothing was sent.",
    ],
    [
      0,
      false,
      "Not before (notBefore) resolved to 0, which usually means the time is not set yet, so nothing was sent.",
    ],
    [
      "3600",
      true,
      "Not before (notBefore) resolved to 3600, which looks like a duration or block number, not a unix time, so nothing was sent.",
    ],
    [
      19_000_000,
      false,
      "Not before (notBefore) resolved to 19000000, which looks like a duration or block number, not a unix time, so nothing was sent.",
    ],
    [
      "999999999",
      true,
      "Not before (notBefore) resolved to 999999999, which looks like a duration or block number, not a unix time, so nothing was sent.",
    ],
    [
      "10000000000",
      true,
      "Not before (notBefore) resolved to 10000000000, which is past the year 2286 and is not a unix time (an amount, or a 'never' value such as the largest uint256), so nothing was sent.",
    ],
    [
      10_000_000_000,
      false,
      "Not before (notBefore) resolved to 10000000000, which is past the year 2286 and is not a unix time (an amount, or a 'never' value such as the largest uint256), so nothing was sent.",
    ],
  ])(
    "fails a run-time Not before of %j (template: %s), nothing sent",
    async (notBefore, fromTemplate, error) => {
      const result = await write({
        route: await refusedRoute({
          notBefore,
          ...(fromTemplate && { _notBeforeFromTemplate: true }),
        }),
        rpcManager: chainManager(),
      });
      expect(result).toEqual(unsent(error));
      expect(h.sessions).toBe(0);
      expect(h.send).not.toHaveBeenCalled();
    }
  );

  it("names a huge resolved Not before as it came, not in exponent form", async () => {
    const huge =
      "115792089237316195423570985008687907853269984665640564039457584007913129639935";
    const result = await write({
      route: await refusedRoute({
        notBefore: huge,
        _notBeforeFromTemplate: true,
      }),
      rpcManager: chainManager(),
    });
    expect(result).toMatchObject({
      success: false,
      error: expect.stringMatching(
        /^Not before \(notBefore\) resolved to 1157920892373161954235709850086879078532\.\.\., which is past the year 2286/
      ),
    });
  });

  it("takes both run-time boundaries", async () => {
    for (const notBefore of ["1000000000", "9999999999"]) {
      const prepared = await prepare({
        config: { notBefore, _notBeforeFromTemplate: true },
      });
      expect(prepared.ok && prepared.route.settings.sendAhead).toEqual({
        notBefore: Number(notBefore),
        blocks: 0,
      });
    }
  });

  it.each([
    ["templated 0", { notBefore: "0", _notBeforeFromTemplate: true }],
    ["templated empty", { notBefore: "", _notBeforeFromTemplate: true }],
  ])(
    "a replay of a landed step with a %s Not before returns the landed result",
    async (_name, config) => {
      // The contract cleared its unlock time after the bundle landed.
      replayReceipt = {
        blockNumber: 50,
        status: 1,
        gasUsed: BigInt(40_000),
        gasPrice: BigInt(11),
      };
      h.inFlight.mockResolvedValue({
        kind: "replay",
        nonce: 7,
        landedHash: "0xab",
      });
      const result = await write({
        route: await refusedRoute(config),
        rpcManager: chainManager(),
      });
      expect(result).toMatchObject({
        success: true,
        route: "bundle",
        included: true,
        transactionHash: "0xab",
      });
      expect(h.send).not.toHaveBeenCalled();
    }
  );

  it("another run's bundle in flight with a templated 0 Not before ends skipped in flight", async () => {
    h.inFlight.mockResolvedValue({ kind: "other", untilBlock: 15 });
    const result = await write({
      route: await refusedRoute({
        notBefore: "0",
        _notBeforeFromTemplate: true,
      }),
      rpcManager: chainManager(),
    });
    expect(result).toMatchObject({
      success: true,
      route: "skipped-in-flight",
      inFlightUntilBlock: 15,
    });
  });

  it("refuses Not before on a network without fixed slots, before reading any block", async () => {
    const prepared = await prepareBundleRoute({
      organizationId: "org-1",
      chainId: 42_161,
      context: CONTEXT,
      config: { notBefore: 1_796_126_400 },
    });
    expect(!prepared.ok && prepared.failure).toMatchObject({
      errorClass: ExecutionErrorType.USER,
      error: expect.stringMatching(
        /^Not before is not supported on this network\. Nothing was sent\./
      ),
    });
    // A run-time Not before that is refused still meets the network check first.
    for (const notBefore of ["0", ""]) {
      const templated = await prepareBundleRoute({
        organizationId: "org-1",
        chainId: 42_161,
        context: CONTEXT,
        config: { notBefore, _notBeforeFromTemplate: true },
      });
      expect(!templated.ok && templated.failure).toMatchObject({
        errorClass: ExecutionErrorType.USER,
        error: expect.stringMatching(
          /^Not before is not supported on this network\. Nothing was sent\./
        ),
      });
    }
    // Without Not before the same network still bundles.
    const plain = await prepareBundleRoute({
      organizationId: "org-1",
      chainId: 42_161,
      context: CONTEXT,
      config: {},
    });
    expect(plain.ok).toBe(true);
  });
});

describe("bundleSendOutcome", () => {
  it.each([
    [{ success: true, route: "skipped-in-flight", included: false }, "skipped"],
    [{ success: true, route: "waiting", included: false }, "skipped"],
    [{ success: true, route: "bundle", included: true }, "landed"],
    [{ success: false, error: "reverted", included: true }, "landed"],
    [{ success: true, route: "bundle", included: false }, "not_landed"],
    [
      { success: true, route: "bundle", included: false, pending: true },
      "pending",
    ],
    [{ success: false, error: "x", included: false }, "not_landed"],
    [{ success: false, error: "x", broadcastAttempted: false }, "refused"],
    [{ success: false, error: "x" }, "failed"],
  ] as const)("%o counts as %s", (result, outcome) => {
    expect(bundleSendOutcome(result as unknown as WriteContractResult)).toBe(
      outcome
    );
  });
});

// What a run of each configuration leaves in bundle_step_runs, from the step's real outputs.
describe("the recorded run", () => {
  const MODES = ["bundle", "bundle-and-public"] as const;
  // If not included exists on Bundle only.
  const CONFIGS: Record<string, unknown>[] = [
    { sendMode: "bundle" },
    { sendMode: "bundle", bundleFallback: "" },
    { sendMode: "bundle", bundleFallback: "stop" },
    { sendMode: "bundle", bundleFallback: "public" },
    { sendMode: "bundle-and-public" },
  ];
  const recorderFor = (config: Record<string, unknown>) => {
    vi.stubEnv("BUNDLE_AUTO_FEE_ROLLOUT", "all");
    const recorder = bundleRunRecorder(config, {
      ...CONTEXT,
      organizationId: "org-1",
    });
    if (!recorder) {
      throw new Error("expected a recorder");
    }
    return recorder;
  };
  const stored = () =>
    rows.ending.mock.calls.map((call) => {
      const { result, reason, sendOutcome } = call[2] as Record<
        string,
        unknown
      >;
      return [result, reason, sendOutcome];
    });
  const notSent = () => rows.notSent.mock.calls.map((call) => call[1]);

  async function run(
    config: Record<string, unknown>,
    overrides: Partial<BundleWrite> = {}
  ): Promise<WriteContractResult> {
    const recorder = recorderFor(config);
    const prepared = await prepare({
      config,
      context: { bundleRecorder: recorder },
    });
    if (!prepared.ok) {
      await recorder.finish(prepared.failure);
      return prepared.failure;
    }
    const result = await write({ route: prepared.route, ...overrides });
    await recorder.finish(result);
    return result;
  }

  const reverted = { ...landed("0xcd").mined, succeeded: false };
  const copyOut = (accepted: boolean | null) => ({
    ...REPORT,
    publicCopy: { hash: "0xcd", accepted },
  });
  const noneTook = {
    ...REPORT,
    builders: [{ name: "flashbots", accepted: false }],
  };
  const missed = (reason: string, report: unknown = REPORT) => ({
    kind: "not-included",
    reason,
    report,
  });

  const OUTCOMES: [string, unknown, [string, string | null, string]][] = [
    ["landed", landed("0xcd"), ["won", null, "included"]],
    [
      "landed, public copy out",
      { ...landed("0xcd"), report: copyOut(true) },
      ["not-counted", "public-won", "included"],
    ],
    [
      "landed, public copy unclear",
      { ...landed("0xcd"), report: copyOut(null) },
      ["not-counted", "public-won", "included"],
    ],
    [
      "landed, public copy refused",
      { ...landed("0xcd"), report: copyOut(false) },
      ["won", null, "included"],
    ],
    [
      "reverted in the bundle",
      { ...landed("0xcd"), mined: reverted },
      ["not-counted", "reverted", "reverted"],
    ],
    [
      "public copy reverted",
      {
        ...landed("0xcd"),
        mined: reverted,
        report: copyOut(true),
        paidRevert: { publicCopy: true, lostRace: true },
      },
      ["not-counted", "public-lost", "reverted"],
    ],
    [
      "not picked",
      missed("not-picked"),
      ["not-counted", "cannot-tell", "not-picked"],
    ],
    [
      "no longer needed",
      missed("no-longer-needed"),
      ["not-counted", "cannot-tell", "no-longer-needed"],
    ],
    [
      "not checked",
      missed("not-checked"),
      ["not-counted", "cannot-tell", "not-checked"],
    ],
    [
      "public copy open",
      { kind: "public-pending", hash: "0xcd", report: copyOut(null) },
      ["not-counted", "public-pending", "public-pending"],
    ],
    [
      "public fallback refused",
      { kind: "fallback-refused", report: copyOut(false) },
      ["not-counted", "cannot-tell", "fallback-refused"],
    ],
    [
      "no builder took it",
      { kind: "no-builder-accepted", report: noneTook },
      ["not-counted", "builder-without-offer", "no-builder-accepted"],
    ],
    [
      "nonce used elsewhere",
      { kind: "used-elsewhere", report: REPORT },
      ["not-counted", "cannot-tell", "used-elsewhere"],
    ],
  ];

  it.each(
    CONFIGS.flatMap((config) =>
      OUTCOMES.map(([name, outcome, expected]) => ({
        config,
        name,
        outcome,
        expected,
      }))
    )
  )("$config $name", async ({ config, outcome, expected }) => {
    h.send.mockImplementation(async ({ recorder }) => {
      // A bundle that went out was claimed and signed first.
      recorder.claim({ chainId: 1, walletAddress: "0xabc", nonce: 7 });
      await new Promise((resolve) => setImmediate(resolve));
      await recorder.signed({}, []);
      return outcome;
    });
    await run(config);
    expect(stored()).toEqual([expected]);
    expect(notSent()).toEqual([]);
  });

  const waitingReport = {
    notBefore: 1_800_000_060,
    firstAllowedBlock: 20,
    latestBlock: 10,
    sendAheadBlocks: 0,
  };
  // Every way out before anything is signed.
  const UNSENT: [string, string, () => Partial<BundleWrite> | undefined][] = [
    [
      "paused",
      "paused",
      () => {
        h.switchesOff.add("bundle_send");
        return undefined;
      },
    ],
    [
      "paused while it waited for the wallet",
      "paused",
      () => {
        h.pauseInSession = true;
        return undefined;
      },
    ],
    [
      "the pause unread",
      "switch-unread",
      () => {
        h.switchesUnread.add("bundle_send");
        return undefined;
      },
    ],
    [
      "another run's bundle open",
      "earlier-offer-open",
      () => {
        h.inFlight.mockResolvedValue({ kind: "other", untilBlock: 15 });
        return undefined;
      },
    ],
    [
      "another run's public copy open",
      "earlier-offer-open",
      () => {
        h.inFlight.mockResolvedValue({ kind: "other", publicHash: "0xcd" });
        return undefined;
      },
    ],
    [
      "too early",
      "too-early",
      () => {
        h.send.mockResolvedValue({ kind: "waiting", report: waitingReport });
        return undefined;
      },
    ],
    [
      "the hourly limit",
      "refused",
      () => {
        h.sentThisHour = 1_000_000;
        return undefined;
      },
    ],
    [
      "the hourly limit, met while it waited",
      "refused",
      () => {
        h.sentInSession = 1_000_000;
        return undefined;
      },
    ],
    [
      "the organization halted",
      "refused",
      () => {
        mockOrgHalt.mockReturnValueOnce({ success: false, error: "halted" });
        return undefined;
      },
    ],
    [
      "Max Fee below the base fee",
      "gas-too-high",
      () => {
        h.capError = "Max fee is below the base fee";
        return { gas: { maxFeeOverride: BigInt(1) } };
      },
    ],
    [
      "a low wallet",
      "wallet-too-low",
      () => {
        h.affordable = false;
        return undefined;
      },
    ],
    [
      "a busy wallet",
      "refused",
      () => {
        h.sessionError = new WalletBusyError("0xabc", 1, 3);
        return undefined;
      },
    ],
    [
      "a wait for the wallet that ran out",
      "refused",
      () => {
        h.sessionError = new NonceLockWaitEndedError("waited");
        return undefined;
      },
    ],
    [
      "slow reads under the lock",
      "refused",
      () => {
        h.sessionError = new DeadlinePassedError("late");
        return undefined;
      },
    ],
    [
      "a call that reverts",
      "call-failed",
      () => {
        h.send.mockRejectedValue(
          ethers.makeError("execution reverted", "CALL_EXCEPTION", {
            action: "call",
            data: "0x08c379a0",
            reason: null,
            transaction: { to: null, data: "0x" },
            invocation: null,
            revert: null,
          })
        );
        return undefined;
      },
    ],
    [
      "an RPC that is down",
      "refused",
      () => {
        h.send.mockRejectedValue(new Error("connect ECONNREFUSED"));
        return undefined;
      },
    ],
    [
      "signing that failed",
      "refused",
      () => {
        h.send.mockRejectedValue(new BundleSigningError("no key"));
        return undefined;
      },
    ],
    [
      "a nonce record that failed",
      "refused",
      () => {
        h.send.mockRejectedValue(new BundleRecordError("db down"));
        return undefined;
      },
    ],
    [
      "a send refused before signing",
      "refused",
      () => {
        h.send.mockResolvedValue({ kind: "refused", error: "no", report: {} });
        return undefined;
      },
    ],
    ["arguments that do not fit the call", "refused", () => ({ args: [1] })],
  ];

  it.each(
    MODES.flatMap((sendMode) =>
      UNSENT.map(([name, reason, setUp]) => ({ sendMode, name, reason, setUp }))
    )
  )(
    "$sendMode sends nothing, $name: $reason",
    async ({ sendMode, reason, setUp }) => {
      const overrides = setUp();
      await run({ sendMode }, overrides);
      expect(notSent()).toEqual([reason]);
      expect(stored()).toEqual([]);
    }
  );

  it.each(MODES)(
    "%s outside BUNDLE_SEND_ROLLOUT is a refused run, though its runs are recorded",
    async (sendMode) => {
      vi.stubEnv("BUNDLE_SEND_ROLLOUT", "off");
      await run({ sendMode });
      expect(h.send).not.toHaveBeenCalled();
      expect(notSent()).toEqual(["refused"]);
    }
  );

  const INVALID: Record<string, unknown>[] = [
    { bundleBlocks: "0" },
    { bundleBlocks: "6" },
    { bundleBlocks: "{{@a:B.c}}" },
    { bundleTipIncreasePercent: "-1" },
    { bundleTipIncreasePercent: "101" },
    { bundleTipIncreasePercent: "{{@a:B.c}}" },
    { bundleBuilders: "{{@a:B.c}}" },
    { bundleBuilders: ["nobody"] },
    { bundleFallback: "later" },
    { bundleFallback: "{{@a:B.c}}" },
    { notBefore: "soon" },
    { notBefore: "{{@a:B.c}}" },
    { notBefore: "1" },
    { notBefore: "1800000000", sendAheadBlocks: "4" },
  ];
  it.each(
    MODES.flatMap((sendMode) =>
      INVALID.map((setting) => ({ sendMode, ...setting }))
    )
  )("a setting that cannot be used is a refused run: %j", async (config) => {
    await run(config);
    expect(h.send).not.toHaveBeenCalled();
    expect(notSent()).toEqual(["refused"]);
  });

  it.each(
    MODES.flatMap((sendMode) =>
      ["priorityFeeGwei", "maxFeeGwei"].flatMap((field) =>
        ["{{@a:B.c}}", "-1", "abc", "10001"].map((value) => ({
          sendMode,
          [field]: value,
        }))
      )
    )
  )("a fee that cannot be used is a refused run: %j", async (fees) => {
    const recorder = recorderFor(fees);
    const result = await writeContractCore({
      contractAddress: `0x${"cc".repeat(20)}`,
      network: "1",
      abi: JSON.stringify([
        { type: "function", name: "kick", inputs: [], outputs: [] },
      ]),
      abiFunction: "kick",
      allowBundle: true,
      ...fees,
      _context: { ...CONTEXT, bundleRecorder: recorder },
    } as Parameters<typeof writeContractCore>[0]);
    await recorder.finish(result);
    expect(!result.success && result.error).toMatch(/fee/i);
    expect(notSent()).toEqual(["refused"]);
  });

  it.each([
    ["landed", { landedHash: "0xab" }],
    ["missed", { missed: "not-picked" }],
    ["refused by every builder", { missed: "no-builder-accepted" }],
    ["fallback refused", { missed: "fallback-refused" }],
    ["public copy open", { publicHash: "0xab" }],
    ["undecided", {}],
  ])("a repeat of a sent step stores nothing new: %s", async (_name, found) => {
    h.inFlight.mockResolvedValue({ kind: "replay", nonce: 7, ...found });
    await run({ sendMode: "bundle" });
    expect(stored()).toEqual([]);
    expect(notSent()).toEqual([]);
  });
});
