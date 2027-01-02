import "server-only";

import { ethers } from "ethers";
import { markBroadcast } from "@/keeperhub-executor/lib/broadcast-marker";
import type { BundleMiss, BundleRun } from "@/lib/db/schema-extensions";
import { ExecutionErrorType } from "@/lib/errors/execution-error-type";
import {
  describeNativeShortfall,
  getNativeSymbol,
} from "@/lib/execute/native-balance";
import { ORG_HALTED_REASON } from "@/lib/execute/org-circuit-breaker";
import type { ValueLease } from "@/lib/execute/value-ledger";
import { ErrorCategory, logInfo, logSystemError, logWarn } from "@/lib/logging";
import {
  type BuilderAnswerLabel,
  recordBuilderAnswer,
} from "@/lib/metrics/bundle-metrics";
import type { RpcProviderManager } from "@/lib/rpc/providers";
import { getErrorMessage } from "@/lib/utils";
import { minBlockGapSeconds } from "@/lib/web3/beacon-slots";
import type { GasOverrides } from "@/lib/web3/chain-adapter/types";
import { fixedGasLimit, MAX_FEE_GWEI } from "@/lib/web3/gas-defaults";
import { isRevertAnswer } from "@/lib/web3/gas-limit-error";
import { getGasStrategy } from "@/lib/web3/gas-strategy";
import type { TriggerBlock } from "@/lib/web3/next-block-limits";
import {
  isNextBlockSimulationUnsupported,
  isTriggerBlockNotReached,
  latestReaching,
  newTriggerWait,
  simulateSendAtNextBlock,
  TargetBlockPassedError,
} from "@/lib/web3/next-block-simulation";
import { getNonceManager, type NonceSession } from "@/lib/web3/nonce-manager";
import { type BlockReads, hashAtNonce } from "@/lib/web3/nonce-use";
import { type BundleSendMode, SEND_MODE } from "@/lib/web3/send-mode";
import {
  type FallbackNotSentReason,
  PUBLIC_COPY_ERRORS,
} from "@/lib/workflow/executor/run-outcome-keys";
import type { BuilderEndpoint } from "./builders";
import {
  BUNDLE_PRE_RECORD_MS,
  BUNDLE_RUN_MARGIN_MS,
  BUNDLE_WINDOW_MARGIN_BLOCKS,
  findMinedHash,
  LONGEST_BUNDLE_HOLD_MS,
  MAX_BUNDLE_WINDOW_MS,
  type MinedHash,
  minedOf,
  type ReceiptView,
} from "./bundle-history";
import { type BuilderAnswer, sendBundle } from "./client";
import {
  beforeDeadline,
  DeadlinePassedError,
  type InclusionReads,
  type SettledInclusion,
  sleepFor,
  slotMsOf,
  type WatchState,
  watchInclusion,
  watchPollMsOf,
} from "./inclusion";
import { reportPaidRevert } from "./paid-revert";
import {
  maxFeeForTips,
  nextBaseFee,
  type PlannedTarget,
  planSendAhead,
  planTips,
  projectedBaseFee,
  type SendAheadPlan,
  type SkippedTarget,
  toGwei,
} from "./plan";
import {
  feeCoversNextBlock,
  lostRace,
  type StillNeeded,
  sendPublicCopy,
  stillNeeded,
} from "./public-copy";
import type { BundleRunRecorder } from "./run-recorder";
import {
  BUNDLE_FALLBACK,
  type BundleFallback,
  NOT_BEFORE_UNSUPPORTED_ERROR,
  type SendAhead,
} from "./settings";

// The most a user may set as Max Fee; a raised cap never goes above it.
const MAX_FEE_WEI = BigInt(MAX_FEE_GWEI) * BigInt(1_000_000_000);

/**
 * Why a sent bundle was not included: no builder picked it or the call would
 * now revert (both decided, row dropped), or it could not be checked (row
 * left pending: it may still land).
 */
export type NotIncludedReason =
  | "not-picked"
  | "no-longer-needed"
  | "not-checked";

/** One builder's answers over every target: accepted if any was, null when unknown. */
export type BuilderReport = {
  name: string;
  accepted: boolean | null;
  error?: string;
};

/** A signed transaction sent publicly: accepted null when unclear, false when not sent (error says why). */
export type PublicCopyReport = {
  hash: string;
  sentAtBlock?: number;
  accepted: boolean | null;
  error?: string;
};

/** What a bundle send reports in the step output. */
export type BundleReport = {
  targetBlocks: number[];
  targetTipsGwei: string[];
  builders: BuilderReport[];
  bundleTargetsSkipped?: SkippedTarget[];
  publicCopy?: PublicCopyReport;
  // Bundle with the public fallback only: true once it reached a public endpoint.
  fallbackSent?: boolean;
  fallbackNotSentReason?: FallbackNotSentReason;
} & Partial<SendAheadReport>;

/** With Not before set: the time, the first block that cannot precede it, the latest block read, and Send ahead. */
export type SendAheadReport = {
  notBefore: number;
  firstAllowedBlock: number;
  latestBlock: number;
  sendAheadBlocks: number;
};

export type BundleSendOutcome =
  | {
      kind: "included";
      mined: MinedHash;
      gasLimit: bigint;
      report: BundleReport;
      // Mined and reverted, so the wallet paid. publicCopy: the mined hash is the public copy's; lostRace
      // (public copy only): the call now reverts at that block.
      paidRevert?: { publicCopy: boolean; lostRace: boolean };
    }
  // A public copy is out and not mined by the window's end: the run is unconfirmed.
  | { kind: "public-pending"; hash: string; report: BundleReport }
  // No public RPC could be reached for the fallback: the nonce is released.
  | { kind: "fallback-refused"; report: BundleReport }
  // Only "not-checked" leaves the row pending: the bundle may still land.
  | { kind: "not-included"; reason: NotIncludedReason; report: BundleReport }
  | { kind: "no-builder-accepted"; report: BundleReport }
  // Another transaction took the nonce while the bundle waited.
  | { kind: "used-elsewhere"; report: BundleReport }
  // Not before is still too far ahead: nothing was signed or sent.
  | { kind: "waiting"; report: Partial<BundleReport> & SendAheadReport }
  // Refused before signing: nothing was signed or sent.
  | {
      kind: "refused";
      error: string;
      errorClass?: ExecutionErrorType;
      report: Partial<BundleReport>;
    };

