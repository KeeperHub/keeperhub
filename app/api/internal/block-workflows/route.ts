import { NextResponse } from "next/server";
import { authenticateInternalService } from "@/lib/internal-service-auth";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import {
  selectEnabledChains,
  selectTriggerWorkflows,
} from "@/lib/workflow/internal-trigger-workflows";
import { type WorkflowNode, WorkflowTriggerEnum } from "@/lib/workflow/store";

/** The chainId a trigger node targets (config.network), or null if absent/unparseable. */
function triggerChainId(node: WorkflowNode | undefined): number | null {
  const raw = node?.data?.config?.network;
  if (typeof raw !== "string" && typeof raw !== "number") {
    return null;
  }
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

export async function GET(request: Request): Promise<NextResponse> {
  const auth = await authenticateInternalService(request);
  if (!auth.authenticated) {
    return NextResponse.json(
      { error: auth.error ?? "Unauthorized" },
      { status: auth.status }
    );
  }

  try {
    const { searchParams } = new URL(request.url);
    const filterActive = searchParams.get("active") === "true";

    // Additive chainType filter. Default "evm" preserves prior behavior;
    // "solana" scopes the response for the solana-tracker service.
    const requestedChainType =
      searchParams.get("chainType") === "solana" ? "solana" : "evm";

    // KEEP-440: never hand a soft-deleted workflow to the block watcher.
    const matchedWorkflows = await selectTriggerWorkflows(
      WorkflowTriggerEnum.BLOCK,
      filterActive
    );
    const blockWorkflows = matchedWorkflows.map(
      ({ triggerNode, ...workflow }) => ({
        ...workflow,
        nodes: triggerNode ? [triggerNode] : [],
      })
    );

    const networkMap = await selectEnabledChains();

    // Asymmetric chainType filter: "evm" is the default bucket (keep unless the
    // network resolves to a Solana chain), "solana" keeps only Solana-network
    // workflows. Missing/unresolvable networks stay in "evm".
    const solanaChainIds = new Set<number>(
      Object.values(networkMap)
        .filter((network) => network.chainType === "solana")
        .map((network) => network.chainId)
    );
    const filteredWorkflows = blockWorkflows.filter((workflow) => {
      const chainId = triggerChainId(workflow.nodes[0]);
      const isSolana = chainId !== null && solanaChainIds.has(chainId);
      return requestedChainType === "solana" ? isSolana : !isSolana;
    });

    return NextResponse.json({
      workflows: filteredWorkflows,
      networks: networkMap,
    });
  } catch (error) {
    logSystemError(
      ErrorCategory.DATABASE,
      "Failed to get block trigger workflows",
      error,
      { endpoint: "/api/internal/block-workflows", operation: "get" }
    );
    return NextResponse.json(
      {
        error:
          error instanceof Error
            ? error.message
            : "Failed to get block trigger workflows",
      },
      { status: 500 }
    );
  }
}
