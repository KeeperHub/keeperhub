/**
 * Send as Bundle for Write Contract: the checks before anything is sent, the
 * in-flight skip, and the send inside the wallet's nonce session. Not a step file.
 */
import "server-only";

import { and, eq, sql } from "drizzle-orm";
import { ethers } from "ethers";
import { db } from "@/lib/db";
import {
  pendingTransactions,
  workflowExecutionLogs,
  workflowExecutions,
} from "@/lib/db/schema";
import { orgHaltRefusal } from "@/lib/execute/org-halt-gate";
import { ExecutionErrorType } from "@/lib/errors/execution-error-type";
import { getNativeSymbol } from "@/lib/execute/native-balance";
import type { ValueLease } from "@/lib/execute/value-ledger";
import {
  ErrorCategory,
  logInfo,
  logSystemError,
  logSystemWarn,
  logUserError,
} from "@/lib/logging";
import { PlatformRpcPurpose, platformScope, rpc } from "@/lib/rpc/engine";
import {
  type BundleSendOutcomeLabel,
  recordBundleSend,
  recordSearcherKeyProblem,
} from "@/lib/metrics/bundle-metrics";
import { switchState } from "@/lib/platform-switches";
import { declaredErrorClass, type RpcProviderManager } from "@/lib/rpc/providers";
import { SIGNER_MODE, type SignerMode } from "@/lib/safe/signer-resolver";
import { getErrorMessage } from "@/lib/utils";
import {
  type BuilderEndpoint,
  loadChainBuilders,
  selectBuilders,
} from "@/lib/web3/bundles/builders";
import {
  BUNDLE_PRE_RECORD_MS,
  BUNDLE_RUN_MARGIN_MS,
  LONGEST_BUNDLE_HOLD_MS,
  type MinedHash,
  minedOf,
} from "@/lib/web3/bundles/bundle-history";
import {
  bundleInFlight,
  type InFlight,
  replayOf,
} from "@/lib/web3/bundles/in-flight";
import {
  beforeDeadline,
  DeadlinePassedError,
} from "@/lib/web3/bundles/inclusion";
import { bundleLoopRefusal } from "@/lib/web3/bundles/loop-rule";
import {
  type HourlySends,
  orgBundleSendsInHour,
  orgHourlyBundleLimit,
} from "@/lib/web3/bundles/org-quota";
import { isBundleSendEnabledForOrg } from "@/lib/web3/bundles/rollout";
import type { BundleRunRecorder } from "@/lib/web3/bundles/run-recorder";
import {
  getOrgSearcherWallet,
  SearcherKeyError,
} from "@/lib/web3/bundles/searcher-key";
import {
  BundleRecordError,
  type BundleReport,
  type BundleSendOutcome,
  BundleSigningError,
  type NotIncludedReason,
  runTimeRefusal,
  STEP_HOLD,
  type SendAheadReport,
  TOO_SLOW_ERROR,
  sendAheadPlanNow,
  sendBundleInSession,
  TRIGGER_NOT_REACHED_ERROR,
  walletBusyRefusal,
} from "@/lib/web3/bundles/send-bundle";
import {
  type BundleSettings,
  type BundleSettingsInput,
  NOT_BEFORE_UNSUPPORTED_ERROR,
  quoted,
  readBundleSettings,
} from "@/lib/web3/bundles/settings";
import { minBlockGapSeconds } from "@/lib/web3/beacon-slots";
import { getChainAdapter } from "@/lib/web3/chain-adapter";
import type { GasOverrides } from "@/lib/web3/chain-adapter/types";
import {
  classifyRevert,
  formatContractError,
} from "@/lib/web3/decode-revert-error";
import { buildErrorDecodeInterface } from "@/lib/web3/extra-error-abis";
import { preflightGasBalance } from "@/lib/web3/gas-preflight";
import { isRevertAnswer } from "@/lib/web3/gas-limit-error";
import { maxFeeCapFailure } from "@/lib/web3/max-fee-cap-failure";
import type { TriggerBlock } from "@/lib/web3/next-block-limits";
import {
  getNextBlockSimulation,
  isNextBlockSimulationUnsupported,
  isTriggerBlockNotReached,
} from "@/lib/web3/next-block-simulation";
import { minedRevertError } from "@/lib/web3/onchain-revert";
import {
  type BundleSendMode,
  type BundleStepPosition,
  bundleModeOf,
  bundleSafeRefusal,
  bundleStepPosition,
  SEND_MODE,
  sendAsSubject,
  USE_NORMAL_HINT,
} from "@/lib/web3/send-mode";
import type { ExecutedCall } from "@/lib/web3/trace-decode";
import type { TraceExecutedCallOptions } from "@/lib/web3/trace-executed-call";
import {
  linkBundleReservation,
  NonceLockWaitEndedError,
  WalletBusyError,
} from "@/lib/web3/nonce-manager";
import {
  type TransactionContext,
  withNonceSession,
} from "@/lib/web3/transaction-manager";
import { initializeWalletSigner } from "@/lib/web3/wallet-helpers";
import {
  BUNDLE_STEP_ACTION_TYPES,
  RUN_OUTCOME_OUTPUT,
} from "@/lib/workflow/executor/run-outcome-keys";
import {
  inAppRunDeadlineMs,
  runDeadlineAt,
} from "@/lib/workflow/executor/runner-constants";
import type {
  WriteContractCoreInput,
  WriteContractResult,
} from "./write-contract-core";

type Failure = Extract<WriteContractResult, { success: false }>;

/** The start of a refusal, naming the step's own bundle mode. */
function setTo(mode: BundleSendMode): string {
  return `This step is set to ${sendAsSubject(mode)}, but`;
}

/** The step context a bundle needs: a workflow run of a Write Contract node. */
type BundleStepContext = NonNullable<WriteContractCoreInput["_context"]>;

/** The workflow step a bundle belongs to: all a replay needs, so it is found even when the route is refused. */
export type BundleStep = {
  // The step's mode, which is also its route output.
  mode: BundleSendMode;
  workflowId: string;
  executionId: string;
  node: { id: string; name: string } & BundleStepPosition;
  valueLease?: ValueLease;
  recorder?: BundleRunRecorder;
};

/** Everything checked before the wallet is touched. */
export type BundleRoute = BundleStep & {
  settings: BundleSettings;
  builders: BuilderEndpoint[];
  unknownBuilders: string[];
  searcher: ethers.Wallet;
};

function userFailure(error: string): { ok: false; failure: Failure } {
  return {
    ok: false,
    failure: { success: false, error, errorClass: ExecutionErrorType.USER },
  };
}

