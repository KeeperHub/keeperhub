import "server-only";

import { and, asc, desc, eq, isNotNull, lt, type SQL, sql } from "drizzle-orm";
import { writeRunEnd } from "@/lib/billing/payg/refund";
import { db } from "@/lib/db";
import {
  type DirectExecution,
  type DirectExecutionReceiptEntry,
  directExecutions,
  type TransactionHashEntry,
  workflowExecutions,
} from "@/lib/db/schema";
import {
  classifyExecutionError,
  type ExecutionErrorClassification,
} from "@/lib/errors/classify";
import { ExecutionErrorType } from "@/lib/errors/execution-error-type";
import {
  type ErrorStatus,
  statusForErrorType,
} from "@/lib/errors/execution-status";
import { isFundingShortfall } from "@/lib/errors/funding-shortfall";
import { ErrorCategory, logInfo, logSystemWarn, logWarn } from "@/lib/logging";
import {
  recordWorkflowExecutionError,
  recordWorkflowExecutionFinished,
  recordWorkflowExecutionSkipped,
} from "@/lib/metrics/collectors/prometheus";
import { NA_ERROR_TYPE } from "@/lib/metrics/metric-constants";
import { resolveOrgSlugForCounter } from "@/lib/metrics/org-slug.server";
import { rpcScopeForOrganization } from "@/lib/rpc/engine";
import type { RpcScope } from "@/lib/rpc/engine/types";
import { DAY_MS } from "@/lib/utils/duration";
import {
  type CopyHashes,
  type EndedPublicCopy,
  endedPublicCopyFor,
  minedBundleHashFor,
  noneConfirmedSql,
} from "@/lib/web3/bundles/bundle-history";
import { sweepBundleTraces } from "@/lib/web3/bundles/bundle-trace";
import {
  type LateBundleSweep,
  sweepLateBundles,
} from "@/lib/web3/bundles/late-landing-sweep";
import { isBundleAutoFeeActive } from "@/lib/web3/bundles/rollout";
import { sweepBundleRuns } from "@/lib/web3/bundles/run-settle";
import {
  describeVerificationFailure,
  hasUnreadableReceipt,
  verifyExecutionReceipts,
} from "@/lib/web3/verify-receipt";
import { findOrganizationIdForExecution } from "@/lib/workflow/executor/helpers";
import { mergeReceiptResults } from "@/lib/workflow/executor/logging";
import {
  type RunOutcome,
  type RunOutcomeSignals,
  runOutcomeCode,
  runOutcomeOf,
  runOutcomeReason,
  skippedMetricReason,
} from "@/lib/workflow/executor/run-outcome";
import {
  NEVER_MINED_RUN_ERROR,
  type PublicCopyEnd,
  publicCopyNotLandedReason,
  type RunOutcomeCode,
} from "@/lib/workflow/executor/run-outcome-keys";
import { loadSuccessLogFacts } from "@/lib/workflow/executor/success-log-facts";
import { freeRunBilling } from "@/lib/workflow/switch-off-billing";

/**
 * Settles executions left in `unconfirmed`: a transaction was broadcast but
 * the chain had not yet told us whether it landed by the time the request had
 * to answer. Covers direct executions and workflow runs alike.
 *
 * Holding these open is the point. Reporting a broadcast as failed is what
 * makes a caller retry an action that already moved funds, so the row keeps its
 * hash and stays non-terminal until the chain is conclusive, or until enough
 * time has passed that a transaction still absent from every endpoint can only
 * have been dropped.
 */