export type BundleSendInput = {
  session: NonceSession;
  signer: ethers.Signer;
  rpcManager: RpcProviderManager;
  // The platform's endpoints when rpcManager is the user's own RPC: the verdicts that change what the
  // step's value reservation counts (landed, used elsewhere) are read there, never on the user's RPC alone.
  verdictRpc?: RpcProviderManager;
  chainId: number;
  // The block that triggered the run: targets start after the RPC reaches it.
  triggerBlock?: TriggerBlock;
  call: { from: string; to: string; data: string; value?: bigint };
  contractInterface?: ethers.Interface;
  gas: GasOverrides;
  blocks: number;
  tipIncreasePercent: number;
  // With Not before set: targets start at its first allowed block.
  sendAhead?: SendAhead;
  // Default Bundle; Bundle and public also sends the first target's transaction publicly.
  sendMode?: BundleSendMode;
  // Bundle only: "public" sends the first target's transaction (lowest tip) publicly on a real not-picked.
  fallback?: BundleFallback;
  builders: readonly BuilderEndpoint[];
  // Picked names this network has no builder for, reported as refused.
  unknownBuilders: readonly string[];
  searcher: ethers.Signer;
  workflowId: string;
  node: NonNullable<BundleRun["node"]>;
  // The step's value reservation, asked once at the signing key; the record stores it. A refusal sends nothing.
  valueLease?: ValueLease;
  // Keeps the step's row in bundle_step_runs; none outside the rollout.
  recorder?: BundleRunRecorder;
  // Read again before the public fallback: minutes may have passed since the bundle was signed.
  isHalted: () => Promise<boolean>;
  // When the run is stopped (epoch ms), if known: the hold must end before it.
  runDeadline?: number;
  // Set once signed bytes may leave the platform, with what was sent.
  progress: { sent: boolean; report?: BundleReport };
  timing?: { pollMs?: number; windowMs?: number; slotMs?: number };
};

/** The reservation the record links at `nonce`, from the step's lease; none without a value. */
async function reservationFor(
  input: BundleSendInput,
  nonce: number
): Promise<
  { allowed: true; reservationId?: string } | { allowed: false; reason: string }
> {
  return input.valueLease
    ? await input.valueLease.at({
        chainId: input.chainId,
        walletAddress: input.session.walletAddress.toLowerCase(),
        nonce,
      })
    : { allowed: true };
}

/** Signing failed (Turnkey or the local key): nothing was sent. */
export class BundleSigningError extends Error {
  override readonly name = "BundleSigningError" as const;
}

/** The bundle's nonce row could not be written: nothing was sent. */
export class BundleRecordError extends Error {
  override readonly name = "BundleRecordError" as const;
}

/** Pre-send work under the lock passed its budget: nothing was signed or sent. */
export const TOO_SLOW_ERROR =
  "Preparing the bundle took too long (the RPC or the signer was slow), so nothing was sent. Run it again.";

const TOO_SLOW: Extract<BundleSendOutcome, { kind: "refused" }> = {
  kind: "refused",
  error: TOO_SLOW_ERROR,
  errorClass: ExecutionErrorType.EXTERNAL,
  report: {},
};

/** The RPC stayed below the trigger block for the whole wait: nothing was signed or sent. */
export const TRIGGER_NOT_REACHED_ERROR =
  "The RPC has not reached the block that triggered the run, so nothing was sent. Run it again. If this keeps happening, the RPC lags the block trigger: use another RPC for this network.";

const TRIGGER_NOT_REACHED: Extract<BundleSendOutcome, { kind: "refused" }> = {
  kind: "refused",
  error: TRIGGER_NOT_REACHED_ERROR,
  errorClass: ExecutionErrorType.EXTERNAL,
  report: {},
};

/** A stretch a bundle step holds the wallet for, and what it does in it (for the refusal). */
type BundleHold = { ms: number; doing: string };

/** From before the lock: the whole step. */
export const STEP_HOLD: BundleHold = {
  ms: LONGEST_BUNDLE_HOLD_MS,
  doing: "preparing the bundle, then waiting for its blocks",
};

/** From the record: only the blocks are left to wait for. */
export const WINDOW_HOLD: BundleHold = {
  ms: MAX_BUNDLE_WINDOW_MS,
  doing: "waiting for the bundle's blocks",
};

const RUN_TIME_ADVICE =
  "Put fewer bundle steps (or loop iterations that send bundles) in one run, move the bundle step earlier in the run, or set Send as to Normal transaction.";

/**
 * The refusal when `hold` from now (plus the run's margin) would pass the
 * run's deadline: the run would be stopped with the wallet held and nothing
 * written. Undefined when there is room or no deadline is known.
 */
export function runTimeRefusal(
  runDeadline: number | undefined,
  hold: BundleHold,
  now: number = Date.now()
): string | undefined {
  if (runDeadline === undefined) {
    return;
  }
  const needMs = hold.ms + BUNDLE_RUN_MARGIN_MS;
  const leftMs = runDeadline - now;
  if (leftMs >= needMs) {
    return;
  }
  return `This run has ${Math.max(0, Math.floor(leftMs / 1000))} s left before its time limit, and the bundle step needs up to ${Math.ceil(needMs / 1000)} s from here (${hold.doing}, then finishing the run), so nothing was sent. ${RUN_TIME_ADVICE}`;
}

/** The refusal when the wait for a busy wallet ran into the run's time limit. */
export function walletBusyRefusal(
  runDeadline: number,
  waitedMs: number,
  now: number = Date.now()
): string {
  const needMs = STEP_HOLD.ms + BUNDLE_RUN_MARGIN_MS;
  return `The wallet was busy with another send on this network, and after waiting ${Math.round(waitedMs / 1000)} s for it this run has ${Math.max(0, Math.floor((runDeadline - now) / 1000))} s left before its time limit, less than the ${Math.ceil(needMs / 1000)} s the bundle step needs, so nothing was sent. Run it again once the wallet is free, keep other sends off this wallet while its bundle workflows run, or set Send as to Normal transaction.`;
}

type Simulated = { block: number; gasEstimate: bigint };

/** Every target simulated in parallel on the latest state; reverts and passed blocks are skipped. */
async function simulateTargets(
  input: BundleSendInput,
  blocks: readonly number[]
): Promise<{
  passed: Simulated[];
  skipped: SkippedTarget[];
  firstError?: unknown;
}> {
  const fixed = fixedGasLimit(input.gas.gasLimitOverride);
  const settled = await Promise.allSettled(
    blocks.map((block) =>
      simulateSendAtNextBlock(input.rpcManager, {
        chainId: input.chainId,
        gasLimit: fixed,
        contractInterface: input.contractInterface,
        tx: input.call,
        options: { targetBlock: block, triggerBlock: input.triggerBlock },
      })
    )
  );
  const passed: Simulated[] = [];
  const skipped: SkippedTarget[] = [];
  let firstError: unknown;
  for (const [index, result] of settled.entries()) {
    const block = blocks[index];
    if (result.status === "fulfilled") {
      passed.push({ block, gasEstimate: result.value.gasEstimate });
      continue;
    }
    if (
      isNextBlockSimulationUnsupported(result.reason) ||
      isTriggerBlockNotReached(result.reason)
    ) {
      throw result.reason;
    }
    if (result.reason instanceof TargetBlockPassedError) {
      skipped.push({ block, reason: "target-passed" });
      continue;
    }
    skipped.push({ block, reason: "simulation-failed" });
    firstError ??= result.reason;
  }
  return { passed, skipped, firstError };
}