/** The bundle step this context runs, or undefined outside a workflow's Write Contract step. */
function bundleStepOf(
  mode: BundleSendMode,
  context: BundleStepContext | undefined
): BundleStep | undefined {
  if (
    !(
      context?.executionId &&
      context.workflowId &&
      context.nodeId &&
      context.nodeType &&
      BUNDLE_STEP_ACTION_TYPES.includes(context.nodeType)
    )
  ) {
    return;
  }
  return {
    mode,
    workflowId: context.workflowId,
    executionId: context.executionId,
    node: {
      id: context.nodeId,
      name: context.nodeName || context.nodeId,
      ...bundleStepPosition(context),
    },
    ...(context.valueLease && { valueLease: context.valueLease }),
    ...(context.bundleRecorder && { recorder: context.bundleRecorder }),
  };
}

/** The bundle step this write runs: a workflow's Write Contract step; undefined anywhere else. */
export function bundleStepFor(
  config: { sendMode?: unknown; usePrivateMempool?: unknown },
  context: BundleStepContext | undefined
): BundleStep | undefined {
  return bundleStepOf(bundleModeOf(config), context);
}

type PreparedRoute =
  | { ok: true; route: BundleRoute }
  | { ok: false; failure: Failure };

/**
 * The refusals before anything is sent, in order: rollout, where the step
 * runs, its settings, the network's builders, then the platform searcher key.
 */
export async function prepareBundleRoute(options: {
  organizationId: string;
  chainId: number;
  context: BundleStepContext | undefined;
  config: BundleSettingsInput & { sendMode?: unknown; usePrivateMempool?: unknown };
}): Promise<PreparedRoute> {
  const mode = bundleModeOf(options.config);
  const setToBundle = setTo(mode);
  const step = bundleStepOf(mode, options.context);
  if (!isBundleSendEnabledForOrg(options.organizationId)) {
    return userFailure(
      `${setToBundle} bundles are not enabled for this organization. ${USE_NORMAL_HINT}`
    );
  }
  const { context } = options;
  if (!(step && context)) {
    return userFailure(
      `${setToBundle} bundles only run in a Write Contract step of a workflow, not from a direct API or MCP call. ${USE_NORMAL_HINT}`
    );
  }
  // A nested body's iteration index repeats under every outer iteration, so a replay could not be told apart.
  const loopRefusal = bundleLoopRefusal(context.loopDepth ?? 0);
  if (loopRefusal) {
    return userFailure(loopRefusal);
  }
  const read = readBundleSettings(options.config);
  if (!read.ok) {
    return userFailure(read.error);
  }
  if (
    (read.settings.sendAhead || read.settings.notBeforeRefusal) &&
    minBlockGapSeconds(options.chainId) === undefined
  ) {
    return userFailure(
      `${NOT_BEFORE_UNSUPPORTED_ERROR} Nothing was sent. Clear Not before, or use a network with fixed slots such as Ethereum.`
    );
  }
  const available = await loadChainBuilders(options.chainId);
  if (available.length === 0) {
    return userFailure(
      `${setToBundle} this network has no block builders to send bundles to. ${USE_NORMAL_HINT}`
    );
  }
  const { endpoints, unknown } = selectBuilders(
    available,
    read.settings.builders
  );
  if (endpoints.length === 0) {
    return userFailure(
      `None of the picked builders (${unknown.map(quoted).join(", ")}) is in this network's builder list. Pick from: ${available.map((builder) => builder.name).join(", ")}.`
    );
  }
  let searcher: ethers.Wallet;
  try {
    // The organization's own key, derived from the platform's.
    searcher = getOrgSearcherWallet(options.organizationId);
  } catch (error) {
    recordSearcherKeyProblem(
      error instanceof SearcherKeyError ? error.reason : "invalid"
    );
    logSystemError(
      ErrorCategory.CONFIGURATION,
      "[Bundle] The searcher key is missing or invalid",
      error,
      { plugin_name: "web3", action_name: "write-contract" }
    );
    return {
      ok: false,
      failure: {
        success: false,
        error: `${setToBundle} bundles are not set up on this server, so nothing was sent. ${USE_NORMAL_HINT}`,
        errorClass: ExecutionErrorType.SYSTEM,
      },
    };
  }
  return {
    ok: true,
    route: {
      ...step,
      settings: read.settings,
      builders: endpoints,
      unknownBuilders: unknown,
      searcher,
    },
  };
}

/** Safe and Roles connections send through their own path, which cannot bundle yet. */
export function bundleSignerRefusal(
  signerMode: SignerMode,
  mode: BundleSendMode
): Failure | undefined {
  if (signerMode.kind === SIGNER_MODE.EOA) {
    return;
  }
  return {
    success: false,
    error: bundleSafeRefusal(mode),
    errorClass: ExecutionErrorType.USER,
  };
}

/** The bundle output keys of a result, for a softened failure to keep. */
export function bundleOutputsOf(
  result: WriteContractResult
): Partial<BundleReport> {
  const {
    targetBlocks,
    targetTipsGwei,
    builders,
    bundleTargetsSkipped,
    notBefore,
    firstAllowedBlock,
    latestBlock,
    sendAheadBlocks,
    publicCopy,
    fallbackSent,
    fallbackNotSentReason,
  } = result;
  return {
    ...(publicCopy && { publicCopy }),
    ...(fallbackSent !== undefined && { fallbackSent }),
    ...(fallbackNotSentReason && { fallbackNotSentReason }),
    ...(targetBlocks && { targetBlocks }),
    ...(targetTipsGwei && { targetTipsGwei }),
    ...(builders && { builders }),
    ...(bundleTargetsSkipped && { bundleTargetsSkipped }),
    ...(notBefore !== undefined && { notBefore }),
    ...(firstAllowedBlock !== undefined && { firstAllowedBlock }),
    ...(latestBlock !== undefined && { latestBlock }),
    ...(sendAheadBlocks !== undefined && { sendAheadBlocks }),
  };
}

type BundleWrite<Route extends BundleStep = BundleRoute> = {
  route: Route;
  chainId: number;
  organizationId: string;
  walletAddress: string;
  rpcUrl: string;
  rpcManager: RpcProviderManager;
  // Traces the landed call; resolves the read RPC itself and swallows failures.
  traceExecuted: (
    hash: string,
    options: TraceExecutedCallOptions
  ) => Promise<ExecutedCall | undefined>;
  // The block that triggered the run, if any: the targets start after it.
  triggerBlock?: TriggerBlock;
  txContext: TransactionContext;
  contractAddress: string;
  parsedAbi: unknown[];
  abiFunction: string;
  functionKey: string;
  args: unknown[];
  value?: bigint;
  gas: GasOverrides;
  errorAbis?: string[];
};

