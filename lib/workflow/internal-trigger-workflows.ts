import { and, eq, getTableColumns, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { chains, workflows } from "@/lib/db/schema";
import { workflowNotDeleted } from "@/lib/workflow/soft-delete";
import type { WorkflowNode, WorkflowTriggerType } from "@/lib/workflow/store";

export type TriggerWorkflow = {
  id: string;
  name: string;
  userId: string;
  organizationId: string | null;
  enabled: boolean;
  triggerNode: WorkflowNode | undefined;
};

/**
 * Workflows whose trigger node has this trigger type, for the dispatchers'
 * internal discovery endpoints. A soft-deleted workflow is never returned.
 */
export async function selectTriggerWorkflows(
  triggerType: WorkflowTriggerType,
  filterActive: boolean
): Promise<TriggerWorkflow[]> {
  const triggerFilter = sql`${workflows.nodes} @> ${JSON.stringify([
    { data: { type: "trigger", config: { triggerType } } },
  ])}::jsonb`;
  const conditions = filterActive
    ? and(eq(workflows.enabled, true), triggerFilter, workflowNotDeleted())
    : and(triggerFilter, workflowNotDeleted());

  const rows = await db
    .select({
      id: workflows.id,
      name: workflows.name,
      userId: workflows.userId,
      organizationId: workflows.organizationId,
      enabled: workflows.enabled,
      nodes: workflows.nodes,
    })
    .from(workflows)
    .where(conditions);

  return rows.map(({ nodes, ...workflow }) => ({
    ...workflow,
    triggerNode: (nodes as WorkflowNode[]).find(
      (node) => node.data?.type === "trigger"
    ),
  }));
}

// Extra broadcast URLs are left out: no dispatcher reads them.
function chainColumnsWithoutBroadcastUrls(): Omit<
  (typeof chains)["_"]["columns"],
  "broadcastRpcUrls"
> {
  const { broadcastRpcUrls: _broadcastRpcUrls, ...columns } =
    getTableColumns(chains);
  return columns;
}

/** Every enabled chain, keyed by chain id. */
export async function selectEnabledChains(): Promise<
  Record<number, Omit<typeof chains.$inferSelect, "broadcastRpcUrls">>
> {
  const enabled = await db
    .select(chainColumnsWithoutBroadcastUrls())
    .from(chains)
    .where(eq(chains.isEnabled, true));
  const networkMap: Record<
    number,
    Omit<typeof chains.$inferSelect, "broadcastRpcUrls">
  > = {};
  for (const network of enabled) {
    networkMap[network.chainId] = network;
  }
  return networkMap;
}
