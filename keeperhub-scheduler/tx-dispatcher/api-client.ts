/**
 * Function Call Workflows API Client
 *
 * Fetches active Function Call trigger workflows from the KeeperHub API and
 * groups them by chain. CHAIN_IDS (comma-separated) limits this process to
 * those chains, so a heavy chain can run in a Deployment of its own.
 */

import {
  type GroupedWorkflows,
  addToGroup,
} from "../lib/chain-loop-service.js";
import { apiRequest } from "../lib/http-client.js";
import type { CallWorkflow, FetchCallWorkflowsResponse } from "../lib/types.js";

/** The chain ids in a CHAIN_IDS value, or null when it names none (all chains). */
export function parseChainIdFilter(
  raw: string | undefined,
): Set<number> | null {
  const ids = (raw ?? "")
    .split(",")
    .map((part) => Number(part.trim()))
    .filter((id) => Number.isSafeInteger(id) && id > 0);
  return ids.length > 0 ? new Set(ids) : null;
}

const chainIdFilter = parseChainIdFilter(process.env.CHAIN_IDS);

export async function fetchCallWorkflows(): Promise<
  GroupedWorkflows<CallWorkflow>
> {
  const data = await apiRequest<FetchCallWorkflowsResponse>(
    "/api/internal/call-workflows?active=true",
  );

  const grouped: GroupedWorkflows<CallWorkflow> = new Map();
  for (const workflow of data.workflows) {
    const chainId = Number(workflow.call.network);
    if (chainIdFilter && !chainIdFilter.has(chainId)) {
      continue;
    }
    const chainData = data.networks[chainId];
    if (!chainData) {
      console.warn(
        `[APIClient] Workflow ${workflow.id} (${workflow.name}): SKIPPED, network ${chainId} not found in available networks`,
      );
      continue;
    }
    addToGroup(grouped, chainData, {
      id: workflow.id,
      name: workflow.name,
      userId: workflow.userId,
      organizationId: workflow.organizationId,
      contractAddress: workflow.call.contractAddress.toLowerCase(),
      selector: workflow.call.selector.toLowerCase(),
      functionAbi: workflow.call.functionAbi,
      argFilters: workflow.call.argFilters,
    });
  }

  console.log(
    `[APIClient] Fetched ${data.workflows.length} Function Call workflow(s), watching ${grouped.size} chain(s)${chainIdFilter ? ` (CHAIN_IDS=${[...chainIdFilter].join(",")})` : ""}`,
  );
  return grouped;
}