/** What a replay reads and returns: nothing it does needs the settings, builders or the searcher key. */
type ReplayWrite = Pick<
  BundleWrite<BundleStep>,
  | "route"
  | "chainId"
  | "organizationId"
  | "walletAddress"
  | "traceExecuted"
  | "contractAddress"
  | "parsedAbi"
  | "abiFunction"
  | "gas"
  | "errorAbis"
> & { rpcManager: Pick<RpcProviderManager, "executeWithFailover"> };

async function linkOf(
  chainId: number,
  hash: string
): Promise<string | undefined> {
  try {
    // An explorer link needs no RPC, so KeeperHub's scope is enough.
    return await getChainAdapter(
      chainId,
      platformScope(PlatformRpcPurpose.SEND_CHECK)
    ).getTransactionUrl(hash);
  } catch {
    // The hash alone is enough to look up the transaction.
    return;
  }
}

// Least time worth starting the landed call's trace with; with less it is skipped.
const MIN_TRACE_MS = 2000;

/**
 * The landed call's trace (optional output), bounded by the run's time left
 * less the margin to write the run, so a slow trace never gets the run stopped.
 */
async function traceWithinRun(
  write: ReplayWrite,
  hash: string
): Promise<ExecutedCall | undefined> {
  const trace = (): Promise<ExecutedCall | undefined> =>
    write.traceExecuted(hash, {
      target: write.contractAddress,
      abi: write.parsedAbi,
      functionName: write.abiFunction,
    });
  const deadline = runDeadlineAt();
  if (deadline === undefined) {
    return await trace();
  }
  const leftMs = deadline - BUNDLE_RUN_MARGIN_MS - Date.now();
  if (leftMs < MIN_TRACE_MS) {
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeUp = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), leftMs);
  });
  try {
    return await Promise.race([trace(), timeUp]);
  } finally {
    clearTimeout(timer);
  }
}

// A gas amount with separators, as the run notes show it ("40,000"); block numbers are shown without.
function grouped(value: number | bigint | null | undefined): string {
  return value == null ? "unknown" : value.toLocaleString("en-US");
}

/** What a mined revert cost: the fee in the native token and the gas units, or the units alone. */
async function paidGasText(
  chainId: number,
  mined: MinedHash
): Promise<string> {
  const units = `${grouped(mined.gasUnits)} gas units`;
  if (mined.feeWei === null) {
    return units;
  }
  let symbol = "of the native token";
  try {
    symbol = await getNativeSymbol(chainId);
  } catch {
    // The amount alone is still right.
  }
  return `${ethers.formatEther(mined.feeWei)} ${symbol} (${units})`;
}

/**
 * The failure text of a mined revert, which the wallet paid for: the public copy's (lostRace: the call
 * reverts after its block too), or a bundle transaction a builder included although it reverts.
 */
async function paidRevertText(
  write: ReplayWrite,
  mined: MinedHash,
  revert: string,
  paidRevert: { publicCopy: boolean; lostRace: boolean }
): Promise<string> {
  const paid = await paidGasText(write.chainId, mined);
  // Plain digits, so the block can be pasted into an explorer.
  const block = mined.blockNumber == null ? "unknown" : String(mined.blockNumber);
  if (!paidRevert.publicCopy) {
    return `The bundle's transaction (${mined.hash}) was mined in block ${block} and reverted: a block builder broke the bundle rules by including it, or the signed transaction was passed on and mined outside the bundle. ${revert}. The wallet paid its gas: ${paid}.`;
  }
  if (paidRevert.lostRace) {
    return `Most likely another transaction made the call first: your public copy (${mined.hash}) was mined in block ${block} and reverted (${revert}), and the wallet paid its gas: ${paid}.`;
  }
  return `${revert}. The public copy was mined and reverted, so the wallet paid its gas: ${paid}.`;
}

async function includedResult(
  write: ReplayWrite,
  outcome: {
    mined: MinedHash;
    gasLimit: bigint | null;
    report: Partial<BundleReport>;
    paidRevert?: { publicCopy: boolean; lostRace: boolean };
  },
  contractInterface: ethers.Interface | undefined
): Promise<WriteContractResult> {
  const { mined, report } = outcome;
  const transactionLink = await linkOf(write.chainId, mined.hash);
  const sent = {
    route: write.route.mode,
    included: true,
    ...(mined.blockNumber !== null && { includedBlock: mined.blockNumber }),
    transactionHash: mined.hash,
    chainId: write.chainId,
    ...(transactionLink && { transactionLink }),
    ...report,
  };
  if (!mined.succeeded) {
    const error = minedRevertError(
      {
        hash: mined.hash,
        blockNumber: mined.blockNumber ?? 0,
        gasUsed: mined.gasUnits ?? undefined,
      },
      outcome.gasLimit,
      write.gas.gasLimitOverride !== undefined
    );
    const revert = formatContractError(
      error,
      buildErrorDecodeInterface(contractInterface, write.errorAbis)
    );
    // Every mined revert sets paidRevert (settleWatch, the replays); a builder's inclusion unless it says otherwise.
    const paidRevert = outcome.paidRevert ?? {
      publicCopy: false,
      lostRace: false,
    };
    return {
      success: false,
      error: await paidRevertText(write, mined, revert, paidRevert),
      broadcastAttempted: true,
      ...sent,
      ...(mined.feeWei !== null && { gasUsed: mined.feeWei.toString() }),
      ...(mined.gasUnits !== null && {
        gasUsedUnits: mined.gasUnits.toString(),
      }),
    };
  }
  const gasUnits = mined.gasUnits ?? BigInt(0);
  const fee = mined.feeWei ?? BigInt(0);
  const executedCall = await traceWithinRun(write, mined.hash);
  return {
    success: true,
    ...sent,
    gasUsed: fee.toString(),
    gasUsedUnits: gasUnits.toString(),
    effectiveGasPrice: (gasUnits > BigInt(0)
      ? fee / gasUnits
      : BigInt(0)
    ).toString(),
    result: undefined,
    executedCall,
  };
}

const NO_BUILDER_ACCEPTED =
  "No block builder accepted the bundle, so it is not expected to be included.";

/** Why no builder took the bundle. copyNotSent: Bundle and public, whose public copy did not go out either. */
function noBuilderAcceptedText(copyNotSent: boolean): string {
  const copy = copyNotSent
    ? ", and its public copy was not sent (see publicCopy.error)"
    : "";
  return `No block builder accepted the bundle${copy}, so it is not expected to be included. See this step's builders output for each builder's answer.`;
}

