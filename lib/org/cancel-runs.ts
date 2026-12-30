import "server-only";

import { and, eq, inArray, sql } from "drizzle-orm";
import { type OpenUnit, writeRunEnd } from "@/lib/billing/payg/refund";
import type { db } from "@/lib/db";
import {
  directExecutions,
  workflowExecutionLogs,
  workflowExecutions,
  workflows,
} from "@/lib/db/schema";
import type { Tx } from "@/lib/db/tx";
import {
  ACTIVE_RUN_STATUSES,
  type WorkflowExecutionStatus,
} from "@/lib/errors/execution-status";

const REASON = "Cancelled: the organization is being deleted";
const QUEUED: WorkflowExecutionStatus[] = ["phantom", "pending"];
const ACTIVE_DIRECT = ["pending", "running"];

type Executor = typeof db | Tx;

// Through the workflow: older runs do not name their organization themselves.
const workflowsOf = (executor: Executor, organizationId: string) =>
  executor
    .select({ id: workflows.id })
    .from(workflows)
    .where(eq(workflows.organizationId, organizationId));

async function idsIn(
  tx: Tx,
  organizationId: string,
  statuses: readonly WorkflowExecutionStatus[]
): Promise<string[]> {
  const rows = await tx
    .select({ id: workflowExecutions.id })
    .from(workflowExecutions)
    .where(
      and(
        inArray(workflowExecutions.workflowId, workflowsOf(tx, organizationId)),
        inArray(workflowExecutions.status, statuses)
      )
    )
    // One order, so two that do this do not wait for each other.
    .orderBy(workflowExecutions.id);
  return rows.map(({ id }) => id);
}

async function cancelRun(
  unit: OpenUnit,
  executionId: string,
  from: readonly WorkflowExecutionStatus[],
  neverStarted: boolean
): Promise<void> {
  const now = new Date();
  await writeRunEnd({
    within: unit,
    executionId,
    // Not started, so it is not billed, and a payment for it is owed back.
    free: neverStarted,
    write: (q) =>
      q
        .update(workflowExecutions)
        .set({
          status: "cancelled",
          error: REASON,
          completedAt: now,
          duration: sql`(extract(epoch from (${now.toISOString()}::timestamp - ${workflowExecutions.startedAt})) * 1000)::bigint`,
          currentNodeId: null,
          currentNodeName: null,
          ...(neverStarted ? { billable: false } : {}),
        })
        .where(
          and(
            eq(workflowExecutions.id, executionId),
            inArray(workflowExecutions.status, from)
          )
        )
        .returning({ id: workflowExecutions.id }),
    wrote: (rows) => rows.length > 0,
  });
}

/** Runs that wait in the queue and have not started. */
export async function cancelQueuedRuns(
  unit: OpenUnit,
  organizationId: string
): Promise<void> {
  for (const id of await idsIn(unit.tx, organizationId, QUEUED)) {
    await cancelRun(unit, id, QUEUED, true);
  }
}

/** Marks what is still running as cancelled, while the organization is halted. */
export async function cancelRunningRuns(
  unit: OpenUnit,
  organizationId: string
): Promise<void> {
  const { tx } = unit;
  const ids = await idsIn(tx, organizationId, ["running"]);
  for (const id of ids) {
    await cancelRun(unit, id, ["running"], false);
  }
  if (ids.length > 0) {
    await tx
      .update(workflowExecutionLogs)
      .set({ status: "cancelled", error: REASON, completedAt: new Date() })
      .where(
        and(
          inArray(workflowExecutionLogs.executionId, ids),
          eq(workflowExecutionLogs.status, "running")
        )
      );
  }
  await tx
    .update(directExecutions)
    .set({ status: "failed", error: REASON, completedAt: new Date() })
    .where(
      and(
        eq(directExecutions.organizationId, organizationId),
        inArray(directExecutions.status, ACTIVE_DIRECT)
      )
    );
}

/** Whether anything of the organization is running, or queued as well. */
export async function hasActiveRuns(
  executor: Executor,
  organizationId: string,
  statuses: readonly WorkflowExecutionStatus[] = ACTIVE_RUN_STATUSES
): Promise<boolean> {
  const runs = await executor
    .select({ id: workflowExecutions.id })
    .from(workflowExecutions)
    .where(
      and(
        inArray(
          workflowExecutions.workflowId,
          workflowsOf(executor, organizationId)
        ),
        inArray(workflowExecutions.status, statuses)
      )
    )
    .limit(1);
  if (runs.length > 0) {
    return true;
  }
  const direct = await executor
    .select({ id: directExecutions.id })
    .from(directExecutions)
    .where(
      and(
        eq(directExecutions.organizationId, organizationId),
        inArray(directExecutions.status, ACTIVE_DIRECT)
      )
    )
    .limit(1);
  return direct.length > 0;
}
