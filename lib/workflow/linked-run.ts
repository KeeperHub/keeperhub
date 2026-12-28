import type { api, ExecutionSummary } from "@/lib/api-client";
import { ACTIVE_RUN_STATUSES } from "@/lib/errors/execution-status";
import { skipReasonOf } from "@/lib/workflow/executor/run-outcome-keys";

type LoadedRun = Awaited<ReturnType<typeof api.workflow.getExecutionLogs>>;

/** What a link to a run that is not in the loaded list shows. */
export type LinkedRun =
  | { id: string; state: "found"; run: ExecutionSummary }
  | { id: string; state: "missing" }
  | { id: string; state: "failed" };

const RUN_ID = /^[\w-]+$/;

/** Whether a link's id can name a run; anything else is not asked for. */
export function isRunId(id: string): boolean {
  return RUN_ID.test(id);
}

/**
 * The linked run as a row of the list; missing when it was deleted or belongs
 * to another workflow, so nothing about it shows. What only the list knows
 * (its version, how often it was refused) stays empty.
 */
export function linkedRunOf(
  id: string,
  workflowId: string,
  { execution, logs }: LoadedRun
): LinkedRun {
  if (execution.workflowId !== workflowId || execution.deletedAt) {
    return { id, state: "missing" };
  }
  const status = execution.status as ExecutionSummary["status"];
  return {
    id,
    state: "found",
    run: {
      id: execution.id,
      workflowId: execution.workflowId,
      userId: execution.userId,
      status,
      error: execution.error,
      errorType: execution.errorType,
      errorCategory: execution.errorCategory,
      errorCode: execution.errorCode,
      startedAt: execution.startedAt,
      completedAt: execution.completedAt,
      duration: execution.duration,
      totalSteps: null,
      completedSteps: null,
      currentNodeId: null,
      currentNodeName: null,
      lastSuccessfulNodeId: null,
      lastSuccessfulNodeName: null,
      ranVersion: null,
      refusals: null,
      skipReason: skipReasonOf(execution),
      stepCount: new Set(logs.map((log) => log.nodeId)).size,
      startState: execution.startState,
      trigger: execution.trigger,
      blockNumber: execution.blockNumber,
      sourceAt: execution.sourceAt,
      pickedUpAt: execution.pickedUpAt,
      executionStartedAt: execution.executionStartedAt,
      startupMs: execution.startupMs,
      triggerDelayMs: execution.triggerDelayMs,
      queueMs: execution.queueMs,
      runnerStartMs: execution.runnerStartMs,
      executionMs: execution.executionMs,
      startType: execution.startType,
      lowLatencyFallbackReason: execution.lowLatencyFallbackReason,
      lowLatencySetting: execution.lowLatencySetting,
    },
  };
}

/** Whether a linked run can still change, so it is read again. */
export function linkedRunIsLive(linked: LinkedRun | null): boolean {
  return (
    linked?.state === "found" &&
    (linked.run.status === "unconfirmed" ||
      ACTIVE_RUN_STATUSES.includes(linked.run.status))
  );
}