const OUTCOME_ERRORS = {
  "no-builder-accepted": {
    error: noBuilderAcceptedText(false),
    errorClass: ExecutionErrorType.EXTERNAL,
  },
  "used-elsewhere": {
    error:
      "Another transaction from this wallet (for example a send from outside KeeperHub) used the bundle's nonce while it waited, so the bundle cannot be included. KeeperHub's own sends from this wallet wait for the bundle; check what else sends from it.",
    errorClass: ExecutionErrorType.USER,
  },
} as const;

/** Not included, no transactionHash: the finalizer would verify an unmined hash. */
function notIncludedResult(
  mode: BundleSendMode,
  reason: NotIncludedReason,
  report: Partial<BundleReport>
): WriteContractResult {
  return {
    success: true,
    route: mode,
    included: false,
    [RUN_OUTCOME_OUTPUT.notIncludedReasonKey]: reason,
    ...report,
  };
}

/** A public copy out and not mined yet: the one miss with a transactionHash, so the run ends unconfirmed. */
async function publicPendingResult(
  write: ReplayWrite,
  hash: string,
  report: Partial<BundleReport>
): Promise<WriteContractResult> {
  const transactionLink = await linkOf(write.chainId, hash);
  return {
    success: true,
    route: write.route.mode,
    included: false,
    pending: true,
    transactionHash: hash,
    chainId: write.chainId,
    ...(transactionLink && { transactionLink }),
    ...report,
  };
}

const FALLBACK_REFUSED =
  "No public RPC could be reached or every RPC rejected it, so the fallback copy was not sent; nothing was mined and the wallet is free again.";

function fallbackRefusedResult(
  mode: BundleSendMode,
  report: Partial<BundleReport>
): WriteContractResult {
  return {
    success: false,
    error: `${FALLBACK_REFUSED} Check the network's RPC and the wallet's balance.`,
    errorClass: ExecutionErrorType.EXTERNAL,
    route: mode,
    included: false,
    broadcastAttempted: true,
    fallbackSent: false,
    ...report,
  };
}

/** The send's own name for how it ended, for the run's row. */
function outcomeName(outcome: BundleSendOutcome): string {
  if (outcome.kind === "included") {
    return outcome.mined.succeeded ? "included" : "reverted";
  }
  return outcome.kind === "not-included" ? outcome.reason : outcome.kind;
}

async function resultOf(
  write: BundleWrite,
  outcome: BundleSendOutcome,
  contractInterface: ethers.Interface | undefined
): Promise<WriteContractResult> {
  write.route.recorder?.outcome(outcomeName(outcome));
  switch (outcome.kind) {
    case "included":
      return await includedResult(write, outcome, contractInterface);
    case "not-included":
      return notIncludedResult(write.route.mode, outcome.reason, outcome.report);
    case "public-pending":
      return await publicPendingResult(write, outcome.hash, outcome.report);
    case "fallback-refused":
      return fallbackRefusedResult(write.route.mode, outcome.report);
    case "waiting":
      return waitingResult(outcome.report);
    case "refused":
      return {
        success: false,
        error: outcome.error,
        ...(outcome.errorClass && { errorClass: outcome.errorClass }),
        broadcastAttempted: false,
        ...outcome.report,
      };
    default:
      return {
        success: false,
        ...OUTCOME_ERRORS[outcome.kind],
        ...(outcome.kind === "no-builder-accepted" && {
          error: noBuilderAcceptedText(
            write.route.mode === SEND_MODE.BUNDLE_AND_PUBLIC
          ),
        }),
        route: write.route.mode,
        included: false,
        broadcastAttempted: true,
        ...outcome.report,
      };
  }
}

// Advice about Simulate at or the timestamp offset: fields bundle mode ignores.
const TIMING_ADVICE_RE = /"Simulate at"|"Next block timestamp offset"/;

/** A failure before anything was sent: nothing signed reached a builder. */
function failureOf(
  error: unknown,
  write: BundleWrite,
  contractInterface: ethers.Interface | undefined
): Failure {
  const labels = {
    plugin_name: "web3",
    action_name: "write-contract",
    chain_id: String(write.chainId),
  };
  if (isNextBlockSimulationUnsupported(error)) {
    logUserError(
      ErrorCategory.CONFIGURATION,
      "[Bundle] The network's RPC cannot simulate the target blocks",
      error,
      labels
    );
    return {
      success: false,
      error: `${setTo(write.route.mode)} this network's RPC cannot simulate the target blocks, which a bundle needs. Use an RPC that supports it, or set Send as to Normal transaction (sendMode: "${SEND_MODE.TRANSACTION}").`,
      errorClass: ExecutionErrorType.USER,
      broadcastAttempted: false,
    };
  }
  if (error instanceof BundleSigningError) {
    logSystemError(
      ErrorCategory.EXTERNAL_SERVICE,
      "[Bundle] Signing the bundle failed",
      error,
      labels
    );
    return {
      success: false,
      error: `Signing the bundle failed, so nothing was sent: ${error.message}`,
      broadcastAttempted: false,
    };
  }
  if (error instanceof BundleRecordError) {
    logSystemError(
      ErrorCategory.DATABASE,
      "[Bundle] Recording the bundle failed",
      error.cause ?? error,
      labels
    );
    return {
      success: false,
      error:
        "The bundle could not be recorded before sending, so nothing was sent. Run it again.",
      errorClass: ExecutionErrorType.SYSTEM,
      broadcastAttempted: false,
    };
  }
  logUserError(
    ErrorCategory.NETWORK_RPC,
    "[Bundle] Write Contract bundle failed before sending",
    error,
    labels
  );
  const simulation = getNextBlockSimulation(error);
  const message = formatContractError(
    error,
    buildErrorDecodeInterface(contractInterface, write.errorAbis)
  );
  const rejection = classifyRevert(error, contractInterface);
  if (rejection.kind !== "unknown" || isRevertAnswer(error)) {
    write.route.recorder?.notSent("call-failed");
  }
  return {
    success: false,
    error: TIMING_ADVICE_RE.test(message)
      ? `The target blocks' times could not be predicted on this network (the RPC may be lagging), so nothing was sent. Run it again, or set Send as to Normal transaction (sendMode: "${SEND_MODE.TRANSACTION}").`
      : `${message}${simulation ? ` (simulated as of target block ${simulation.assumedBlockNumber}, timestamp ${simulation.assumedTimestamp})` : ""}`,
    ...(simulation && { simulation }),
    // An organization endpoint that redirects stays its fault behind this text.
    ...declaredErrorClass(error),
    broadcastAttempted: false,
    ...(rejection.kind === "unknown" ? {} : { rejection }),
  };
}