async function signTargets(
  input: BundleSendInput,
  targets: readonly PlannedTarget[],
  fields: { nonce: number; gasLimit: bigint; maxFee: bigint }
): Promise<string[]> {
  // Equal tips sign to the same bytes: sign each tip once.
  const byTip = new Map<bigint, Promise<string>>();
  const signOne = async (tip: bigint): Promise<string> => {
    const populated = await input.signer.populateTransaction({
      ...input.call,
      nonce: fields.nonce,
      gasLimit: fields.gasLimit,
      maxFeePerGas: fields.maxFee,
      maxPriorityFeePerGas: tip,
      chainId: input.chainId,
      type: 2,
    });
    return await input.signer.signTransaction(populated);
  };
  try {
    return await Promise.all(
      targets.map((target) => {
        let signed = byTip.get(target.tip);
        if (!signed) {
          signed = signOne(target.tip);
          byTip.set(target.tip, signed);
        }
        return signed;
      })
    );
  } catch (error) {
    throw new BundleSigningError(getErrorMessage(error), { cause: error });
  }
}

/** Per builder over every target; picked names the network lacks are refused. */
function aggregateBuilders(
  answers: readonly BuilderAnswer[],
  unknownBuilders: readonly string[]
): BuilderReport[] {
  const reports = new Map<string, BuilderReport>();
  for (const answer of answers) {
    const report = reports.get(answer.builder) ?? {
      name: answer.builder,
      accepted: false,
    };
    if (answer.delivery === "accepted") {
      report.accepted = true;
      report.error = undefined;
    } else if (answer.delivery === "unknown" && report.accepted === false) {
      report.accepted = null;
      report.error = answer.error;
    } else if (report.accepted === false && report.error === undefined) {
      report.error = answer.error;
    }
    reports.set(answer.builder, report);
  }
  const listed = [...reports.values()].map(({ error, ...rest }) =>
    error === undefined ? rest : { ...rest, error }
  );
  return [
    ...listed,
    ...unknownBuilders.map((name) => ({
      name,
      accepted: false,
      error: "not in this network's builder list",
    })),
  ];
}

function receiptView(receipt: ethers.TransactionReceipt | null): ReceiptView {
  return receipt
    ? {
        blockNumber: receipt.blockNumber,
        status: receipt.status,
        gasUsed: receipt.gasUsed,
        gasPrice: receipt.gasPrice,
      }
    : null;
}

function inclusionReads(input: BundleSendInput): InclusionReads {
  const { rpcManager, call } = input;
  return {
    latestBlock: () =>
      rpcManager.executeWithFailover((provider) => provider.getBlockNumber()),
    minedCountAt: (block) =>
      rpcManager.executeWithFailover((provider) =>
        provider.getTransactionCount(call.from, block)
      ),
    receipt: async (hash) =>
      receiptView(
        await rpcManager.executeWithFailover((provider) =>
          provider.getTransactionReceipt(hash)
        )
      ),
  };
}

/**
 * Re-run the call on the latest state with the signed gas limit: a revert (or out of gas) means it is no longer needed.
 * So does a public copy not sent for a gas limit above the block's: it could never be mined.
 */
async function missReason(
  input: BundleSendInput,
  recorded: Pick<Recorded, "gasLimit" | "windowEnd" | "report">
): Promise<Exclude<NotIncludedReason, "not-checked">> {
  if (recorded.report.publicCopy?.error === PUBLIC_COPY_ERRORS.gasLimit) {
    return "no-longer-needed";
  }
  try {
    await beforeDeadline(
      input.rpcManager.executeWithFailover((provider) =>
        provider.call({
          ...input.call,
          gasLimit: recorded.gasLimit,
          blockTag: "latest",
        })
      ),
      recorded.windowEnd
    );
    return "not-picked";
  } catch (error) {
    // The miss is decided by the chain; an unreadable re-check only loses the detail.
    return isRevertAnswer(error) ? "no-longer-needed" : "not-picked";
  }
}

function logAfterSend(
  message: string,
  error: unknown,
  chainId: number,
  category: ErrorCategory = ErrorCategory.DATABASE
): void {
  logSystemError(category, `[Bundle] ${message}`, error, {
    plugin_name: "web3",
    action_name: "write-contract",
    chain_id: String(chainId),
  });
}

/** The checks between the gas config and signing: tip, balance, nonce = mined count. */
async function refusalBeforeSigning(
  input: BundleSendInput,
  fees: { gasLimit: bigint; maxFee: bigint; firstTip: bigint },
  nonce: number
): Promise<Extract<BundleSendOutcome, { kind: "refused" }> | undefined> {
  if (fees.firstTip <= BigInt(0)) {
    return {
      kind: "refused",
      error:
        "A bundle needs a priority fee (tip) above 0, or no builder has a reason to include it, so nothing was sent. Set Priority Fee above 0.",
      errorClass: ExecutionErrorType.USER,
      report: {},
    };
  }
  const { rpcManager, call } = input;
  // EIP-1559: a transaction is valid only if the wallet holds its worst case.
  const required = fees.gasLimit * fees.maxFee + (call.value ?? BigInt(0));
  const balance = await rpcManager.executeWithFailover((provider) =>
    provider.getBalance(call.from, "latest")
  );
  if (balance < required) {
    const shortfall = describeNativeShortfall({
      symbol: await getNativeSymbol(input.chainId),
      balance,
      required,
      holder: call.from,
    });
    input.recorder?.notSent("wallet-too-low");
    return { kind: "refused", error: shortfall.message, report: {} };
  }
  const mined = await rpcManager.executeWithFailover((provider) =>
    provider.getTransactionCount(call.from, "latest")
  );
  if (nonce > mined) {
    const stuck = await stuckPublicCopy(input, mined);
    if (stuck) {
      input.recorder?.notSent("earlier-offer-open");
    }
    return {
      kind: "refused",
      error: stuck
        ? `A public copy of an earlier bundle from this wallet (transaction ${stuck}, nonce ${mined}) is still waiting to be mined, and a bundle cannot land behind it, so nothing was sent. Run it again once that transaction is mined. While it is still in the public pool this can take up to a day: KeeperHub checks it every few minutes and stops waiting for it after a day.`
        : `An earlier transaction from this wallet (nonce ${mined}) is still waiting to be mined, and a bundle cannot land behind it, so nothing was sent. Run it again once that transaction is mined.`,
      errorClass: ExecutionErrorType.EXTERNAL,
      report: {},
    };
  }
  if (nonce < mined) {
    // A lagging node gave the session a nonce already used: the bundle could never land.
    return {
      kind: "refused",
      error:
        "The wallet's transaction count could not be read consistently (the RPC may be lagging), so nothing was sent. Run it again.",
      errorClass: ExecutionErrorType.EXTERNAL,
      report: {},
    };
  }
  return;
}

/** The hash of a bundle's public copy pending at `nonce`, so a refusal can name it; undefined when none or unreadable. */
async function stuckPublicCopy(
  input: BundleSendInput,
  nonce: number
): Promise<string | undefined> {
  try {
    return await getNonceManager().pendingPublicCopyHash(
      input.call.from,
      input.chainId,
      nonce
    );
  } catch {
    // The plain message still says what to do.
    return;
  }
}

