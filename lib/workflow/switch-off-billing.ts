import "server-only";

import { and, eq, inArray, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db } from "@/lib/db";
import { logOutputNonZero } from "@/lib/db/execution-log-fields";
import {
  pendingTransactions,
  workflowExecutionLogs,
  workflowExecutions,
  workflows,
} from "@/lib/db/schema";
import { organizationRpcConfigs } from "@/lib/db/schema-rpc";
import { isWalletBusyFailure } from "@/lib/errors/classify";
import { ErrorCategory, logSystemWarn } from "@/lib/logging";
import { runOutcomeSignalSql } from "@/lib/workflow/executor/run-outcome";
import {
  RUN_OUTCOME_CODE,
  type RunOutcomeCode,
  SKIP_REASON,
  skipReasonOf,
} from "@/lib/workflow/executor/run-outcome-keys";
import { stepActsOrCosts } from "@/lib/workflow/neutral-steps";

// The alias of the log table for a later attempt of the same step.
const LATER = "later_attempt";

type EndingRun = {
  status: string;
  code: RunOutcomeCode | null | undefined;
  error: string | null | undefined;
  transactionHashes: readonly unknown[] | null | undefined;
  gasUsedWei: string | null | undefined;
  /** False when the caller could not read the run's gas or sends: the run is then billed. */
  factsKnown: boolean;
};

type FreeKind = "paused" | "switch-off";

/** The end a free run can have: paused by KeeperHub, or a switch-off candidate (Skipped in flight, Wallet is busy). */
function freeKindOf(run: EndingRun): FreeKind | undefined {
  if (run.status === "skipped" && run.code === RUN_OUTCOME_CODE.paused) {
    return "paused";
  }
  if (
    run.status === "skipped" &&
    skipReasonOf({ status: run.status, error: run.error ?? null }) ===
      SKIP_REASON.bundleInFlight
  ) {
    return "switch-off";
  }
  return run.status === "error" && isWalletBusyFailure(run.error)
    ? "switch-off"
    : undefined;
}

function sentNothing(run: EndingRun): boolean {
  return (
    (run.transactionHashes?.length ?? 0) === 0 &&
    (run.gasUsedWei === null ||
      run.gasUsedWei === undefined ||
      Number(run.gasUsedWei) === 0)
  );
}

/** What the run's logs and rows say, read here so a caller's failed read never makes a run free. */
async function readLogFacts(executionId: string): Promise<{
  marked: boolean;
  gasOrHash: boolean;
  actedOrCost: boolean;
}> {
  const signal = runOutcomeSignalSql(workflowExecutionLogs);
  const later = alias(workflowExecutionLogs, LATER);
  const laterSignal = runOutcomeSignalSql(later);
  // Unknown facts are billed: any gasUsed but nothing, "" or "0" counts as gas, a non-numeric one included.
  const paidGas = logOutputNonZero("gasUsed");
  const [logs] = await db
    .select({
      gasOrHash: sql<boolean>`coalesce(bool_or(
        ${paidGas}
        OR coalesce(jsonb_typeof(${workflowExecutionLogs.outputRaw}->'transactionHash') = 'string', false)), false)`,
    })
    .from(workflowExecutionLogs)
    .where(eq(workflowExecutionLogs.executionId, executionId));
  // Steps that ran (succeeded, failed or left running), other than the trigger and the step that skipped or paused.
  const steps = await db
    .select({
      nodeType: workflowExecutionLogs.nodeType,
      error: sql<
        string | null
      >`coalesce(${workflowExecutionLogs.error}, ${workflowExecutionLogs.outputRaw}->>'error')`,
      status: workflowExecutionLogs.status,
    })
    .from(workflowExecutionLogs)
    .where(
      and(
        eq(workflowExecutionLogs.executionId, executionId),
        inArray(workflowExecutionLogs.status, ["success", "error", "running"]),
        sql`${workflowExecutionLogs.nodeType} <> 'trigger'`,
        sql`NOT coalesce(${signal.skippedInFlight} OR ${signal.waiting}, false)`,
        // A failed or cut-off attempt of the step that then paused or skipped is that step's retry, not another step.
        sql`NOT (${workflowExecutionLogs.status} IN ('error', 'running') AND EXISTS (
          SELECT 1 FROM ${workflowExecutionLogs} AS ${sql.identifier(LATER)}
          WHERE ${later.executionId} = ${workflowExecutionLogs.executionId}
            AND ${later.nodeId} = ${workflowExecutionLogs.nodeId}
            AND ${later.iterationIndex} IS NOT DISTINCT FROM ${workflowExecutionLogs.iterationIndex}
            AND ${later.startedAt} >= ${workflowExecutionLogs.startedAt}
            AND coalesce(${laterSignal.skippedInFlight} OR ${laterSignal.waiting}, false)))`
      )
    );
  // Any send this run recorded (idx_pending_tx_execution), even one its logs do not show.
  const [sent] = await db
    .select({ nonce: pendingTransactions.nonce })
    .from(pendingTransactions)
    .where(eq(pendingTransactions.executionId, executionId))
    .limit(1);
  // The run's organization has an RPC endpoint of its own (idx_org_rpc_configs_org_chain): a read may have gone to its server.
  const [run] = await db
    .select({
      marked: workflowExecutions.skipSwitchOff,
      // Aliased: columns in a select render without their table.
      ownRpc: sql<boolean>`EXISTS (
        SELECT 1 FROM ${organizationRpcConfigs} AS own_rpc
        JOIN ${workflows} AS own_wf ON own_wf.organization_id = own_rpc.organization_id
        WHERE own_wf.id = ${workflowExecutions}.workflow_id
          AND own_rpc.enabled
      )`,
    })
    .from(workflowExecutions)
    .where(eq(workflowExecutions.id, executionId));
  // An unread answer counts as an own RPC: billed.
  const ownRpc = run?.ownRpc !== false;
  return {
    marked: run?.marked === true,
    gasOrHash: logs?.gasOrHash === true || sent !== undefined,
    // The busy refusal itself is the run's free end, not a step that acted.
    actedOrCost: steps.some(
      (step) =>
        !(step.status === "error" && isWalletBusyFailure(step.error)) &&
        stepActsOrCosts(step.nodeType, ownRpc)
    ),
  };
}

/** The billing write for a run ending paused, or Skipped in flight or busy after the switch let it through: free only
 * when its facts were read, it sent and paid nothing, and no other step acted or cost (stepActsOrCosts). */
export async function freeRunBilling(
  executionId: string,
  run: EndingRun
): Promise<{ billable?: false }> {
  const kind = freeKindOf(run);
  if (!(kind && sentNothing(run))) {
    return {};
  }
  if (!run.factsKnown) {
    logStaysBilled(
      executionId,
      kind,
      "its gas or sends could not be read at its end"
    );
    return {};
  }
  let facts: Awaited<ReturnType<typeof readLogFacts>>;
  try {
    facts = await readLogFacts(executionId);
  } catch (error) {
    logStaysBilled(executionId, kind, error);
    return {};
  }
  if (facts.gasOrHash || facts.actedOrCost) {
    return {};
  }
  return kind === "paused" || facts.marked ? { billable: false } : {};
}

// Unknown is billed; on-call has nothing to do (the runbook says when to credit it).
function logStaysBilled(
  executionId: string,
  kind: FreeKind,
  why: unknown
): void {
  logSystemWarn(
    ErrorCategory.BILLING,
    "[Billing] A run that may be free stays billed: its facts could not be read",
    why instanceof Error ? why : new Error(String(why)),
    { execution_id: executionId, free_kind: kind }
  );
}
