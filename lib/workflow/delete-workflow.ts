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
import {
  executionLogNotDeleted,
  executionLogSoftDeleteValues,
  softDeleteValues,
} from "@/lib/workflow/soft-delete";

/**
 * Soft-deletes the workflow row and removes its schedules. With
 * `purgeHistory`, its runs and their step logs are soft-deleted too, so usage
 * counters that count every row stay whole.
 */
export async function softDeleteWorkflow(args: {
  workflowId: string;
  purgeHistory: boolean;
  actor: WorkflowSnapshotActor;
  request: Request;
}): Promise<void> {
  const { workflowId, purgeHistory, actor, request } = args;

  await db.transaction(async (tx) => {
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

    await tx
      .update(workflows)
      .set(softDeleteValues())
      .where(eq(workflows.id, workflowId));
  });

  await recordAuditEvent({
    actor,
    action: "workflow.deleted",
    resourceType: "workflow",
    resourceId: workflowId,
    metadata: { ...buildAuditMetadata(request), forced: purgeHistory },
  });
}