/** Targets mined while signing are moved to the skipped list. */
async function dropPassedTargets(
  input: BundleSendInput,
  targets: readonly PlannedTarget[],
  signed: readonly string[]
): Promise<{
  targets: PlannedTarget[];
  signed: string[];
  passed: SkippedTarget[];
}> {
  let latest: number;
  try {
    latest = await input.rpcManager.executeWithFailover((provider) =>
      provider.getBlockNumber()
    );
  } catch {
    // A builder ignores a target already passed; sending it is harmless.
    return { targets: [...targets], signed: [...signed], passed: [] };
  }
  const keep = targets.flatMap((target, index) =>
    target.block > latest ? [{ target, raw: signed[index] }] : []
  );
  return {
    targets: keep.map((entry) => entry.target),
    signed: keep.map((entry) => entry.raw),
    passed: targets
      .filter((target) => target.block <= latest)
      .map((target) => ({ block: target.block, reason: "target-passed" })),
  };
}

/** The latest block's parent, read by hash so it is that block's own parent. */
async function parentOf(
  rpcManager: RpcProviderManager,
  latest: ethers.Block
): Promise<{ number: number; timestamp: number }> {
  if (latest.number === 0) {
    return { number: 0, timestamp: latest.timestamp };
  }
  const parent = await rpcManager.executeWithFailover((provider) =>
    provider.getBlock(latest.parentHash)
  );
  if (!parent) {
    throw new Error(
      "The RPC did not return the latest block's parent, so the first allowed block could not be worked out. Run it again."
    );
  }
  return { number: parent.number, timestamp: parent.timestamp };
}

/** Wait or send at `latest`, for a step with Not before set. */
async function sendAheadPlanAt(
  rpcManager: RpcProviderManager,
  chainId: number,
  latest: ethers.Block,
  options: { sendAhead: SendAhead; blocks: number }
): Promise<SendAheadPlan> {
  const gapSeconds = minBlockGapSeconds(chainId);
  if (gapSeconds === undefined) {
    // prepareBundleRoute refuses first; never plan with a guessed gap.
    throw new Error(NOT_BEFORE_UNSUPPORTED_ERROR);
  }
  return planSendAhead({
    notBefore: options.sendAhead.notBefore,
    latest: latest.number,
    parent: await parentOf(rpcManager, latest),
    gapSeconds,
    sendAheadBlocks: options.sendAhead.blocks,
    blocks: options.blocks,
  });
}

/** The check before the wallet lock: the latest block (the trigger block once reached) and the plan there. */
export async function sendAheadPlanNow(options: {
  rpcManager: RpcProviderManager;
  chainId: number;
  triggerBlock?: TriggerBlock;
  sendAhead: SendAhead;
  blocks: number;
}): Promise<{ latest: number; plan: SendAheadPlan }> {
  const wait = newTriggerWait();
  const latest = await options.rpcManager.executeWithFailover((provider) =>
    latestReaching(provider, options.chainId, options.triggerBlock, wait)
  );
  return {
    latest: latest.number,
    plan: await sendAheadPlanAt(options.rpcManager, options.chainId, latest, {
      sendAhead: options.sendAhead,
      blocks: options.blocks,
    }),
  };
}

/**
 * Send a contract call as a bundle for the next `blocks` blocks (from Not
 * before's first allowed block when set; waiting while it is too far ahead),
 * inside the caller's nonce session: simulate each target, sign one transaction per
 * target at one nonce with a rising tip, record the row, send to every
 * builder, then watch the chain until it decides or the row's window passes.
 * Once sent it never throws: an undecided end is "not-checked", row pending.
 */
export async function sendBundleInSession(
  input: BundleSendInput
): Promise<BundleSendOutcome> {
  // The session started when the lock was taken: the pre-send budget runs from then.
  const preRecordEnd = input.session.startedAt.getTime() + BUNDLE_PRE_RECORD_MS;
  try {
    return await sendInBudget(input, preRecordEnd);
  } catch (error) {
    if (error instanceof DeadlinePassedError) {
      return TOO_SLOW;
    }
    if (isTriggerBlockNotReached(error)) {
      return TRIGGER_NOT_REACHED;
    }
    throw error;
  }
}

