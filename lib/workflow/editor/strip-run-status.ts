import type { WorkflowNode } from "@/lib/workflow/store";

/** Run status is editor display state; it is kept out of what gets saved. */
export function stripRunStatus<T extends { nodes?: WorkflowNode[] }>(
  workflow: T
): T {
  if (!workflow.nodes) {
    return workflow;
  }
  const nodes = workflow.nodes.map((node) => {
    const { status: _status, ...data } = node.data;
    return { ...node, data };
  });
  return { ...workflow, nodes };
}
