/** The path of a workflow's Runs panel. */
export function runsPath(workflowId: string): string {
  return `/workflows/${encodeURIComponent(workflowId)}?tab=runs`;
}

/** The search param of runPath that names the run. */
export const RUN_LINK_PARAM = "run";

/** The path that opens one run in its workflow's Runs panel. */
export function runPath(workflowId: string, executionId: string): string {
  return `${runsPath(workflowId)}&${RUN_LINK_PARAM}=${encodeURIComponent(executionId)}`;
}