async function sendInBudget(
  input: BundleSendInput,
  preRecordEnd: number
): Promise<BundleSendOutcome> {
  // Abandons a read past the budget, does not cancel it: its late answer is dropped.
  const inBudget = <T>(work: Promise<T>): Promise<T> =>
    beforeDeadline(work, preRecordEnd);
  const provider = input.signer.provider;
  if (!provider) {
    throw new Error("Signer has no provider");
  }
  // On a block trigger, wait for the RPC to reach that block, so no target is already mined.
  const wait = newTriggerWait();
  const latestBlock = await inBudget(
    input.rpcManager.executeWithFailover((p) =>
      latestReaching(p, input.chainId, input.triggerBlock, wait)
    )
  );
  const latest = latestBlock.number;
  let blocks = Array.from({ length: input.blocks }, (_, i) => latest + i + 1);
  let aheadReport: SendAheadReport | undefined;
  if (input.sendAhead) {
    // Worked out again under the lock, from this newer latest block.
    const plan = await inBudget(
      sendAheadPlanAt(input.rpcManager, input.chainId, latestBlock, {
        sendAhead: input.sendAhead,
        blocks: input.blocks,
      })
    );
    aheadReport = {
      notBefore: input.sendAhead.notBefore,
      firstAllowedBlock: plan.firstAllowedBlock,
      latestBlock: latest,
      sendAheadBlocks: input.sendAhead.blocks,
    };
    if (plan.kind === "waiting") {
      return { kind: "waiting", report: aheadReport };
    }
    blocks = plan.targets;
  }
  const firstTarget = blocks[0];

  const simulated = await inBudget(simulateTargets(input, blocks));
  if (simulated.passed.length === 0) {
    if (simulated.firstError !== undefined) {
      throw simulated.firstError;
    }
    return {
      kind: "refused",
      error:
        "Every target block was mined before its check finished, so nothing was sent. The RPC may be lagging; run it again.",
      errorClass: ExecutionErrorType.EXTERNAL,
      report: { bundleTargetsSkipped: simulated.skipped, ...aheadReport },
    };
  }

  const estimates = simulated.passed.map((target) => target.gasEstimate);
  const strategy = getGasStrategy();
  const [gasConfig, tipLimit] = await inBudget(
    Promise.all([
      strategy.getGasConfig(
        provider,
        estimates.reduce((max, gas) => (gas > max ? gas : max)),
        input.chainId,
        input.gas.multiplierOverride,
        input.gas.gasLimitOverride,
        input.rpcManager,
        input.gas.priorityFeeOverride,
        input.gas.maxFeeOverride
      ),
      strategy.priorityFeeLimit(input.chainId),
    ])
  );
  const passedBlocks = simulated.passed.map((target) => target.block);
  const parent =
    latestBlock.baseFeePerGas === null ||
    latestBlock.baseFeePerGas === undefined
      ? null
      : {
          baseFee: latestBlock.baseFeePerGas,
          gasUsed: latestBlock.gasUsed,
          gasLimit: latestBlock.gasLimit,
        };
  // Raise the cap so later tips are paid as planned, held to Max Fee (or the most it may be).
  const raisedMaxFee = maxFeeForTips({
    estimatedMaxFee: gasConfig.maxFeePerGas,
    firstTip: gasConfig.maxPriorityFeePerGas,
    increasePercent: input.tipIncreasePercent,
    latest,
    blocks: passedBlocks,
    tipLimit,
    parent,
    firstTarget,
  });
  const feeCeiling = input.gas.maxFeeOverride ?? MAX_FEE_WEI;
  const maxFee = raisedMaxFee < feeCeiling ? raisedMaxFee : feeCeiling;
  const userMaxFeeBinds =
    input.gas.maxFeeOverride !== undefined &&
    raisedMaxFee >= input.gas.maxFeeOverride;
  const plan = planTips({
    latest,
    parent,
    firstTip: gasConfig.maxPriorityFeePerGas,
    maxFee,
    increasePercent: input.tipIncreasePercent,
    blocks: passedBlocks,
    tipLimit,
    firstTarget,
  });
  const skipped = [...simulated.skipped, ...plan.skipped];
  if (plan.targets.length === 0) {
    // A revert on some targets says more than the fee on the rest.
    if (simulated.firstError !== undefined) {
      throw simulated.firstError;
    }
    // Past latest + 1 the base fee is a worst case: a later run, nearer U, may fit the cap.
    if (aheadReport && firstTarget > latest + 1) {
      input.recorder?.notSent("gas-too-high");
      return {
        kind: "waiting",
        report: { bundleTargetsSkipped: sortedSkips(skipped), ...aheadReport },
      };
    }
    input.recorder?.notSent("gas-too-high");
    return {
      kind: "refused",
      error: maxFeeRefusal(maxFee, plan.lowestSkippedBaseFee, userMaxFeeBinds),
      // The base fee moved past the cap: a network failure, so failOnError=false softens it.
      errorClass: ExecutionErrorType.EXTERNAL,
      report: { bundleTargetsSkipped: sortedSkips(skipped), ...aheadReport },
    };
  }

  const nonceManager = getNonceManager();
  const nonce = nonceManager.getNextNonce(input.session);
  const refusal = await inBudget(
    refusalBeforeSigning(
      input,
      {
        gasLimit: gasConfig.gasLimit,
        maxFee,
        firstTip: gasConfig.maxPriorityFeePerGas,
      },
      nonce
    )
  );
  if (refusal) {
    return { ...refusal, report: { ...refusal.report, ...aheadReport } };
  }
  const reserved = await reservationFor(input, nonce);
  if (!reserved.allowed) {
    if (reserved.reason !== ORG_HALTED_REASON) {
      input.recorder?.notSent("value-cap");
    }
    return {
      kind: "refused",
      error: reserved.reason,
      errorClass: ExecutionErrorType.USER,
      report: { ...aheadReport },
    };
  }
  if (Date.now() >= preRecordEnd) {
    return TOO_SLOW;
  }
  // With a fixed fee the claim returns at once and nothing waits for it; a fee with limits returns a promise.
  const [allSigned] = await inBudget(
    Promise.all([
      signTargets(input, plan.targets, {
        nonce,
        gasLimit: gasConfig.gasLimit,
        maxFee,
      }),
      input.recorder?.claim({
        chainId: input.chainId,
        walletAddress: input.session.walletAddress,
        nonce,
        lastTargetBlock: Math.max(...plan.targets.map(({ block }) => block)),
        tipWei: plan.targets[0].tip,
        maxFeeWei: maxFee,
        projectedBaseFeeWei:
          parent &&
          projectedBaseFee(
            nextBaseFee(parent),
            Math.max(...plan.targets.map(({ block }) => block)) - latest - 1
          ),
        gasEstimate: estimates.reduce((max, gas) => (gas > max ? gas : max)),
        gasLimit: gasConfig.gasLimit,
      }),
    ])
  );
  const live = await inBudget(
    dropPassedTargets(input, plan.targets, allSigned)
  );
  skipped.push(...live.passed);
  const skippedField = {
    ...(skipped.length > 0 && { bundleTargetsSkipped: sortedSkips(skipped) }),
    ...aheadReport,
  };
  if (live.targets.length === 0) {
    return {
      kind: "refused",
      error:
        "Every target block was mined while the bundle was being signed, so nothing was sent. Run it again.",
      errorClass: ExecutionErrorType.EXTERNAL,
      report: skippedField,
    };
  }

  const hashes = [...new Set(live.signed.map((raw) => ethers.keccak256(raw)))];
  const lastTarget = Math.max(...live.targets.map((target) => target.block));
  // The last check before anything leaves: the hold must stay within its budget.
  if (Date.now() >= preRecordEnd) {
    return TOO_SLOW;
  }
  // And within the run: once recorded, the row holds the nonce for its window.
  const outOfTime = runTimeRefusal(input.runDeadline, WINDOW_HOLD);
  if (outOfTime) {
    return {
      kind: "refused",
      error: outOfTime,
      errorClass: ExecutionErrorType.USER,
      report: skippedField,
    };
  }
  const { recorder } = input;
  let stepHashes: string[];
  try {
    stepHashes = await nonceManager.recordBundle(input.session, nonce, {
      hashes,
      lastTargetBlock: lastTarget,
      workflowId: input.workflowId,
      gasPrice: maxFee.toString(),
      node: input.node,
      ...(reserved.reservationId && {
        valueReservationId: reserved.reservationId,
      }),
      ...(recorder && {
        inTransaction: (tx) =>
          recorder.signed(
            tx,
            live.targets.map((target, index) => ({
              number: target.block,
              tipWei: target.tip.toString(),
              hash: ethers.keccak256(live.signed[index]),
            }))
          ),
      }),
    });
  } catch (error) {
    throw new BundleRecordError(getErrorMessage(error), { cause: error });
  }
  // Set a few ms after the row's submittedAt, so the watch ends just after the row's window (harmless).
  const windowEnd =
    Date.now() + (input.timing?.windowMs ?? MAX_BUNDLE_WINDOW_MS);
  const report: BundleReport = {
    targetBlocks: live.targets.map((target) => target.block),
    targetTipsGwei: live.targets.map((target) => toGwei(target.tip)),
    builders: [],
    ...skippedField,
  };
  input.progress.sent = true;
  input.progress.report = report;

  const recorded: Recorded = {
    nonce,
    hashes,
    stepHashes: [...new Set([...hashes, ...stepHashes])],
    scanFrom: Math.max(0, latest - BUNDLE_WINDOW_MARGIN_BLOCKS),
    lastTarget,
    windowEnd,
    targets: live.targets,
    signed: live.signed,
    gasLimit: gasConfig.gasLimit,
    report,
    // Only a Not before still ahead of the chain; 0 or a past time adds nothing.
    ...(input.sendAhead &&
      input.sendAhead.notBefore > latestBlock.timestamp && {
        minTimestamp: input.sendAhead.notBefore,
      }),
  };
  try {
    return await afterRecord(input, recorded);
  } catch (error) {
    // Never release the lock while a target can land; the row stays pending.
    logAfterSend(
      "The bundle's outcome could not be decided",
      error,
      input.chainId,
      ErrorCategory.WORKFLOW_ENGINE
    );
    await waitPastTargets(input, lastTarget, windowEnd);
    return undecidedOutcome(recorded);
  }
}

