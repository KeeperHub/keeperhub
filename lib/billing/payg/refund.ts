import "server-only";

import { and, eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { workflowExecutions, workflows } from "@/lib/db/schema";
import { paygPayments } from "@/lib/db/schema-extensions";
import type { Tx } from "@/lib/db/tx";
import { ErrorCategory, logSystemError, logSystemWarn } from "@/lib/logging";
import { RUN_OUTCOME_CODE } from "@/lib/workflow/executor/run-outcome-keys";
import { PAYG_PAYMENT_STATUS } from "./constants";

type RefundedCharge = {
  executionId: string;
  organizationId: string;
  amountRaw: string;
  txHash: string | null;
  chainId: number;
  creditedFromId: string | null;
};

const OWED_MESSAGE =
  "[PAYG] A free run's charge (paused, or let through by the skip_if_running switch) is owed to the organization as credit for its next pay-as-you-go run";

/**
 * Turn the settled PAYG charge of a run that became free into refund_due, inside the caller's transaction.
 * Keyed on the run's own organization; a row already turned is left alone. A charge still pending is never
 * made owed: every path settles the charge before the run starts.
 */
async function markChargeOwed(
  tx: Tx,
  executionId: string
): Promise<RefundedCharge[]> {
  const runOrganization = tx
    .select({
      organizationId: sql<string>`coalesce(${workflowExecutions.organizationId}, ${workflows.organizationId})`,
    })
    .from(workflowExecutions)
    .innerJoin(workflows, eq(workflows.id, workflowExecutions.workflowId))
    .where(eq(workflowExecutions.id, executionId));
  return await tx
    .update(paygPayments)
    .set({ status: PAYG_PAYMENT_STATUS.refundDue })
    .where(
      and(
        eq(paygPayments.executionId, executionId),
        sql`${paygPayments.organizationId} = (${runOrganization})`,
        eq(paygPayments.status, PAYG_PAYMENT_STATUS.settled)
      )
    )
    .returning({
      executionId: paygPayments.executionId,
      organizationId: paygPayments.organizationId,
      amountRaw: paygPayments.amountRaw,
      txHash: paygPayments.txHash,
      chainId: paygPayments.chainId,
      creditedFromId: paygPayments.creditedFromId,
    });
}

function logOwed(rows: RefundedCharge[]): void {
  for (const row of rows) {
    logSystemWarn(
      ErrorCategory.BILLING,
      OWED_MESSAGE,
      new Error(OWED_MESSAGE),
      {
        execution_id: row.executionId,
        organization_id: row.organizationId,
        amount_raw: row.amountRaw,
        chain_id: String(row.chainId),
        charge_tx_hash: row.txHash ?? "",
        credited_from_id: row.creditedFromId ?? "",
      }
    );
  }
}

/** A transaction that is still open, and what to do once it is committed. */
export type OpenUnit = { tx: Tx; afterCommit: (() => Promise<void>)[] };

/**
 * Write a run's end. When the write frees the run (KeeperHub's pause, or a busy run the skip_if_running switch
 * let through), its PAYG charge turns refund_due in the same transaction, inside a savepoint: a crash never
 * leaves a free run with a settled charge, and a failed flip is rolled back alone and logged, so the run still
 * ends (the reconciler's sweep usually repairs it). With `within` it is part of the
 * caller's transaction, and what it has to log waits for that commit.
 */
export async function writeRunEnd<T>(params: {
  executionId: string;
  free: boolean;
  write: (q: typeof db | Tx) => Promise<T>;
  // Whether the write changed the run (its compare-and-set matched).
  wrote: (result: T) => boolean;
  within?: OpenUnit;
}): Promise<T> {
  const executor = params.within?.tx ?? db;
  if (!params.free) {
    return await params.write(executor);
  }
  const { result, owed, failedFlip } = await executor.transaction(
    async (tx) => {
      const written = await params.write(tx);
      if (!params.wrote(written)) {
        return { result: written, owed: [], failedFlip: undefined };
      }
      try {
        return {
          result: written,
          owed: await tx.transaction((savepoint) =>
            markChargeOwed(savepoint, params.executionId)
          ),
          failedFlip: undefined,
        };
      } catch (error) {
        return { result: written, owed: [], failedFlip: { error } };
      }
    }
  );
  const report = async (): Promise<void> => {
    if (failedFlip) {
      await logFlipFailed(params.executionId, failedFlip.error);
    }
    logOwed(owed);
  };
  if (params.within) {
    params.within.afterCommit.push(report);
  } else {
    await report();
  }
  return result;
}

/** Logs a failed flip once the run's end is committed; the organization lookup cannot undo the run end. */
async function logFlipFailed(
  executionId: string,
  error: unknown
): Promise<void> {
  let organizationId = "";
  try {
    const [run] = await db
      .select({
        organizationId: sql<string>`coalesce(${workflowExecutions.organizationId}, ${workflows.organizationId})`,
      })
      .from(workflowExecutions)
      .leftJoin(workflows, eq(workflows.id, workflowExecutions.workflowId))
      .where(eq(workflowExecutions.id, executionId));
    organizationId = run?.organizationId ?? "";
  } catch {
    // The log still names the run; the organization can be looked up by hand.
  }
  logSystemError(
    ErrorCategory.BILLING,
    "[PAYG] A free run's charge (paused, or let through by the skip_if_running switch) could not be made owed; the reconciler's sweep usually retries it",
    error,
    { execution_id: executionId, organization_id: organizationId }
  );
}

// How far back the sweep looks, by the run's end, for a free run whose charge is still settled.
const OWED_SWEEP_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;
// Charges of the last 4 days, to bound the cost: the run-end window plus a day of margin (nothing caps a run's length).
// Known gap: a run that started over 4 days before it ended and whose inline flip failed is not repaired here.
const OWED_SWEEP_CHARGE_WINDOW_MS = OWED_SWEEP_WINDOW_MS + 24 * 60 * 60 * 1000;
const OWED_SWEEP_BATCH = 200;
// Each job statement is cut off after this, so it never holds up the reconciler; the next pass retries.
export const JOB_STATEMENT_TIMEOUT_MS = 5000;
const JOB_STATEMENT_TIMEOUT = sql.raw(`'${JOB_STATEMENT_TIMEOUT_MS}ms'`);

/**
 * Repair job, repeat-safe: turn refund_due the settled charges of runs that ended free (billable false: skipped
 * bundle-paused, or let through by the skip_if_running switch) in the last OWED_SWEEP_WINDOW_MS but whose flip failed. Driven from payg_payments
 * (settled charges of the last 4 days, through idx_payg_payments_status_created) with each run and workflow
 * read by its primary key; the outer UPDATE re-checks settled after the lock.
 */
export async function sweepOwedChargesOfFreeRuns(
  now: Date = new Date()
): Promise<number> {
  const since = new Date(now.getTime() - OWED_SWEEP_WINDOW_MS);
  const chargedSince = new Date(now.getTime() - OWED_SWEEP_CHARGE_WINDOW_MS);
  const rows = await db.transaction(async (tx) => {
    await tx.execute(
      sql`SET LOCAL statement_timeout = ${JOB_STATEMENT_TIMEOUT}`
    );
    // JIT compiling took about half of this query's time in a 100k-charge test, for no gain.
    await tx.execute(sql`SET LOCAL jit = off`);
    return await tx.execute<{
      execution_id: string;
      organization_id: string;
      amount_raw: string;
      tx_hash: string | null;
      chain_id: number;
      credited_from_id: string | null;
    }>(sql`
      UPDATE payg_payments AS p
      SET status = ${PAYG_PAYMENT_STATUS.refundDue}
      WHERE p.id IN (
        -- Pinned to the charges side (runs far outnumber PAYG charges): the CTE reads the charges through
        -- idx_payg_payments_status_created, and OFFSET 0 keeps each run read a primary key lookup.
        WITH recent AS MATERIALIZED (
          SELECT id, execution_id, organization_id
          FROM payg_payments
          WHERE status = ${PAYG_PAYMENT_STATUS.settled}
            AND created_at >= ${chargedSince.toISOString()}
        )
        SELECT c.id
        FROM recent AS r
        CROSS JOIN LATERAL (
          SELECT run.organization_id, run.workflow_id
          FROM workflow_executions AS run
          WHERE run.id = r.execution_id
            AND run.billable = false
            -- Free by KeeperHub's pause, or let through by the skip_if_running switch (switch-off-billing.ts).
            AND ((run.status = 'skipped' AND run.error_code = ${RUN_OUTCOME_CODE.paused})
              OR (run.status IN ('skipped', 'error') AND run.skip_switch_off))
            AND run.completed_at >= ${since.toISOString()}
          OFFSET 0
        ) AS e
        JOIN workflows AS w ON w.id = e.workflow_id
        JOIN payg_payments AS c ON c.id = r.id
        WHERE r.organization_id = coalesce(e.organization_id, w.organization_id)
        ORDER BY c.id
        LIMIT ${OWED_SWEEP_BATCH}
        FOR UPDATE OF c SKIP LOCKED
      )
        AND p.status = ${PAYG_PAYMENT_STATUS.settled}
      RETURNING p.execution_id, p.organization_id, p.amount_raw, p.tx_hash, p.chain_id, p.credited_from_id
    `);
  });
  logOwed(
    rows.map((row) => ({
      executionId: row.execution_id,
      organizationId: row.organization_id,
      amountRaw: row.amount_raw,
      txHash: row.tx_hash,
      chainId: Number(row.chain_id),
      creditedFromId: row.credited_from_id,
    }))
  );
  return rows.length;
}

// An owed charge unused this long is reported to operators.
const STRANDED_CREDIT_MS = 30 * 24 * 60 * 60 * 1000;
// Two-key advisory lock: a class of its own, so no hashtext key elsewhere can collide with it.
// "PAYG" in ASCII (0x50415947).
const PAYG_LOCK_CLASS = 1_346_459_975;
const STRANDED_REPORT_LOCK = 1;

/**
 * Whether a reconciler pass that started at this time reports stranded credits: UTC minute 1 to 4, so a late
 * :01 or :03 pod start still reports. Twice an hour on prod and staging (the :01 and :03 passes), once if one
 * is missed; up to four times an hour on every-minute PR environments.
 */
export function isStrandedReportMinute(passStartedAt: Date): boolean {
  const minute = passStartedAt.getUTCMinutes();
  return minute >= 1 && minute <= 4;
}

const STRANDED_MESSAGE =
  "[PAYG] Pay-as-you-go credits have been owed to organizations for over 30 days";

type StrandedCreditReport = {
  count: number;
  totalRaw: string;
  oldestOwedSince: string;
};

/**
 * One aggregate operator warning for owed charges no charge has used for STRANDED_CREDIT_MS (e.g. the price or
 * chain changed): count, total and the oldest. Twice an hour on prod and staging (the :01 and :03 passes), once
 * if one is missed; up to four times an hour on every-minute PR environments. Age counts from the run's end,
 * when the charge became owed (a sweep repair usually one pass later); a row stays owed until used or settled
 * by hand. No row is written: the minute gate on the pass's start time plus a two-key advisory try-lock, which
 * stops overlapping passes reporting twice. Reads refund_due rows through idx_payg_payments_status_created.
 */
export async function alertStrandedCredits(
  now: Date = new Date()
): Promise<StrandedCreditReport | null> {
  if (!isStrandedReportMinute(now)) {
    return null;
  }
  const olderThan = new Date(now.getTime() - STRANDED_CREDIT_MS);
  const report = await db.transaction(async (tx) => {
    await tx.execute(
      sql`SET LOCAL statement_timeout = ${JOB_STATEMENT_TIMEOUT}`
    );
    const [lock] = await tx.execute<{ locked: boolean }>(
      sql`SELECT pg_try_advisory_xact_lock(${PAYG_LOCK_CLASS}::int4, ${STRANDED_REPORT_LOCK}::int4) AS locked`
    );
    if (!lock?.locked) {
      return null;
    }
    const [row] = await tx.execute<{
      count: number;
      total: string | null;
      oldest: string | null;
    }>(sql`
      SELECT count(*)::int AS count,
             sum(p.amount_raw::numeric)::text AS total,
             min(coalesce(e.completed_at, p.created_at))::text AS oldest
      FROM payg_payments AS p
      LEFT JOIN workflow_executions AS e ON e.id = p.execution_id
      WHERE p.status = ${PAYG_PAYMENT_STATUS.refundDue}
        AND coalesce(e.completed_at, p.created_at) < ${olderThan.toISOString()}
    `);
    return row && row.count > 0
      ? {
          count: row.count,
          totalRaw: row.total ?? "0",
          oldestOwedSince: row.oldest ?? "",
        }
      : null;
  });
  if (report) {
    logSystemWarn(
      ErrorCategory.BILLING,
      STRANDED_MESSAGE,
      new Error(STRANDED_MESSAGE),
      {
        count: String(report.count),
        total_amount_raw: report.totalRaw,
        oldest_owed_since: report.oldestOwedSince,
      }
    );
  }
  return report;
}