/**
 * Bundle sends are off: nothing signed, the run goes on and ends Skipped like a waiting one. Paused when an
 * operator turned them off; switchUnread when no read of the switch has worked yet (billed, no refund).
 */
function pausedResult(state: "off" | "unread"): WriteContractResult {
  return {
    success: true,
    route: RUN_OUTCOME_OUTPUT.waitingRoute,
    included: false,
    ...(state === "off"
      ? { [RUN_OUTCOME_OUTPUT.pausedKey]: true }
      : { [RUN_OUTCOME_OUTPUT.switchUnreadKey]: true }),
  };
}

/** The result for bundle sends being off, or undefined while they are on. */
async function bundleSendOff(): Promise<WriteContractResult | undefined> {
  const state = await switchState("bundle_send");
  return state === "on" ? undefined : pausedResult(state);
}

/** Not before is too far ahead: nothing signed, the run goes on and ends Skipped. */
function waitingResult(
  report: Partial<BundleReport> & SendAheadReport
): WriteContractResult {
  return {
    success: true,
    route: RUN_OUTCOME_OUTPUT.waitingRoute,
    included: false,
    ...report,
  };
}

// A pre-lock end, or whether the send would start past the next block.
type AheadCheck = { done: WriteContractResult } | { sendsAhead: boolean };

/** Before the lock: waiting when Not before's first allowed block is still too far ahead. */
async function waitingCheck(write: BundleWrite): Promise<AheadCheck> {
  const { sendAhead, blocks } = write.route.settings;
  if (!sendAhead) {
    return { sendsAhead: false };
  }
  let checked: Awaited<ReturnType<typeof sendAheadPlanNow>>;
  try {
    checked = await sendAheadPlanNow({
      rpcManager: write.rpcManager,
      chainId: write.chainId,
      triggerBlock: write.triggerBlock,
      sendAhead,
      blocks,
    });
  } catch (error) {
    logUserError(
      ErrorCategory.NETWORK_RPC,
      "[Bundle] Could not read the latest block for Not before",
      error,
      {
        plugin_name: "web3",
        action_name: "write-contract",
        chain_id: String(write.chainId),
      }
    );
    return {
      done: {
        success: false,
        error: isTriggerBlockNotReached(error)
          ? TRIGGER_NOT_REACHED_ERROR
          : `The latest block could not be read to check Not before, so nothing was sent: ${getErrorMessage(error)}`,
        // An organization endpoint that redirects stays its fault.
        errorClass:
          declaredErrorClass(error).errorClass ?? ExecutionErrorType.EXTERNAL,
        broadcastAttempted: false,
      },
    };
  }
  if (checked.plan.kind === "send") {
    return { sendsAhead: checked.plan.targets[0] > checked.latest + 1 };
  }
  logInfo("[Bundle] Waiting: Not before is still too far ahead", {
    workflow_id: write.route.workflowId,
    chain_id: String(write.chainId),
  });
  return {
    done: waitingResult({
      notBefore: sendAhead.notBefore,
      firstAllowedBlock: checked.plan.firstAllowedBlock,
      latestBlock: checked.latest,
      sendAheadBlocks: sendAhead.blocks,
    }),
  };
}

/** Skipped behind another run's bundle (its last block) or public copy (its hash): nothing signed, the run goes on. */
function skippedResult(
  behind: Extract<InFlight, { kind: "other" }>
): WriteContractResult {
  return {
    success: true,
    route: RUN_OUTCOME_OUTPUT.skippedInFlightRoute,
    included: false,
    ...("untilBlock" in behind
      ? { inFlightUntilBlock: behind.untilBlock }
      : { inFlightHash: behind.publicHash }),
  };
}

/**
 * A replay that reused the crashed attempt's reservation leaves it where it is.
 * A new one takes the replayed row's key, so the cap counts both at that nonce once.
 */
async function linkReplayReservation(
  write: ReplayWrite,
  nonce: number
): Promise<void> {
  const { valueLease } = write.route;
  if (!valueLease || valueLease.reusedAt) {
    return;
  }
  const key = {
    chainId: write.chainId,
    walletAddress: write.walletAddress.toLowerCase(),
    nonce,
  };
  try {
    // Not reused: the lease gives the step's own reservation, with no cap check.
    const own = await valueLease.at(key);
    if (own.allowed) {
      await linkBundleReservation(own.reservationId, key);
    }
  } catch (error) {
    // Unlinked, a held or settled reservation counts all day: the safe side.
    logSystemError(
      ErrorCategory.DATABASE,
      "[Bundle] Linking a replay's value reservation failed",
      error,
      { chain_id: String(write.chainId) }
    );
  }
}

/**
 * A replay of a step that already sent its bundle signs nothing: the landed
 * result when it was mined, the miss the step decided, its public copy
 * (landed, else pending with its hash), else not-checked (a later check
 * settles the run). Its reservation joins the crashed attempt's at the same
 * nonce, which counts it once whatever the result.
 */
async function replayResult(
  write: ReplayWrite,
  replay: Extract<InFlight, { kind: "replay" }>,
  contractInterface: ethers.Interface
): Promise<WriteContractResult> {
  write.route.recorder?.replayed();
  await linkReplayReservation(write, replay.nonce);
  const { landedHash, missed, publicHash } = replay;
  // Outside the lock, but still inside the run: a slow RPC must not take the run past its deadline.
  const until = await replayReadsUntil(write.route.executionId);
  const { mode } = write.route;
  if (missed === "no-builder-accepted") {
    // A replay keeps no builders output: say so instead of pointing to it.
    return {
      success: false,
      error: `${NO_BUILDER_ACCEPTED} This step ran again after a crash and sent nothing new; the first attempt's builder answers are not kept.`,
      errorClass: OUTCOME_ERRORS[missed].errorClass,
      route: mode,
      included: false,
      broadcastAttempted: true,
    };
  }
  if (missed === "fallback-refused") {
    return fallbackRefusedResult(mode, {});
  }
  if (missed) {
    return notIncludedResult(mode, missed, {});
  }
  if (publicHash && !landedHash) {
    return await replayPublicCopy(write, publicHash, contractInterface, until);
  }
  if (landedHash) {
    try {
      const receipt = await withinRun(
        write.rpcManager.executeWithFailover((provider) =>
          provider.getTransactionReceipt(landedHash)
        ),
        until
      );
      if (receipt) {
        const mined = minedOf(landedHash, receipt);
        // A confirmed revert was mined, so the wallet paid its gas.
        return await includedResult(
          write,
          {
            mined,
            gasLimit: null,
            report: {},
            ...(!mined.succeeded && {
              paidRevert: {
                publicCopy:
                  publicHash?.toLowerCase() === landedHash.toLowerCase(),
                lostRace: false,
              },
            }),
          },
          contractInterface
        );
      }
    } catch {
      // The row is confirmed: the sweep settles the run from it.
    }
  }
  return notIncludedResult(mode, "not-checked", {});
}