/** The window passed undecided: pending with the public copy's hash once one is out, else not-checked. */
function undecidedOutcome(recorded: Recorded): BundleSendOutcome {
  if (recorded.publicHash) {
    return {
      kind: "public-pending",
      hash: recorded.publicHash,
      report: recorded.report,
    };
  }
  return {
    kind: "not-included",
    reason: "not-checked",
    report: recorded.report,
  };
}

/** Hold the lock until the chain passes the targets (healthy chain) or the window ends. */
async function waitPastTargets(
  input: BundleSendInput,
  lastTarget: number,
  windowEnd: number
): Promise<void> {
  const pollMs = watchPollMsOf(input);
  while (Date.now() < windowEnd) {
    try {
      const latest = await beforeDeadline(
        input.rpcManager.executeWithFailover((provider) =>
          provider.getBlockNumber()
        ),
        windowEnd
      );
      if (latest > lastTarget + BUNDLE_WINDOW_MARGIN_BLOCKS) {
        return;
      }
    } catch {
      // Unreadable: keep holding until the window ends.
    }
    await sleepFor(Math.min(pollMs, windowEnd - Date.now()));
  }
}

// Advice only when the user's own Max Fee set the cap. Otherwise the cap was
// held at MAX_FEE_GWEI: with a base fee known, the estimate cannot leave a target out.
function maxFeeRefusal(
  maxFee: bigint,
  projected: bigint | undefined,
  userMaxFeeBinds: boolean
): string {
  const reach =
    projected === undefined
      ? "the base fee the target blocks may reach"
      : `the base fee the target blocks may reach (${groupedGwei(projected)} gwei)`;
  if (userMaxFeeBinds) {
    // At the highest Max Fee a user may set, raising it is not possible.
    const advice =
      maxFee >= MAX_FEE_WEI
        ? "Run it again when the base fee is lower; scheduled runs try again on their own."
        : "Raise the max fee or leave it empty.";
    return `Max fee ${groupedGwei(maxFee)} gwei is below ${reach}, so nothing was sent. ${advice}`;
  }
  return `The fee cap of ${groupedGwei(maxFee)} gwei, the most a bundle step signs, is below ${reach}, so nothing was sent. Run it again when the base fee is lower; scheduled runs try again on their own.`;
}

// Gwei with thousands separators ("10,000", "1,234.5").
function groupedGwei(wei: bigint): string {
  const [whole, fraction] = toGwei(wei).split(".");
  const grouped = BigInt(whole).toLocaleString("en-US");
  return fraction === undefined ? grouped : `${grouped}.${fraction}`;
}

function sortedSkips(skipped: SkippedTarget[]): SkippedTarget[] {
  return [...skipped].sort((a, b) => a.block - b.block);
}

export type Recorded = {
  nonce: number;
  hashes: string[];
  // This send's hashes first, then the ones this step signed at this nonce before.
  stepHashes: string[];
  // The oldest block the transaction that used the nonce can be in.
  scanFrom: number;
  lastTarget: number;
  windowEnd: number;
  targets: PlannedTarget[];
  signed: string[];
  gasLimit: bigint;
  report: BundleReport;
  minTimestamp?: number;
  // Set once a public copy went out (accepted or unclear): the watch then runs to the window end.
  publicHash?: string;
};

/** The answer as counted: a throttled or unsent request apart from the rest. */
export function builderAnswerLabel(answer: BuilderAnswer): BuilderAnswerLabel {
  if (answer.notSent) {
    return "not_sent";
  }
  return answer.rateLimited ? "rate_limited" : answer.delivery;
}

function isPublicMode(input: BundleSendInput): boolean {
  return input.sendMode === SEND_MODE.BUNDLE_AND_PUBLIC;
}

function fallbackOn(input: BundleSendInput): boolean {
  return !isPublicMode(input) && input.fallback === BUNDLE_FALLBACK.PUBLIC;
}

async function afterRecord(
  input: BundleSendInput,
  recorded: Recorded
): Promise<BundleSendOutcome> {
  const { nonce, report } = recorded;
  markBroadcast();
  let answers: BuilderAnswer[] | undefined;
  try {
    const perTarget = await Promise.all(
      recorded.targets.map((target, index) =>
        sendBundle({
          builders: input.builders,
          signedTxs: [recorded.signed[index]],
          targetBlock: target.block,
          searcher: input.searcher,
          ...(recorded.minTimestamp !== undefined && {
            minTimestamp: recorded.minTimestamp,
          }),
        })
      )
    );
    for (const [index, target] of recorded.targets.entries()) {
      input.recorder?.answered(target.block, perTarget[index]);
    }
    answers = perTarget.flat();
  } catch (error) {
    // Some builders may have the bundle: watch the chain as if they all do.
    logAfterSend(
      "Sending the bundle failed part way",
      error,
      input.chainId,
      ErrorCategory.EXTERNAL_SERVICE
    );
  }
  for (const answer of answers ?? []) {
    const label = builderAnswerLabel(answer);
    logInfo("[Bundle] Builder answered", {
      builder: answer.builder,
      delivery: answer.delivery,
      answer: label,
      chain_id: String(input.chainId),
    });
    recordBuilderAnswer(input.chainId, answer.builder, label);
  }
  report.builders = aggregateBuilders(answers ?? [], input.unknownBuilders);
  // Only a refusal or an unsent request holds nothing: a rate-limited builder may have forwarded it, so it is watched.
  const noneAccepted =
    answers !== undefined &&
    answers.length > 0 &&
    answers.every((answer) => answer.delivery === "refused");

  if (isPublicMode(input)) {
    // The first target's transaction, once its block is next; its result decides even with no builder.
    const copy = await sendPublicCopy(input, recorded, "with-bundle", 0);
    // Another transaction holds the nonce and no builder has the bundle: nothing to watch for.
    if (copy.kind === "nonce-used" && noneAccepted) {
      return await settleUsedElsewhere(input, recorded);
    }
    // Another pooled transaction may hold the nonce while builders still hold the bundle: the watch decides.
    if (copy.kind === "out" || copy.kind === "nonce-used") {
      return await watchAndSettle(input, recorded);
    }
    // Nothing can land: the call now fails as signed and no builder holds the bundle, or the first
    // target's copy (every copy signs one gas limit) is above the network's limit (no builder can include it).
    if (
      copy.kind === "not-sent" &&
      (copy.reason === "gas-limit-too-high" ||
        (noneAccepted && copy.reason === "no-longer-needed"))
    ) {
      await dropNonce(input, nonce, "no-longer-needed");
      return { kind: "not-included", reason: "no-longer-needed", report };
    }
  }
  if (noneAccepted) {
    if (fallbackOn(input)) {
      report.fallbackSent = false;
      report.fallbackNotSentReason = "no-builder-accepted";
    }
    await dropNonce(input, nonce, "no-builder-accepted");
    return { kind: "no-builder-accepted", report };
  }
  return await watchAndSettle(input, recorded);
}

