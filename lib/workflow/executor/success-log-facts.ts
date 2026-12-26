import "server-only";

import { and, asc, eq, or, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { logOutputWei } from "@/lib/db/execution-log-fields";
import {
  type TransactionHashEntry,
  workflowExecutionLogs,
} from "@/lib/db/schema";
import { isRecordableTransactionHash } from "@/lib/web3/validate-chain-tx-hash";
import {
  mergeSignals,
  minedFailedStepLogSql,
  NO_RUN_OUTCOME_SIGNALS,
  type RunOutcomeSignals,
  runOutcomeLogSql,
  runOutcomeSignalSql,
  signalsOfStep,
} from "./run-outcome";
import { isPublicPendingStep } from "./run-outcome-keys";

/**
 * Cross-pod fallback for TransactionHashEntry reconstruction.
 *
 * The in-memory tracker in step-success-tracker.ts is local to the Node
 * process that ran each step. When the SDK resumes a workflow on a different
 * pod, the tracker on the finalizing pod is empty. Reconstruct entries from
 * the durable workflow_execution_logs rows so success terminations can still
 * persist the full list.
 *
 * Ordered by started_at ASC so the array matches submission order even when
 * an SDK fan-out completes out of submit order. Deduped by hash string so SDK
 * retries that re-broadcast (same logical step, two distinct hashes) keep the
 * first-seen entry. nodeId-keyed dedupe would incorrectly collapse legitimate
 * For-Each iterations that share a nodeId.
 *
 * Optional fields are omitted from the entry when not present in output_raw
 * (or, for iterationIndex, when the log row is for a non-loop node), matching
 * the in-process harvester's shape so consumers see a uniform JSON regardless
 * of which path populated the column.
 *
 * Success rows only: this list feeds the KEEP-966 reconciliation gate, which
 * re-verifies every entry as an expected SUCCESSFUL receipt. A failing run's
 * broadcasts are harvested separately by loadFailureBroadcasts, which must not
 * feed that gate.
 *
 * The transactionHash IS NOT NULL filter is pushed into Postgres so a workflow
 * that runs a non-tx step many times (e.g. a For-Each over hundreds of HTTP
 * calls) does not stream every row back to Node just to discard it in JS.
 * The JS-side type guard below stays as the authoritative check: SQL only
 * confirms the key exists in output_raw, not that the value is shaped like a
 * hash for the chain the step reported. That shape check is shared with the
 * in-memory tracker (isRecordableTransactionHash) so the two reconstructions
 * of the same list cannot drift apart.
 */
type HashLogRow = {
  nodeId: string;
  nodeName: string;
  iterationIndex: number | null;
  outputRaw: unknown;
};

/** Shared so both harvests build identically shaped entries. */
export function toHashEntry(row: HashLogRow): TransactionHashEntry | null {
  const o = row.outputRaw as {
    transactionHash?: unknown;
    chainId?: unknown;
    network?: unknown;
  } | null;
  if (
    o === null ||
    typeof o !== "object" ||
    typeof o.transactionHash !== "string" ||
    !isRecordableTransactionHash(o.transactionHash, o.chainId)
  ) {
    return null;
  }
  return {
    hash: o.transactionHash,
    nodeId: row.nodeId,
    nodeName: row.nodeName,
    ...(typeof o.chainId === "number" && { chainId: o.chainId }),
    ...(typeof o.network === "string" && { network: o.network }),
    ...(row.iterationIndex !== null && {
      iterationIndex: row.iterationIndex,
    }),
  };
}

export type SuccessLogFacts = {
  hashes: TransactionHashEntry[];
  signals: RunOutcomeSignals;
  /** Steps that reported a not-included send or a public copy not mined yet, as stepKey values. */
  notIncludedSteps: string[];
  /** How many such rows each of those steps has (more than one: it missed on several loop-back passes). */
  notIncludedRows: Record<string, number>;
  /**
   * Hashes (lowercase) mined while their step ran: a success row that reports no miss and not
   * `included` false, or a failed bundle step's row minedFailedStepLogSql selects (an on-time revert).
   */
  landedHashes: string[];
};

/** One step of a run: its node and, inside a loop, its iteration. */
export function stepKey(
  nodeId: string,
  iterationIndex: number | null | undefined
): string {
  return `${nodeId}:${iterationIndex ?? ""}`;
}

/**
 * One scan of a run's success logs: transaction hashes (when asked) and Write
 * Contract run-outcome signals; on-time reverted bundle steps feed only landedHashes.
 * Throws on a query failure; callers decide.
 */
export async function loadSuccessLogFacts(
  executionId: string,
  withHashes: boolean
): Promise<SuccessLogFacts> {
  const outcomeRows = runOutcomeLogSql(workflowExecutionLogs);
  const rows = await db.query.workflowExecutionLogs.findMany({
    where: and(
      eq(workflowExecutionLogs.executionId, executionId),
      or(
        and(
          eq(workflowExecutionLogs.status, "success"),
          withHashes
            ? sql`(${workflowExecutionLogs.outputRaw}->>'transactionHash' IS NOT NULL OR ${outcomeRows})`
            : outcomeRows
        ),
        // Read only for landedHashes: never a hash, signal or miss.
        and(
          eq(workflowExecutionLogs.status, "error"),
          minedFailedStepLogSql(workflowExecutionLogs)
        )
      )
    ),
    columns: {
      nodeId: true,
      nodeName: true,
      nodeType: true,
      status: true,
      iterationIndex: true,
      outputRaw: true,
    },
    orderBy: [asc(workflowExecutionLogs.startedAt)],
  });

  const seen = new Set<string>();
  const hashes: TransactionHashEntry[] = [];
  const notIncluded = new Set<string>();
  const notIncludedRows: Record<string, number> = {};
  const landedHashes = new Set<string>();
  let signals: RunOutcomeSignals = NO_RUN_OUTCOME_SIGNALS;
  for (const row of rows) {
    if (row.status === "error") {
      // The SQL guard picked the row; here only its hash is read.
      const mined = loggedHash(row.outputRaw);
      if (mined) {
        landedHashes.add(mined);
      }
      continue;
    }
    const step = signalsOfStep(row.nodeType, row.outputRaw);
    signals = mergeSignals(signals, step);
    // A public copy not mined in time can still land late, as a miss can.
    if (step.notIncluded || isPublicPendingStep(row.nodeType, row.outputRaw)) {
      const key = stepKey(row.nodeId, row.iterationIndex);
      notIncluded.add(key);
      notIncludedRows[key] = (notIncludedRows[key] ?? 0) + 1;
    } else if (
      (row.outputRaw as { included?: unknown } | null)?.included !== false
    ) {
      const sent = loggedHash(row.outputRaw);
      if (sent) {
        landedHashes.add(sent);
      }
    }
    const entry = withHashes ? toHashEntry(row) : null;
    if (!entry || seen.has(entry.hash)) {
      continue;
    }
    seen.add(entry.hash);
    hashes.push(entry);
  }
  return {
    hashes,
    signals,
    notIncludedSteps: [...notIncluded],
    notIncludedRows,
    landedHashes: [...landedHashes],
  };
}

/** A step output's transaction hash, lowercase. */
function loggedHash(output: unknown): string | undefined {
  const sent = (output as { transactionHash?: unknown } | null)
    ?.transactionHash;
  return typeof sent === "string" ? sent.toLowerCase() : undefined;
}

export type FinishLogFacts = {
  gasUsedWei: string | null;
  signals: RunOutcomeSignals;
};

/**
 * One aggregate over a run's logs at finalize: run-total gas (the extraction
 * the analytics reads and the backfill use) and the outcome signals of its
 * successful steps. The logs are written by whichever pod ran each step, so
 * the outcome holds across pods and deploys. Throws on a query failure.
 */
export async function loadFinishLogFacts(
  executionId: string
): Promise<FinishLogFacts> {
  // NULL unless a decimal integer, so a step's own odd gasUsed never fails the sum.
  const gasUsed = logOutputWei("gasUsed");
  const signal = runOutcomeSignalSql(workflowExecutionLogs);
  const succeeded = sql`${workflowExecutionLogs.status} = 'success'`;
  const [row] = await db
    .select({
      gasUsedWei: sql<string | null>`SUM(${gasUsed})`,
      skippedInFlight: sql<
        boolean | null
      >`bool_or(${succeeded} AND ${signal.skippedInFlight})`,
      skippedPublicCopy: sql<
        boolean | null
      >`bool_or(${succeeded} AND ${signal.skippedPublicCopy})`,
      notIncluded: sql<
        boolean | null
      >`bool_or(${succeeded} AND ${signal.notIncluded})`,
      waiting: sql<boolean | null>`bool_or(${succeeded} AND ${signal.waiting})`,
      paused: sql<boolean | null>`bool_or(${succeeded} AND ${signal.paused})`,
      switchUnread: sql<
        boolean | null
      >`bool_or(${succeeded} AND ${signal.switchUnread})`,
      bundleSent: sql<
        boolean | null
      >`bool_or(${succeeded} AND ${signal.bundleSent})`,
    })
    .from(workflowExecutionLogs)
    .where(
      and(
        eq(workflowExecutionLogs.executionId, executionId),
        sql`(${gasUsed} IS NOT NULL OR ${runOutcomeLogSql(workflowExecutionLogs)})`
      )
    );
  return {
    gasUsedWei: row?.gasUsedWei ?? null,
    signals: {
      skippedInFlight: row?.skippedInFlight === true,
      ...(row?.skippedPublicCopy === true && { skippedPublicCopy: true }),
      notIncluded: row?.notIncluded === true,
      waiting: row?.waiting === true,
      ...(row?.paused === true && { paused: true }),
      ...(row?.switchUnread === true && { switchUnread: true }),
      bundleSent: row?.bundleSent === true,
    },
  };
}