// How long a broadcast can stay unseen before we accept it never landed. Well
// past any realistic mempool eviction, because concluding "dropped" for a
// transaction that later mines is the expensive direction to be wrong in.
const DROPPED_AFTER_MS = DAY_MS;
// Give the write path's own retries room to finish before re-reading.
const MIN_AGE_MS = 30 * 1000;
// Upper bound on the rows one run reads newest-first. It bounds memory only;
// the work a run does is bounded by the time budget below.
const DEFAULT_MAX_ROWS = 2000;
// Once the eligible set exceeds DEFAULT_MAX_ROWS the newest-first read can
// never reach its tail, and the tail is exactly the set old enough to reach the
// 24h dropped verdict and leave. So every run also reads a small oldest-first
// slice and examines it before the newest-first sweep, which drains that tail
// at a bounded rate however large the backlog grows.
const OLDEST_SLICE_ROWS = 100;
// Wall-clock budget for one run. The CronJob fires every two minutes with
// concurrencyPolicy Forbid, and a receipt lookup against an endpoint that times
// out instead of answering can take tens of seconds, so without a budget one
// unreachable chain would keep a run going indefinitely and every other row
// would wait behind it.
const DEFAULT_TIME_BUDGET_MS = 60 * 1000;
// A sixth of the budget.
const RUN_SWEEP_SHARE = 6;

export type ReconcileSummary = {
  examined: number;
  completed: number;
  failed: number;
  // Rows this run did not move to a terminal state: still open, or settled by
  // another writer before this run's guarded update reached them.
  stillUnconfirmed: number;
  // Eligible rows the run did not reach before its time budget ran out.
  deferred: number;
};

export type ReconcileReport = {
  direct: ReconcileSummary;
  workflows: ReconcileSummary;
  lateBundles: LateBundleSweep;
};

type SettleOutcome = "completed" | "failed" | "unconfirmed";

type SettledStatus = "success" | RunOutcome | ErrorStatus;

type UnconfirmedDirectExecution = Pick<
  DirectExecution,
  | "id"
  | "organizationId"
  | "transactionHash"
  | "network"
  | "receipts"
  | "createdAt"
>;

type UnconfirmedWorkflowExecution = {
  id: string;
  workflowId: string;
  organizationId: string | null;
  transactionHashes: TransactionHashEntry[] | null;
  startedAt: Date;
  // KEEP-1281: which way this row entered `unconfirmed`.
  //
  // The finalizer writes a classification only when the run had a failure of
  // its own (a step errored) and is being held open solely because one of its
  // broadcasts is unreadable. A run held open by the KEEP-966 success gate --
  // no step failure, just a receipt it could not read -- carries null here, by
  // the same rule that says an unread receipt is not an error outcome.
  //
  // So a non-null errorType means "this run has already failed"; the chain can
  // only tell us what happened to its transaction, never that the run
  // succeeded. `error` is the failure to restore when it settles.
  errorType: string | null;
  errorCategory: string | null;
  error: string | null;
  // As finalize wrote it; a settle that frees a run (paused, or let through by the skip_if_running switch) needs it unpaid.
  gasUsedWei: string | null;
  // Set when the stored classification is replaced at settle; the settle writes it.
  reclassified?: ExecutionErrorClassification;
};

function emptySummary(): ReconcileSummary {
  return {
    examined: 0,
    completed: 0,
    failed: 0,
    stillUnconfirmed: 0,
    deferred: 0,
  };
}

function tally(summary: ReconcileSummary, outcome: SettleOutcome): void {
  if (outcome === "completed") {
    summary.completed += 1;
  } else if (outcome === "failed") {
    summary.failed += 1;
  } else {
    summary.stillUnconfirmed += 1;
  }
}