function watchOptions(input: BundleSendInput, recorded: Recorded) {
  return {
    nonce: recorded.nonce,
    hashes: recorded.hashes,
    lastTarget: recorded.lastTarget,
    pollMs: watchPollMsOf(input),
    windowEnd: recorded.windowEnd,
    publicOut: recorded.publicHash !== undefined,
  };
}

async function watchAndSettle(
  input: BundleSendInput,
  recorded: Recorded
): Promise<BundleSendOutcome> {
  const reads = inclusionReads(input);
  if (fallbackOn(input) && recorded.publicHash === undefined) {
    // The fallback's check starts on the first miss; the watch goes on from `state` to confirm it.
    const state: WatchState = {};
    const first = await watchInclusion(
      { ...watchOptions(input, recorded), stopAtFirstMiss: true },
      reads,
      undefined,
      state
    );
    return first.kind === "miss-pending"
      ? await missWithFallback(input, recorded, state)
      : await settleWatch(input, first, recorded);
  }
  return await settleWatch(
    input,
    await watchInclusion(watchOptions(input, recorded), reads),
    recorded
  );
}

/**
 * A fallback not sent after a first miss: the nonce is dropped only once the watch confirms the miss. Undecided (here or
 * in the used-elsewhere recheck) keeps the nonce and the reason; included or used elsewhere carry no fallback fields.
 */
async function confirmMiss(
  input: BundleSendInput,
  recorded: Recorded,
  state: WatchState,
  why: FallbackNotSentReason,
  drop: () => Promise<BundleSendOutcome>
): Promise<BundleSendOutcome> {
  const watched = await watchInclusion(
    watchOptions(input, recorded),
    inclusionReads(input),
    undefined,
    state
  );
  if (watched.kind === "not-included" || watched.kind === "undecided") {
    notSent(recorded.report, why);
    return watched.kind === "not-included"
      ? await drop()
      : undecidedOutcome(recorded);
  }
  const settled = await settleWatch(input, watched, recorded);
  if (settled.kind === "not-included") {
    // Used elsewhere without proof: undecided, so the check's reason stays.
    notSent(recorded.report, why);
  }
  return settled;
}

function notSent(report: BundleReport, why: FallbackNotSentReason): void {
  report.fallbackSent = false;
  report.fallbackNotSentReason = why;
}

async function settleWatch(
  input: BundleSendInput,
  watched: SettledInclusion,
  recorded: Recorded
): Promise<BundleSendOutcome> {
  const { nonce, report } = recorded;
  switch (watched.kind) {
    case "included": {
      try {
        // Only a receipt-backed hash confirms the nonce; seen only on the user's RPC, the row stays
        // pending and the next session or the sweep confirms it from the platform's endpoints.
        if (await verdictSees(input, watched.mined.hash, recorded.windowEnd)) {
          await getNonceManager().confirmNonce(
            input.session,
            nonce,
            watched.mined.hash
          );
        }
      } catch (error) {
        // The next session's reconcile confirms it from the row's hashes.
        logAfterSend(
          "Could not confirm a landed bundle's nonce",
          error,
          input.chainId
        );
      }
      return {
        kind: "included",
        mined: watched.mined,
        gasLimit: recorded.gasLimit,
        report,
        ...(!watched.mined.succeeded && {
          paidRevert: await paidRevertOf(input, watched.mined, recorded),
        }),
      };
    }
    case "not-included": {
      // With the fallback on, a miss comes through missWithFallback (the watch stops at its first read).
      // The window end on purpose: a miss decided in the last poll skips the re-check (not-picked).
      const reason = await missReason(input, recorded);
      await dropNonce(input, nonce, reason);
      return { kind: "not-included", reason, report };
    }
    case "used-elsewhere":
      return await settleUsedElsewhere(input, recorded);
    default:
      // The window passed undecided: the row stays pending for reconcile.
      if (fallbackOn(input) && recorded.publicHash === undefined) {
        report.fallbackSent = false;
        report.fallbackNotSentReason = "not-checked";
      }
      return undecidedOutcome(recorded);
  }
}

/**
 * Any mined revert cost the wallet gas. Its hash is the public copy's, or a builder included a bundle
 * transaction although it reverts (or the signed transaction was mined outside the bundle): that one is
 * logged with the block's miner and extraData and counted, so the operator can find the builder.
 */
async function paidRevertOf(
  input: BundleSendInput,
  mined: MinedHash,
  recorded: Recorded
): Promise<{ publicCopy: boolean; lostRace: boolean }> {
  if (
    recorded.publicHash !== undefined &&
    mined.hash.toLowerCase() === recorded.publicHash.toLowerCase()
  ) {
    return {
      publicCopy: true,
      lostRace: await lostRace(input, mined, recorded.gasLimit),
    };
  }
  const platform = await platformRevert(input, mined);
  const blockRpc = platform
    ? (input.verdictRpc ?? input.rpcManager)
    : input.rpcManager;
  await reportPaidRevert(
    input.chainId,
    platform ?? mined,
    (block) =>
      blockRpc.executeWithFailover((provider) => provider.getBlock(block)),
    platform ? "platform" : "user-rpc"
  );
  return { publicCopy: false, lostRace: false };
}

/**
 * The revert as the platform's endpoints read it: the given one without a separate verdict RPC, else that RPC's
 * own reverted receipt of the hash; undefined when it does not show one (the user's RPC alone said so).
 */
async function platformRevert(
  input: BundleSendInput,
  mined: MinedHash
): Promise<MinedHash | undefined> {
  const { verdictRpc } = input;
  if (!verdictRpc) {
    return mined;
  }
  try {
    const receipt = receiptView(
      await beforeDeadline(
        verdictRpc.executeWithFailover((provider) =>
          provider.getTransactionReceipt(mined.hash)
        ),
        Date.now() + VERDICT_RECEIPT_MS
      )
    );
    return receipt && receipt.status === 0
      ? minedOf(mined.hash, receipt)
      : undefined;
  } catch {
    return;
  }
}

// How long a landing seen on the user's RPC waits for the platform's receipt before the row is left pending.
const VERDICT_RECEIPT_MS = 5000;

/** Whether the verdict endpoints have this hash's receipt; true without a separate verdict RPC. */
async function verdictSees(
  input: BundleSendInput,
  hash: string,
  windowEnd: number
): Promise<boolean> {
  const { verdictRpc } = input;
  if (!verdictRpc) {
    return true;
  }
  try {
    const receipt = await beforeDeadline(
      verdictRpc.executeWithFailover((provider) =>
        provider.getTransactionReceipt(hash)
      ),
      Math.min(Date.now() + VERDICT_RECEIPT_MS, windowEnd)
    );
    return receipt !== null;
  } catch {
    return false;
  }
}