/** A replay whose public copy went out: landed when mined (a revert was paid), else pending on its hash. */
async function replayPublicCopy(
  write: ReplayWrite,
  hash: string,
  contractInterface: ethers.Interface,
  until: number | undefined
): Promise<WriteContractResult> {
  try {
    const receipt = await withinRun(
      write.rpcManager.executeWithFailover((provider) =>
        provider.getTransactionReceipt(hash)
      ),
      until
    );
    if (receipt) {
      const mined = minedOf(hash, receipt);
      return await includedResult(
        write,
        {
          mined,
          gasLimit: null,
          report: {},
          ...(!mined.succeeded && {
            paidRevert: { publicCopy: true, lostRace: false },
          }),
        },
        contractInterface
      );
    }
  } catch {
    // Unreadable: pending, so the reconciler settles it from the hash.
  }
  return await publicPendingResult(write, hash, {});
}

/** When a replay's reads must give up: the run's deadline less the margin to write the run; undefined when unknown. */
async function replayReadsUntil(
  executionId: string
): Promise<number | undefined> {
  const deadline = await bundleRunDeadline(executionId);
  return deadline === undefined ? undefined : deadline - BUNDLE_RUN_MARGIN_MS;
}

function withinRun<T>(work: Promise<T>, until: number | undefined): Promise<T> {
  return until === undefined ? work : beforeDeadline(work, until);
}

async function inFlightResult(
  inFlight: InFlight,
  write: ReplayWrite,
  contractInterface: ethers.Interface
): Promise<WriteContractResult | undefined> {
  if (inFlight.kind === "none") {
    return;
  }
  logInfo(
    inFlight.kind === "other"
      ? "[Bundle] Skipped: an earlier bundle of this workflow may still land"
      : "[Bundle] Replay of a step that already sent its bundle",
    {
      workflow_id: write.route.workflowId,
      chain_id: String(write.chainId),
    }
  );
  return inFlight.kind === "other"
    ? skippedResult(inFlight)
    : await replayResult(write, inFlight, contractInterface);
}

function checkInFlight(
  write: ReplayWrite,
  // Under the lock: a chain read still out then counts as unreadable (in flight).
  readsUntil?: number
): Promise<InFlight> {
  const { route, rpcManager } = write;
  const bounded = <T>(work: Promise<T>): Promise<T> =>
    readsUntil === undefined ? work : beforeDeadline(work, readsUntil);
  return bundleInFlight({
    workflowId: route.workflowId,
    chainId: write.chainId,
    walletAddress: write.walletAddress,
    step: {
      executionId: route.executionId,
      nodeId: route.node.id,
      ...bundleStepPosition(route.node),
    },
    readLatestBlock: () =>
      bounded(
        rpcManager.executeWithFailover((provider) => provider.getBlockNumber())
      ),
    readMinedCount: () =>
      bounded(
        rpcManager.executeWithFailover((provider) =>
          provider.getTransactionCount(write.walletAddress, "latest")
        )
      ),
  });
}

/** The early replay check reads the wallet only when no row of this run names it. */
type EarlyReplayWrite = Omit<ReplayWrite, "walletAddress"> & {
  readWallet: () => Promise<string>;
};

/** One read on idx_pending_tx_execution: the wallet of a row this run recorded with a bundle entry of it. */
async function walletOfRecordedBundle(
  executionId: string,
  chainId: number
): Promise<string | undefined> {
  const [row] = await db
    .select({ walletAddress: pendingTransactions.walletAddress })
    .from(pendingTransactions)
    .where(
      and(
        eq(pendingTransactions.executionId, executionId),
        eq(pendingTransactions.chainId, chainId),
        sql`${pendingTransactions.bundleRuns} @> ${JSON.stringify([{ executionId }])}::jsonb`
      )
    )
    .limit(1);
  return row?.walletAddress;
}

/** Whether this step (node and iteration) logged an earlier attempt in this run (idx_exec_logs_execution_id). */
async function stepTriedBefore(step: BundleStep): Promise<boolean> {
  // A second row: this attempt logged its own before it ran. A loop-back pass's rows count too (harmless).
  const [second] = await db
    .select({ id: workflowExecutionLogs.id })
    .from(workflowExecutionLogs)
    .where(
      and(
        eq(workflowExecutionLogs.executionId, step.executionId),
        eq(workflowExecutionLogs.nodeId, step.node.id),
        sql`${workflowExecutionLogs.iterationIndex} IS NOT DISTINCT FROM ${step.node.iterationIndex ?? null}`
      )
    )
    .limit(1)
    .offset(1);
  return second !== undefined;
}

/** A resumed step that already sent its bundle: that bundle's result, before any refusal it could meet on its way.
 * Undefined when it sent none, or when the check could not be read (the step then goes on as usual). */
export async function sentBundleResult(
  write: EarlyReplayWrite
): Promise<WriteContractResult | undefined> {
  const { route } = write;
  try {
    // A row another run took over no longer names this run: an earlier attempt in the logs still sends us on.
    let walletAddress = await walletOfRecordedBundle(
      route.executionId,
      write.chainId
    );
    if (walletAddress === undefined) {
      if (!(await stepTriedBefore(route))) {
        return;
      }
      walletAddress = await write.readWallet();
    }
    const replay = await replayOf({
      walletAddress: walletAddress.toLowerCase(),
      chainId: write.chainId,
      step: {
        executionId: route.executionId,
        nodeId: route.node.id,
        ...bundleStepPosition(route.node),
      },
    });
    if (!replay) {
      return;
    }
    const replayWrite: ReplayWrite = { ...write, walletAddress };
    const result = await inFlightResult(
      replay,
      replayWrite,
      new ethers.Interface(write.parsedAbi as ethers.InterfaceAbi)
    );
    if (result) {
      recordBundleSend(write.chainId, bundleSendOutcome(result));
    }
    return result;
  } catch (error) {
    logSystemWarn(
      ErrorCategory.WORKFLOW_ENGINE,
      "[Bundle] Could not check whether this step already sent its bundle; it goes on as a first attempt",
      error,
      { chain_id: String(write.chainId) }
    );
    return;
  }
}