function resolveChainId(execution: UnconfirmedDirectExecution): number | null {
  const fromReceipt = execution.receipts.find(
    (receipt) => receipt.chainId !== undefined
  )?.chainId;
  if (fromReceipt !== undefined) {
    return fromReceipt;
  }
  const parsed = Number(execution.network);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function toReceiptEntries(
  results: Awaited<ReturnType<typeof verifyExecutionReceipts>>["results"]
): DirectExecutionReceiptEntry[] {
  return results.map((result) => ({
    hash: result.hash,
    chainId: result.chainId,
    verified: result.verified,
    receiptStatus: result.status,
    blockNumber: result.blockNumber,
    gasUsed: result.gasUsed,
    verifiedAt: result.verifiedAt,
  }));
}

// Every write below is guarded on the row still being unconfirmed, so a run
// never overwrites a verdict something else reached first. Reports whether this
// call performed the transition, so a run that lost the race does not tally a
// settle it did not make - the same reason settleWorkflow reads `returning`.
async function settle(
  executionId: string,
  status: "completed" | "failed",
  receipts: DirectExecutionReceiptEntry[],
  error: string | null
): Promise<boolean> {
  const updated = await db
    .update(directExecutions)
    .set({ status, error, receipts, completedAt: new Date() })
    .where(
      and(
        eq(directExecutions.id, executionId),
        eq(directExecutions.status, "unconfirmed")
      )
    )
    .returning({ id: directExecutions.id });
  return updated.length > 0;
}

// A settle that matched no row means another writer reached a verdict first;
// this run neither completed nor failed the row, so it reports the outcome it
// did reach.
function settledOutcome(
  settled: boolean,
  verdict: "completed" | "failed"
): SettleOutcome {
  return settled ? verdict : "unconfirmed";
}

async function reconcileOne(
  execution: UnconfirmedDirectExecution,
  now: Date
): Promise<SettleOutcome> {
  const chainId = resolveChainId(execution);
  const hash = execution.transactionHash;
  if (!hash || chainId === null) {
    const settled = await settle(
      execution.id,
      "failed",
      execution.receipts,
      "Unable to verify transaction: chain could not be resolved"
    );
    return settledOutcome(settled, "failed");
  }

  const { allVerified, results } = await verifyExecutionReceipts(
    [{ hash, chainId }],
    rpcScopeForOrganization(execution.organizationId)
  );
  const receipts = toReceiptEntries(results);

  if (allVerified) {
    const settled = await settle(execution.id, "completed", receipts, null);
    return settledOutcome(settled, "completed");
  }

  const conclusive = results.every(
    (result) =>
      result.status === "reverted" || result.status === "safe_inner_failure"
  );
  if (conclusive) {
    const settled = await settle(
      execution.id,
      "failed",
      receipts,
      describeVerificationFailure(results)
    );
    return settledOutcome(settled, "failed");
  }

  const age = now.getTime() - execution.createdAt.getTime();
  if (age >= DROPPED_AFTER_MS) {
    const settled = await settle(
      execution.id,
      "failed",
      receipts,
      `Transaction ${hash} was broadcast but never appeared on chain; treating it as dropped after ${Math.round(
        DROPPED_AFTER_MS / 3_600_000
      )}h`
    );
    return settledOutcome(settled, "failed");
  }

  await db
    .update(directExecutions)
    .set({ receipts })
    .where(
      and(
        eq(directExecutions.id, execution.id),
        eq(directExecutions.status, "unconfirmed")
      )
    );
  return "unconfirmed";
}

/**
 * Emit the finished sample that logWorkflowCompleteDb deliberately skipped for
 * an unconfirmed run, so the counter still means "finished" and a success rate
 * computed from it stays correct.
 */
async function recordSettled(
  workflowId: string,
  status: SettledStatus,
  classification?: { errorType: string | null; errorCategory: string | null },
  // The row's reason and code; a skipped run's metric label follows them.
  error?: string | null,
  code?: RunOutcomeCode | null
): Promise<void> {
  try {
    const orgSlug = await resolveOrgSlugForCounter(workflowId);
    if (status === "skipped") {
      recordWorkflowExecutionSkipped({
        orgSlug,
        reason: skippedMetricReason(code, error),
      });
      return;
    }
    const errorType = classification?.errorType as ExecutionErrorType | null;
    recordWorkflowExecutionFinished({
      status,
      orgSlug,
      errorType: errorType ?? NA_ERROR_TYPE,
    });
    // KEEP-1281: the finalizer skips this counter for every `unconfirmed` row,
    // so for a run held open by its own failure it is emitted here instead --
    // once, when the row actually reaches a terminal state. Without it a run
    // that passed through `unconfirmed` never appears in
    // workflow_execution_errors_total and any alert keyed on error_type misses
    // the whole class.
    if (errorType && classification?.errorCategory) {
      recordWorkflowExecutionError({
        orgSlug,
        errorCategory: classification.errorCategory,
        errorType,
      });
    }
  } catch {
    // Counter emission must never break reconciliation.
  }
}

/**
 * Apply a verdict to a workflow run that is still unconfirmed. The finished
 * sample is emitted only when this call performed the transition: a late
 * finalizer or a second reconciler run that settled the row first has already
 * emitted it, and the counter is append-only.
 */
async function settleWorkflow(
  execution: UnconfirmedWorkflowExecution,
  status: SettledStatus,
  error: string | null,
  transactionHashes?: TransactionHashEntry[],
  // Settled by its outcome: the waiting code, or null; else the row's code is kept.
  code?: RunOutcomeCode | null,
  // An extra condition the write must still meet.
  guard?: SQL
): Promise<void> {
  // A paused run, or a busy run the skip_if_running switch let through, is free when nothing else acted or cost.
  const billing = await freeRunBilling(execution.id, {
    status,
    code,
    error,
    transactionHashes: transactionHashes ?? execution.transactionHashes,
    gasUsedWei: execution.gasUsedWei,
    // freeRunBilling reads the run's gas and sends from its logs itself.
    factsKnown: true,
  });
  // A free run's charge turns owed in the same transaction as this write.
  const updated = await writeRunEnd({
    executionId: execution.id,
    free: billing.billable === false,
    write: (q) =>
      q
        .update(workflowExecutions)
        .set({
          status,
          error,
          completedAt: new Date(),
          ...(transactionHashes && { transactionHashes }),
          ...(code !== undefined && { errorCode: code }),
          ...(execution.reclassified && {
            errorType: execution.reclassified.errorType,
            errorCategory: execution.reclassified.errorCategory,
            errorCode: execution.reclassified.code,
          }),
          ...billing,
        })
        .where(
          and(
            eq(workflowExecutions.id, execution.id),
            eq(workflowExecutions.status, "unconfirmed"),
            guard,
            // Gas added since the read (a late landing) leaves the run to the next pass, which bills it.
            billing.billable === false
              ? sql`coalesce(${workflowExecutions.gasUsedWei}, 0) = 0`
              : undefined
          )
        )
        .returning({ id: workflowExecutions.id }),
    wrote: (rows) => rows.length > 0,
  });
  if (updated.length > 0) {
    await recordSettled(
      execution.workflowId,
      status,
      {
        errorType: execution.errorType,
        errorCategory: execution.errorCategory,
      },
      error,
      code
    );
  }
}

/** Settle a run whose hashes all verified (or that has none) by its steps' outcome. */
async function settleByOutcome(
  execution: UnconfirmedWorkflowExecution,
  signals: RunOutcomeSignals,
  transactionHashes?: TransactionHashEntry[]
): Promise<void> {
  const outcome = runOutcomeOf(signals);
  await settleWorkflow(
    execution,
    outcome ?? "success",
    outcome === undefined ? null : runOutcomeReason(outcome, signals),
    transactionHashes,
    outcome === undefined ? null : runOutcomeCode(outcome, signals)
  );
}

/** A system failure that quotes a funding shortfall settles as a user error; any other row settles as stored. */
function withFundingShortfallAsUser(
  execution: UnconfirmedWorkflowExecution
): UnconfirmedWorkflowExecution {
  if (
    execution.errorType !== ExecutionErrorType.SYSTEM ||
    !isFundingShortfall(execution.error)
  ) {
    return execution;
  }
  const classification = classifyExecutionError(execution.error);
  if (classification.errorType !== ExecutionErrorType.USER) {
    return execution;
  }
  return {
    ...execution,
    errorType: classification.errorType,
    errorCategory: classification.errorCategory,
    reclassified: classification,
  };
}

/**
 * Settle one unconfirmed workflow run.
 *
 * A workflow claims many hashes, so it settles to success only when every hash
 * verifies, and to error only when at least one is conclusively bad. While any
 * hash is merely unreadable the run stays open.
 */
async function reconcileWorkflow(
  stored: UnconfirmedWorkflowExecution,
  now: Date
): Promise<SettleOutcome> {
  const execution = withFundingShortfallAsUser(stored);
  // KEEP-1281: a run held open because one of its own failed steps left a
  // transaction in flight has ALREADY failed. Re-reading the chain can tell us
  // what became of that transaction; it can never tell us the run succeeded,
  // because the steps after the failure never ran. So this row may only ever
  // settle to error -- settling it "success" on the strength of its hashes
  // verifying would erase a real failure and clear its message.
  const failureOrigin = Boolean(execution.errorType);
  const originalError = execution.error ?? "Workflow execution failed";
  // Restore the split the finalizer would have written. A confidently
  // system-classified failure persists as `system_error` so it stays
  // filterable apart from user and workflow errors; settling every one of
  // these rows as plain `error` would drop that distinction for exactly the
  // runs that passed through `unconfirmed`. Null error_type (the
  // success-origin rows) maps to "error", which is what they had before.
  const settledStatus = statusForErrorType(
    execution.errorType as ExecutionErrorType | null
  );

  // A success finalize that could not read its logs wrote no hashes or outcome: read them now.
  const logged =
    !failureOrigin && (execution.transactionHashes ?? []).length === 0
      ? await loadSuccessLogFacts(execution.id, true)
      : undefined;
  if (logged && logged.hashes.length === 0) {
    await settleByOutcome(execution, logged.signals);
    return "completed";
  }
  const entries = logged?.hashes ?? execution.transactionHashes ?? [];
  const verifiable = entries.filter(
    (entry): entry is TransactionHashEntry & { chainId: number } =>
      entry.chainId !== undefined
  );
  // As at finalize: a logged hash with no chainId can never verify, so the run fails.
  if (logged && verifiable.length < entries.length) {
    await settleWorkflow(
      execution,
      settledStatus,
      "On-chain verification failed: missing chainId for one or more transaction hashes",
      logged.hashes
    );
    return "failed";
  }

  if (verifiable.length === 0) {
    await settleWorkflow(
      execution,
      settledStatus,
      failureOrigin
        ? originalError
        : "On-chain verification failed: no verifiable transaction hashes"
    );
    return "failed";
  }

  const organizationId =
    execution.organizationId ??
    (await findOrganizationIdForExecution(execution.id));
  const scope = rpcScopeForOrganization(organizationId);
  const verified = await verifyExecutionReceipts(
    verifiable.map((entry) => ({ hash: entry.hash, chainId: entry.chainId })),
    scope
  );
  // Only a run whose logs carry a bundle route has bundle rows to read.
  const bundleSent = needsBundleCheck(verified.results)
    ? await runSentBundle(execution.id, logged, failureOrigin)
    : false;
  const swapped = bundleSent
    ? await swapMinedBundleHashes(execution.id, entries, verified, scope)
    : undefined;
  const { allVerified, results } = swapped?.verified ?? verified;
  const settledHashes = swapped?.entries ?? logged?.hashes;
  // Every settle writes the receipts it read: a step's shown outcome reads its entry's receiptStatus.
  const readHashes = mergeReceiptResults(settledHashes ?? entries, results);

  if (allVerified && !failureOrigin) {
    // A step that did not land keeps the run not landed; a skipped bundle step skips it.
    const { signals } =
      logged ?? (await loadSuccessLogFacts(execution.id, false));
    await settleByOutcome(execution, signals, readHashes);
    return "completed";
  }

  const stillUnreadable = hasUnreadableReceipt(results);
  const age = now.getTime() - execution.startedAt.getTime();
  // Within the day, unread hashes that are all this run's dropped or replaced public copies: Not landed, as the sweep says.
  const copies =
    bundleSent && !failureOrigin && age < DROPPED_AFTER_MS
      ? await endedCopiesOnly(execution.id, results)
      : undefined;
  if (copies) {
    await settleWorkflow(
      execution,
      "not_landed",
      publicCopyNotLandedReason(copies.end),
      readHashes.filter(
        (entry) => !copies.hashes.has(entry.hash.toLowerCase())
      ),
      undefined,
      // Not if a copy was mined (its row confirmed) after it was read as ended.
      noneConfirmedSql(copies.guards)
    );
    return "completed";
  }
  if (stillUnreadable && age < DROPPED_AFTER_MS) {
    return "unconfirmed";
  }

  // The run's own failure is what finalized it, so that message is what the
  // row settles with. What became of the broadcast is recorded on the
  // enriched transaction_hashes entries rather than overwriting the reason
  // the run actually failed.
  if (failureOrigin) {
    await settleWorkflow(execution, settledStatus, originalError, readHashes);
    return "failed";
  }

  await settleWorkflow(
    execution,
    settledStatus,
    stillUnreadable
      ? `${NEVER_MINED_RUN_ERROR}; treating them as dropped after ${Math.round(
          DROPPED_AFTER_MS / 3_600_000
        )}h`
      : verificationFailure(results, bundleSent),
    readHashes
  );
  return "failed";
}

type Verified = Awaited<ReturnType<typeof verifyExecutionReceipts>>;

/** The end of the run's public copies when every hash not verified is one of them, not found, its row dropped or replaced (or its nonce reused). */
async function endedCopiesOnly(
  executionId: string,
  results: Verified["results"]
): Promise<
  { end: PublicCopyEnd; hashes: Set<string>; guards: CopyHashes[] } | undefined
> {
  const unread = results.filter((result) => !result.verified);
  if (
    unread.length === 0 ||
    unread.some((result) => result.status !== "not_found")
  ) {
    return;
  }
  const ends: EndedPublicCopy[] = [];
  for (const result of unread) {
    let end: EndedPublicCopy | undefined;
    try {
      end = await endedPublicCopyFor(executionId, result.chainId, result.hash);
    } catch (error) {
      logSystemWarn(
        ErrorCategory.DATABASE,
        "[Reconcile] Could not read a run's public copy row",
        error,
        { execution_id: executionId }
      );
    }
    if (!end) {
      return;
    }
    ends.push(end);
  }
  return {
    end: ends.every(({ end }) => end === "replaced")
      ? "public-copy-replaced"
      : "public-copy-dropped",
    hashes: new Set(unread.map((result) => result.hash.toLowerCase())),
    // Every matched entry's signed hashes, each at its own row, as the sweep guards.
    guards: ends.map(({ row, hashes }) => ({ row, hashes })),
  };
}

function needsBundleCheck(results: Verified["results"]): boolean {
  return results.some(
    (result) => result.status === "not_found" || result.status === "reverted"
  );
}

/** Whether a step of the run reported a bundle route; a failed run's failed step is not in its success logs, so it counts. */
async function runSentBundle(
  executionId: string,
  logged: { signals: RunOutcomeSignals } | undefined,
  failureOrigin: boolean
): Promise<boolean> {
  if (logged) {
    return logged.signals.bundleSent;
  }
  if (failureOrigin) {
    return true;
  }
  try {
    return (await loadSuccessLogFacts(executionId, false)).signals.bundleSent;
  } catch (error) {
    logSystemWarn(
      ErrorCategory.DATABASE,
      "[Reconcile] Could not read a run's bundle steps",
      error,
      { execution_id: executionId }
    );
    return false;
  }
}

/** The failure text; a mined revert in a run that sent a bundle says its gas was paid. */
function verificationFailure(
  results: Verified["results"],
  bundleSent: boolean
): string {
  const text = describeVerificationFailure(results);
  return bundleSent && results.some((result) => result.status === "reverted")
    ? `${text}; the wallet paid its gas`
    : text;
}

/** A not-found hash the run's bundle row was confirmed past (a reorg mined another of its hashes) verifies as that one. */
async function swapMinedBundleHashes(
  executionId: string,
  entries: readonly TransactionHashEntry[],
  verified: Verified,
  scope: RpcScope
): Promise<
  { entries: TransactionHashEntry[]; verified: Verified } | undefined
> {
  const swaps = new Map<string, string>();
  for (const result of verified.results) {
    if (result.status !== "not_found") {
      continue;
    }
    let mined: string | undefined;
    try {
      mined = await minedBundleHashFor(
        executionId,
        result.chainId,
        result.hash
      );
    } catch (error) {
      logSystemWarn(
        ErrorCategory.DATABASE,
        "[Reconcile] Could not read a run's bundle row",
        error,
        { execution_id: executionId }
      );
    }
    if (mined) {
      swaps.set(result.hash, mined);
    }
  }
  if (swaps.size === 0) {
    return;
  }
  // The replaced hash stays as signedAs: a pending step row still matches its own.
  const next = entries.map((entry) => {
    const mined = swaps.get(entry.hash);
    return mined
      ? { ...entry, hash: mined, signedAs: entry.signedAs ?? entry.hash }
      : entry;
  });
  return {
    entries: next,
    verified: await verifyExecutionReceipts(
      next.flatMap((entry) =>
        entry.chainId === undefined
          ? []
          : [{ hash: entry.hash, chainId: entry.chainId }]
      ),
      scope
    ),
  };
}

/**
 * Re-verify rows in order until the list is exhausted or the deadline passes.
 * The deadline is checked between rows, so a run can overshoot it by one
 * lookup; rows not reached are reported as deferred and picked up next run.
 */
async function drain<T extends { id: string }>(
  rows: T[],
  deadline: number,
  reconcile: (row: T) => Promise<SettleOutcome>,
  failureMessage: string
): Promise<ReconcileSummary> {
  const summary = emptySummary();
  for (const row of rows) {
    if (Date.now() >= deadline) {
      summary.deferred = rows.length - summary.examined;
      break;
    }
    summary.examined += 1;
    try {
      tally(summary, await reconcile(row));
    } catch (error) {
      summary.stillUnconfirmed += 1;
      logSystemWarn(
        ErrorCategory.NETWORK_RPC,
        failureMessage,
        error instanceof Error ? error : new Error(String(error)),
        { execution_id: row.id }
      );
    }
  }
  return summary;
}

/**
 * Put the oldest slice at the front of the newest-first read, dropping the rows
 * both reads returned. When the eligible set fits under the row cap the two
 * reads cover the same rows and this only reorders them.
 */
function tailFirst<T extends { id: string }>(oldest: T[], newest: T[]): T[] {
  const inSlice = new Set(oldest.map((row) => row.id));
  return [...oldest, ...newest.filter((row) => !inSlice.has(row.id))];
}

/**
 * Rows are read newest first, then examined behind a small oldest-first slice.
 *
 * A row that has sat unconfirmed for hours has already been re-read many times
 * and is the least likely to change, while a row broadcast a minute ago usually
 * settles on its first re-read, so the bulk of a run's budget goes to the fresh
 * end. But a newest-first read alone never reaches the tail of a set larger
 * than `maxRows`, and under inflow at or above the drain rate that tail is
 * exactly the set old enough to reach the 24h dropped verdict and leave. The
 * slice keeps that tail draining at up to OLDEST_SLICE_ROWS rows per run.
 *
 * Direct rows get at most half the budget so a slow direct backlog cannot
 * starve workflow rows; whatever they leave unused rolls over.
 */
export async function reconcileUnconfirmedExecutions(
  now: Date = new Date(),
  maxRows: number = DEFAULT_MAX_ROWS,
  timeBudgetMs: number = DEFAULT_TIME_BUDGET_MS
): Promise<ReconcileReport> {
  const cutoff = new Date(now.getTime() - MIN_AGE_MS);
  const startedAt = Date.now();
  const sliceRows = Math.min(OLDEST_SLICE_ROWS, maxRows);

  const directColumns = {
    id: directExecutions.id,
    organizationId: directExecutions.organizationId,
    transactionHash: directExecutions.transactionHash,
    network: directExecutions.network,
    receipts: directExecutions.receipts,
    createdAt: directExecutions.createdAt,
  };
  const directEligible = and(
    eq(directExecutions.status, "unconfirmed"),
    isNotNull(directExecutions.transactionHash),
    lt(directExecutions.createdAt, cutoff)
  );
  const [newestDirect, oldestDirect] = await Promise.all([
    db
      .select(directColumns)
      .from(directExecutions)
      .where(directEligible)
      .orderBy(desc(directExecutions.createdAt))
      .limit(maxRows),
    db
      .select(directColumns)
      .from(directExecutions)
      .where(directEligible)
      .orderBy(asc(directExecutions.createdAt))
      .limit(sliceRows),
  ]);

  const direct = await drain(
    tailFirst(oldestDirect, newestDirect),
    startedAt + timeBudgetMs / 2,
    (execution) => reconcileOne(execution, now),
    "[Reconciler] Failed to re-verify an unconfirmed execution; leaving it open"
  );

  const workflowColumns = {
    id: workflowExecutions.id,
    workflowId: workflowExecutions.workflowId,
    organizationId: workflowExecutions.organizationId,
    transactionHashes: workflowExecutions.transactionHashes,
    startedAt: workflowExecutions.startedAt,
    errorType: workflowExecutions.errorType,
    errorCategory: workflowExecutions.errorCategory,
    error: workflowExecutions.error,
    gasUsedWei: workflowExecutions.gasUsedWei,
  };
  const workflowEligible = and(
    eq(workflowExecutions.status, "unconfirmed"),
    lt(workflowExecutions.startedAt, cutoff)
  );
  const [newestWorkflows, oldestWorkflows] = await Promise.all([
    db
      .select(workflowColumns)
      .from(workflowExecutions)
      .where(workflowEligible)
      .orderBy(desc(workflowExecutions.startedAt))
      .limit(maxRows),
    db
      .select(workflowColumns)
      .from(workflowExecutions)
      .where(workflowEligible)
      .orderBy(asc(workflowExecutions.startedAt))
      .limit(sliceRows),
  ]);

  const workflows = await drain(
    tailFirst(oldestWorkflows, newestWorkflows),
    startedAt + timeBudgetMs,
    (execution) => reconcileWorkflow(execution, now),
    "[Reconciler] Failed to re-verify an unconfirmed workflow run; leaving it open"
  );

  // Kept for the bundle run sweep, last in line; nothing while its rollout is off.
  const runSweepShareMs = isBundleAutoFeeActive()
    ? timeBudgetMs / RUN_SWEEP_SHARE
    : 0;
  const lateSweepsEnd = startedAt + timeBudgetMs - runSweepShareMs;

  // Not landed runs whose bundle was mined later; uses what the budget left.
  const lateBundles = await sweepLateBundles(now, lateSweepsEnd).catch(
    (error: unknown): LateBundleSweep => {
      logSystemWarn(
        ErrorCategory.DATABASE,
        "[Reconciler] Late bundle sweep failed; retried next run",
        error instanceof Error ? error : new Error(String(error))
      );
      return { examined: 0, landed: 0, replaced: 0, runsChecked: 0 };
    }
  );

  // Builder status of tracked bundles, read back once the builder has it.
  await sweepBundleTraces(now, lateSweepsEnd).catch((error: unknown) => {
    logSystemWarn(
      ErrorCategory.DATABASE,
      "[Reconciler] Bundle trace sweep failed; retried next run",
      error instanceof Error ? error : new Error(String(error))
    );
  });

  // What recorded bundle runs cost, and reserves whose nonce was used.
  await sweepBundleRuns(now, startedAt + timeBudgetMs).catch(
    (error: unknown) => {
      logSystemWarn(
        ErrorCategory.DATABASE,
        "[Reconciler] Bundle run sweep failed; retried next run",
        error instanceof Error ? error : new Error(String(error))
      );
    }
  );

  if (direct.deferred > 0 || workflows.deferred > 0) {
    logWarn(
      "[Reconciler] Time budget exhausted before every unconfirmed row was examined",
      {
        direct_deferred: String(direct.deferred),
        workflow_deferred: String(workflows.deferred),
        budget_ms: String(timeBudgetMs),
      }
    );
  }

  if (direct.examined > 0 || workflows.examined > 0) {
    logInfo("[Reconciler] Settled unconfirmed executions", {
      direct_examined: String(direct.examined),
      direct_completed: String(direct.completed),
      direct_failed: String(direct.failed),
      workflow_examined: String(workflows.examined),
      workflow_completed: String(workflows.completed),
      workflow_failed: String(workflows.failed),
    });
  }

  return { direct, workflows, lateBundles };
}