/** Used elsewhere only on proof; undecided with a public copy out stays pending on it. */
async function settleUsedElsewhere(
  input: BundleSendInput,
  recorded: Recorded
): Promise<BundleSendOutcome> {
  const outcome = await recheckUsedElsewhere(input, recorded);
  return outcome.kind === "not-included" && outcome.reason === "not-checked"
    ? undecidedOutcome(recorded)
    : outcome;
}

/**
 * "Send publicly if still needed" on a first miss: one send check, then the lowest-tip copy goes out on a pass with two
 * slots left; a copy not sent drops the nonce only once confirmMiss confirms the miss.
 */
async function missWithFallback(
  input: BundleSendInput,
  recorded: Recorded,
  state: WatchState
): Promise<BundleSendOutcome> {
  const { nonce, report } = recorded;
  let check: StillNeeded = "unchecked";
  try {
    const head = await beforeDeadline(
      input.rpcManager.executeWithFailover((provider) =>
        provider.getBlockNumber()
      ),
      recorded.windowEnd
    );
    check = await stillNeeded(input, recorded, head, recorded.windowEnd);
  } catch {
    // Unreadable: not checked, nothing sent.
  }
  const endNotSent = async (
    why: FallbackNotSentReason
  ): Promise<BundleSendOutcome> =>
    await confirmMiss(input, recorded, state, why, async () => {
      // Unchecked: never "would still have worked"; the dropped row is still watched for a late landing.
      if (why === "check-failed") {
        await dropNonce(input, nonce);
        return { kind: "not-included", reason: "not-checked", report };
      }
      // A gas limit above the block's could never be mined: no longer needed as signed.
      const reason =
        check === "no-longer-needed" || check === "gas-limit-too-high"
          ? "no-longer-needed"
          : "not-picked";
      await dropNonce(input, nonce, reason);
      return { kind: "not-included", reason, report };
    });
  if (check === "gas-limit-too-high") {
    return await endNotSent("gas-limit-too-high");
  }
  if (check !== "pass") {
    return await endNotSent(
      check === "no-longer-needed" ? "no-longer-needed" : "check-failed"
    );
  }
  if (recorded.windowEnd - Date.now() < 2 * slotMsOf(input)) {
    return await endNotSent("window-ending");
  }
  // The first target's transaction, the lowest tip: one fee cap signs every target, so the tip alone differs.
  const first = 0;
  // Under the lock: an unanswered read must leave the send its last slot, never hold past the window.
  const fee = await feeCoversNextBlock(
    input,
    recorded.signed[first],
    recorded.windowEnd - 2 * slotMsOf(input)
  );
  if (fee !== "covers") {
    return await endNotSent(
      fee === "below" ? "max-fee-below-base-fee" : "check-failed"
    );
  }
  if (await input.isHalted()) {
    return await endNotSent("organization-halted");
  }
  // Safe before the miss is confirmed: every target is signed at this one nonce, so a landed bundle leaves the copy none.
  const copy = await sendPublicCopy(input, recorded, "fallback", first, {
    checked: true,
  });
  switch (copy.kind) {
    case "out":
      report.fallbackSent = true;
      return await watchAndSettle(input, recorded);
    case "refused":
      return await confirmMiss(input, recorded, state, "refused", async () => {
        await dropNonce(input, nonce, "fallback-refused");
        return { kind: "fallback-refused", report };
      });
    case "nonce-used": {
      // Ours used it after all: Success with no fallback fields.
      const settled = await settleUsedElsewhere(input, recorded);
      if (settled.kind !== "included") {
        notSent(report, "nonce-used");
      }
      return settled;
    }
    default:
      return await endNotSent(copy.reason);
  }
}

type RecheckReads = BlockReads & {
  receipt: (hash: string) => Promise<ReceiptView>;
};

/** The verdict endpoints' fallback when there is one, else their primary with failover. */
function recheckReads(input: BundleSendInput): RecheckReads {
  const rpcManager = input.verdictRpc ?? input.rpcManager;
  const fallback = rpcManager.getFallbackProvider();
  if (fallback) {
    return {
      receipt: async (hash) =>
        receiptView(await fallback.getTransactionReceipt(hash)),
      head: () => fallback.getBlockNumber(),
      block: (block) => fallback.getBlock(block, true),
    };
  }
  return {
    receipt: async (hash) =>
      receiptView(
        await rpcManager.executeWithFailover((provider) =>
          provider.getTransactionReceipt(hash)
        )
      ),
    head: () =>
      rpcManager.executeWithFailover((provider) => provider.getBlockNumber()),
    block: (block) =>
      rpcManager.executeWithFailover((provider) =>
        provider.getBlock(block, true)
      ),
  };
}

/**
 * Used elsewhere only on proof: a transaction from the wallet mined at this
 * nonce whose hash this step never signed; the row is confirmed with it. This
 * step's receipts are read again first (a lagging index must not fail a
 * landing); without proof the row stays pending for the sweep. Counts alone
 * never decide it.
 */
async function recheckUsedElsewhere(
  input: BundleSendInput,
  recorded: Recorded
): Promise<BundleSendOutcome> {
  const undecided: BundleSendOutcome = {
    kind: "not-included",
    reason: "not-checked",
    report: recorded.report,
  };
  const reads = recheckReads(input);
  const ours = new Set(recorded.stepHashes.map((hash) => hash.toLowerCase()));
  let found: { mined?: MinedHash; usedBy?: string };
  try {
    // The window end on purpose: a decision in the watch's last poll skips this (not-checked).
    found = await beforeDeadline(
      (async () => {
        const { mined } = await findMinedHash(
          recorded.stepHashes,
          reads.receipt
        );
        if (mined) {
          return { mined };
        }
        return {
          usedBy: await hashAtNonce(
            reads,
            input.call.from,
            recorded.nonce,
            recorded.scanFrom,
            recorded.windowEnd
          ),
        };
      })(),
      recorded.windowEnd
    );
  } catch (error) {
    logWarn("[Bundle] The nonce's use could not be read; left for reconcile", {
      chain_id: String(input.chainId),
      error: error instanceof Error ? error.name : "unknown",
    });
    return undecided;
  }
  if (found.mined) {
    return await settleWatch(
      input,
      { kind: "included", mined: found.mined },
      recorded
    );
  }
  if (found.usedBy === undefined || ours.has(found.usedBy)) {
    // Not found, or ours without a receipt yet: the sweep settles it.
    return undecided;
  }
  try {
    // Proof the nonce is used: the held value stops counting (value-ledger).
    await getNonceManager().confirmNonce(
      input.session,
      recorded.nonce,
      found.usedBy
    );
  } catch (error) {
    // Left pending, the value counts until the next session or the sweep settles it.
    logAfterSend(
      "Could not confirm a nonce another transaction used",
      error,
      input.chainId
    );
  }
  return { kind: "used-elsewhere", report: recorded.report };
}

async function dropNonce(
  input: BundleSendInput,
  nonce: number,
  missed?: BundleMiss
): Promise<void> {
  try {
    await getNonceManager().markNonceDropped(input.session, nonce, missed);
  } catch (error) {
    // Left pending, the row is dropped by reconcile once its window closes.
    logAfterSend(
      "Could not release a missed bundle's nonce",
      error,
      input.chainId
    );
  }
}