type SessionEnd =
  | { done: WriteContractResult }
  | { replayOf: Extract<InFlight, { kind: "replay" }> }
  // The send threw after its public copy went out: its link is read after the lock.
  | { publicPending: { hash: string; report: Partial<BundleReport> } }
  | { outcome: BundleSendOutcome };

/** Refused before anything was signed or sent (run time left, Not before). */
function refusedUnsent(error: string): WriteContractResult {
  return {
    success: false,
    error,
    errorClass: ExecutionErrorType.USER,
    broadcastAttempted: false,
  };
}

/** How a step's bundle ended, as keeperhub_bundle_sends_total counts it. */
export function bundleSendOutcome(
  result: WriteContractResult
): BundleSendOutcomeLabel {
  if (result.success && result.paused === true) {
    return "refused";
  }
  if (
    result.route === RUN_OUTCOME_OUTPUT.skippedInFlightRoute ||
    result.route === RUN_OUTCOME_OUTPUT.waitingRoute
  ) {
    return "skipped";
  }
  if (result.included === true) {
    return "landed";
  }
  if (result.included === false) {
    return result.pending === true ? "pending" : "not_landed";
  }
  if (!result.success && result.broadcastAttempted === false) {
    return "refused";
  }
  return result.success ? "landed" : "failed";
}

/**
 * Send the call as a bundle (see sendAsBundle), counting how it ended.
 */
export async function writeAsBundle(
  write: BundleWrite
): Promise<WriteContractResult> {
  const result = await sendAsBundle(write);
  recordBundleSend(write.chainId, bundleSendOutcome(result));
  return result;
}

/**
 * Ended before the wallet is taken: an operator paused bundle sends (Skipped), or the organization sent
 * its hourly number of bundles (refused). Both are checked again before signing.
 */
async function platformRefusal(
  write: BundleWrite
): Promise<WriteContractResult | undefined> {
  return (await bundleSendOff()) ?? (await quotaRefusal(write));
}

/** Refused (nothing sent) when the organization made its hourly number of bundle sends. */
async function quotaRefusal(
  write: BundleWrite
): Promise<WriteContractResult | undefined> {
  const subject = setTo(write.route.mode);
  const limit = orgHourlyBundleLimit();
  let sent: HourlySends;
  try {
    sent = await orgBundleSendsInHour(write.organizationId);
  } catch (error) {
    // A rate limit, not a safety rule: an unreadable count lets the send go on.
    logSystemError(
      ErrorCategory.DATABASE,
      "[Bundle] Could not count the organization's bundle sends",
      error,
      { chain_id: String(write.chainId) }
    );
    return;
  }
  if (sent.sends >= limit) {
    const count = `${sent.estimated ? "about " : ""}${sent.sends}`;
    return refusedUnsent(
      `${subject} this organization made ${count} ${sent.sends === 1 ? "bundle send" : "bundle sends"} in the last hour (each run of a bundle step that sends counts once, whatever its number of blocks), and the limit is ${limit} an hour, so nothing was sent. Later runs send again once the hour's count is under ${limit}, or set Send as to Normal transaction (sendMode: "${SEND_MODE.TRANSACTION}").`
    );
  }
  return;
}

/**
 * Send the call as a bundle: skip when this workflow's earlier bundle may
 * still land (checked again under the lock), wait while Not before is too far
 * ahead, else check gas and send inside the wallet's nonce session. Explorer
 * and trace lookups run after the lock.
 */
async function sendAsBundle(write: BundleWrite): Promise<WriteContractResult> {
  let contractInterface: ethers.Interface;
  let data: string;
  try {
    contractInterface = new ethers.Interface(
      write.parsedAbi as ethers.InterfaceAbi
    );
    data = contractInterface.encodeFunctionData(write.functionKey, write.args);
  } catch (error) {
    return {
      success: false,
      error: `Could not encode the call: ${getErrorMessage(error)}`,
      errorClass: ExecutionErrorType.USER,
    };
  }

  const early = await inFlightResult(
    await checkInFlight(write),
    write,
    contractInterface
  );
  if (early) {
    return early;
  }
  // After the replay check: a replay returns its result even while paused or over quota.
  const refused = await platformRefusal(write);
  if (refused) {
    return refused;
  }
  // After the replay check, so a replay whose templated Not before moved or cleared still returns its result.
  const { notBeforeRefusal } = write.route.settings;
  if (notBeforeRefusal) {
    return refusedUnsent(notBeforeRefusal);
  }
  const ahead = await waitingCheck(write);
  if ("done" in ahead) {
    return ahead.done;
  }
  // After the replay, in-flight and waiting checks: a base-fee spike fails only a step about to send.
  // Past the next block the in-session projection decides, and a cap below it waits.
  const { maxFeeOverride } = write.gas;
  if (maxFeeOverride !== undefined && !ahead.sendsAhead) {
    const capFailure = await maxFeeCapFailure(write.rpcManager, maxFeeOverride);
    if (capFailure) {
      write.route.recorder?.notSent("gas-too-high");
      return capFailure;
    }
  }

  const gasCheck = await preflightGasBalance({
    rpcManager: write.rpcManager,
    chainId: write.chainId,
    holderAddress: write.walletAddress,
    valueWei: write.value,
  });
  if (!gasCheck.affordable) {
    write.route.recorder?.notSent("wallet-too-low");
    return { success: false, error: gasCheck.message };
  }

  // A run stopped inside the hold leaves the wallet held and nothing written.
  const runDeadline = await bundleRunDeadline(write.route.executionId);
  const tooLate = runTimeRefusal(runDeadline, STEP_HOLD);
  if (tooLate) {
    return refusedUnsent(tooLate);
  }

  let ended: SessionEnd;
  const waitStart = Date.now();
  try {
    ended = await sendInSession(write, contractInterface, data, runDeadline);
  } catch (error) {
    // Too many runs already wait for this wallet: refused before anything was signed.
    if (error instanceof WalletBusyError) {
      return refusedUnsent(error.message);
    }
    // The session's own chain reads ran past the pre-record budget: the lock is released, nothing sent.
    if (error instanceof DeadlinePassedError) {
      return tooSlowUnsent();
    }
    if (!(error instanceof NonceLockWaitEndedError)) {
      throw error;
    }
    return refusedUnsent(
      runDeadline === undefined
        ? error.message
        : walletBusyRefusal(runDeadline, Date.now() - waitStart)
    );
  }
  if ("done" in ended) {
    return ended.done;
  }
  if ("replayOf" in ended) {
    logInfo("[Bundle] Replay of a step that already sent its bundle", {
      workflow_id: write.route.workflowId,
      chain_id: String(write.chainId),
    });
    return await replayResult(write, ended.replayOf, contractInterface);
  }
  if ("publicPending" in ended) {
    const { hash, report } = ended.publicPending;
    return await publicPendingResult(write, hash, report);
  }
  return await resultOf(write, ended.outcome, contractInterface);
}

