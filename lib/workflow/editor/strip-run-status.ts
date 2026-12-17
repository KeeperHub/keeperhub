import type { WorkflowNode } from "@/lib/workflow/store";

/** Run status is editor display state; it is kept out of what gets saved. */
export function withoutRunStatus<N>(node: N): N {
  const data = (node as { data?: unknown } | null)?.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return node;
  }
  const { status: _status, ...rest } = data as Record<string, unknown>;
  return { ...node, data: rest };
}

export function stripRunStatus<T extends { nodes?: WorkflowNode[] }>(
  workflow: T
): T {
  if (!workflow.nodes) {
    return workflow;
  }
  return { ...workflow, nodes: workflow.nodes.map(withoutRunStatus) };
}
