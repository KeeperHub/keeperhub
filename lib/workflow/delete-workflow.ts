import { and, eq, inArray, isNull } from "drizzle-orm";
import { db } from "@/lib/db";
import {
  workflowExecutionLogs,
  workflowExecutions,
  workflowSchedules,
  workflows,
} from "@/lib/db/schema";
import { buildAuditMetadata, recordAuditEvent } from "@/lib/security/audit-log";
import type { WorkflowSnapshotActor } from "@/lib/workflow/history";
import { lockWorkflowRow } from "@/lib/workflow/preconditions";
import {
  executionLogNotDeleted,
  executionLogSoftDeleteValues,
  softDeleteValues,
} from "@/lib/workflow/soft-delete";

type KeyGuard = { key: string; organizationId: string };

function matchesKey(
  row: typeof workflows.$inferSelect,
  guard: KeyGuard
): boolean {
  return (
    row.key === guard.key &&
    row.organizationId === guard.organizationId &&
    row.deletedAt === null
  );
}

/**
 * Soft-deletes the workflow row and removes its schedules. With
 * `purgeHistory`, its runs and their step logs are soft-deleted too, so usage
 * counters that count every row stay whole.
 *
 * With `onlyIfKey`, the row is locked first and nothing happens unless it still
 * has that key, in that organization, and is not deleted: a workflow renamed
 * since the caller resolved the key keeps its runs. Returns false then.
 */
export async function softDeleteWorkflow(args: {
  workflowId: string;
  purgeHistory: boolean;
  actor: WorkflowSnapshotActor;
  request: Request;
  onlyIfKey?: KeyGuard;
}): Promise<boolean> {
  const { workflowId, purgeHistory, actor, request, onlyIfKey } = args;

  const deleted = await db.transaction(async (tx) => {
    if (onlyIfKey) {
      const locked = await lockWorkflowRow(tx, workflowId);
      if (!(locked && matchesKey(locked, onlyIfKey))) {
        return false;
      }
    }
    if (purgeHistory) {
      // Only the runs not already purged, so a second pass cannot restamp
      // a run to a later instant than the logs it was purged with.
      const executions = await tx.query.workflowExecutions.findMany({
        where: and(
          eq(workflowExecutions.workflowId, workflowId),
          isNull(workflowExecutions.deletedAt)
        ),
        columns: { id: true },
      });
      const executionIds = executions.map((e) => e.id);

      if (executionIds.length > 0) {
        const purgedAt = new Date();

        await tx
          .update(workflowExecutionLogs)
          .set(executionLogSoftDeleteValues(purgedAt))
          .where(
            and(
              inArray(workflowExecutionLogs.executionId, executionIds),
              executionLogNotDeleted()
            )
          );

        // Same set the logs update used, so a run that committed after the
        // snapshot is not marked deleted while its logs stay visible.
        await tx
          .update(workflowExecutions)
          .set({ deletedAt: purgedAt })
          .where(inArray(workflowExecutions.id, executionIds));
      }
    }

    await tx
      .delete(workflowSchedules)
      .where(eq(workflowSchedules.workflowId, workflowId));

    if (!onlyIfKey) {
      await tx
        .update(workflows)
        .set(softDeleteValues())
        .where(eq(workflows.id, workflowId));
      return true;
    }
    const rows = await tx
      .update(workflows)
      .set(softDeleteValues())
      .where(
        and(
          eq(workflows.id, workflowId),
          eq(workflows.key, onlyIfKey.key),
          eq(workflows.organizationId, onlyIfKey.organizationId),
          isNull(workflows.deletedAt)
        )
      )
      .returning({ id: workflows.id });
    return rows.length > 0;
  });
  if (!deleted) {
    return false;
  }

  await recordAuditEvent({
    actor,
    action: "workflow.deleted",
    resourceType: "workflow",
    resourceId: workflowId,
    metadata: { ...buildAuditMetadata(request), forced: purgeHistory },
  });
  return true;
}