/**
 * The run's deadline for the wallet hold: the runner's, else (a run in the app: manual, webhook, MCP) its
 * start plus inAppRunDeadlineMs; undefined only when the run's start cannot be read.
 */
async function bundleRunDeadline(
  executionId: string
): Promise<number | undefined> {
  const runner = runDeadlineAt();
  if (runner !== undefined) {
    return runner;
  }
  try {
    const [run] = await db
      .select({ startedAt: workflowExecutions.startedAt })
      .from(workflowExecutions)
      .where(eq(workflowExecutions.id, executionId));
    return run ? run.startedAt.getTime() + inAppRunDeadlineMs() : undefined;
  } catch {
    return;
  }
}

/** The wallet's nonce session: the lock wait ends where the run would run out of time. */
async function sendInSession(
  write: BundleWrite,
  contractInterface: ethers.Interface,
  data: string,
  runDeadline: number | undefined
): Promise<SessionEnd> {
  const { route } = write;
  // Built before the lock: with the user's RPC, the platform's endpoints read the landing verdicts.
  const verdictRpc = await platformVerdictRpc(write);
  return await withNonceSession(
    write.txContext,
    write.walletAddress,
    async (session): Promise<SessionEnd> => {
      // Reads under the lock before the record share the pre-record budget, so none holds the lock past the hold.
      const preRecordEnd = session.startedAt.getTime() + BUNDLE_PRE_RECORD_MS;
      // A row recorded while this step waited for the lock is seen only now.
      const inFlight = await checkInFlight(write, preRecordEnd);
      // A replay signs nothing: its receipt, trace and link reads run after the lock, never holding it.
      if (inFlight.kind === "replay") {
        return { replayOf: inFlight };
      }
      const late = await inFlightResult(inFlight, write, contractInterface);
      if (late) {
        return { done: late };
      }
      let signer: ethers.Signer;
      try {
        signer = await beforeDeadline(
          initializeWalletSigner(write.organizationId, write.rpcManager),
          preRecordEnd
        );
      } catch (error) {
        if (error instanceof DeadlinePassedError) {
          return { done: tooSlowUnsent() };
        }
        return {
          done: {
            success: false,
            error: `Failed to initialize organization wallet: ${getErrorMessage(error)}`,
          },
        };
      }
      // Paused, or the hour's sends filled up, while this step waited for the wallet: still nothing signed.
      const off = await bundleSendOff();
      if (off) {
        return { done: off };
      }
      const halted = await orgHaltRefusal(write.organizationId, "write-contract-bundle");
      if (halted) {
        return { done: halted };
      }
      const overQuota = await quotaRefusal(write);
      if (overQuota) {
        return { done: overQuota };
      }
      const progress: { sent: boolean; report?: BundleReport } = {
        sent: false,
      };
      try {
        const outcome = await sendBundleInSession({
          session,
          signer,
          rpcManager: write.rpcManager,
          isHalted: async () =>
            (await orgHaltRefusal(write.organizationId, "bundle-fallback")) !==
            undefined,
          ...(verdictRpc && { verdictRpc }),
          chainId: write.chainId,
          triggerBlock: write.triggerBlock,
          call: {
            from: write.walletAddress,
            to: write.contractAddress,
            data,
            ...(write.value ? { value: write.value } : {}),
          },
          contractInterface,
          gas: write.gas,
          blocks: route.settings.blocks,
          tipIncreasePercent: route.settings.tipIncreasePercent,
          ...(route.settings.sendAhead && {
            sendAhead: route.settings.sendAhead,
          }),
          sendMode: route.mode,
          fallback: route.settings.fallback,
          builders: route.builders,
          unknownBuilders: route.unknownBuilders,
          searcher: route.searcher,
          workflowId: route.workflowId,
          node: route.node,
          ...(route.valueLease && { valueLease: route.valueLease }),
          ...(route.recorder && { recorder: route.recorder }),
          runDeadline,
          progress,
        });
        return { outcome };
      } catch (error) {
        if (progress.sent) {
          // The send path never throws once sent; if it does, the row stays pending.
          logSystemError(
            ErrorCategory.WORKFLOW_ENGINE,
            "[Bundle] The bundle send threw after the row was recorded",
            error,
            { chain_id: String(write.chainId) }
          );
          const report: Partial<BundleReport> = progress.report ?? {};
          // A public copy may be in a pool: pending on its hash, never not-checked.
          const copy = report.publicCopy;
          if (copy && copy.accepted !== false) {
            return {
              publicPending: { hash: copy.hash, report },
            };
          }
          return {
            done: notIncludedResult(route.mode, "not-checked", report),
          };
        }
        return { done: failureOf(error, write, contractInterface) };
      }
    },
    {
      readBudgetMs: BUNDLE_PRE_RECORD_MS,
      ...(runDeadline !== undefined && {
        waitUntil: runDeadline - LONGEST_BUNDLE_HOLD_MS - BUNDLE_RUN_MARGIN_MS,
      }),
    }
  );
}

/** KeeperHub's endpoints when the step reads through the organization's own, else none (its own are KeeperHub's, or it keeps to its own). */
async function platformVerdictRpc(
  write: BundleWrite
): Promise<RpcProviderManager | undefined> {
  const { rpcManager } = write;
  if (
    !(typeof rpcManager.usesUserRpc === "function" && rpcManager.usesUserRpc())
  ) {
    return;
  }
  if (typeof rpcManager.ownRpcOnly === "function" && rpcManager.ownRpcOnly()) {
    return;
  }
  const client = await rpc.evm(
    platformScope(PlatformRpcPurpose.SEND_CHECK),
    write.chainId
  );
  return client.manager;
}

/** The lock's pre-record budget ran out before anything was signed: an RPC or signer issue, nothing sent. */
function tooSlowUnsent(): WriteContractResult {
  return {
    success: false,
    error: TOO_SLOW_ERROR,
    errorClass: ExecutionErrorType.EXTERNAL,
    broadcastAttempted: false,
  };
}
