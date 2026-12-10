import { NextResponse } from "next/server";
import { authenticateInternalService } from "@/lib/internal-service-auth";
import { ErrorCategory, logSystemError, logWarn } from "@/lib/logging";
import {
  type FunctionCallSpec,
  resolveFunctionCallTrigger,
} from "@/lib/workflow/function-call-trigger";
import {
  selectEnabledChains,
  selectTriggerWorkflows,
  type TriggerWorkflow,
} from "@/lib/workflow/internal-trigger-workflows";
import { WorkflowTriggerEnum } from "@/lib/workflow/store";

/**
 * Function Call trigger workflows for the transaction dispatcher, each with
 * the contract, selector, function ABI and argument filters it matches on,
 * plus the enabled EVM chains. A workflow whose trigger does not resolve is
 * left out, as the dispatcher could not match it.
 */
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

    const matchedWorkflows = await selectTriggerWorkflows(
      WorkflowTriggerEnum.FUNCTION_CALL,
      filterActive
    );
    const allChains = await selectEnabledChains();
    const networks = Object.fromEntries(
      Object.entries(allChains).filter(
        ([, network]) => network.chainType !== "solana"
      )
    );

    const callWorkflows: Array<
      Omit<TriggerWorkflow, "triggerNode"> & { call: FunctionCallSpec }
    > = [];
    for (const { triggerNode, ...workflow } of matchedWorkflows) {
      const { spec, issues } = resolveFunctionCallTrigger(
        triggerNode?.data?.config ?? {}
      );
      if (!spec) {
        logWarn("[CallWorkflows] Skipping unresolvable Function Call trigger", {
          workflowId: workflow.id,
          issues: issues.map((issue) => issue.message).join(" "),
        });
        continue;
      }
      if (!(Number(spec.network) in networks)) {
        continue;
      }
      callWorkflows.push({ ...workflow, call: spec });
    }

    return NextResponse.json({ workflows: callWorkflows, networks });
  } catch (error) {
    logSystemError(
      ErrorCategory.DATABASE,
      "Failed to get function call trigger workflows",
      error,
      { endpoint: "/api/internal/call-workflows", operation: "get" }
    );
    return NextResponse.json(
      {
        error:
          error instanceof Error
            ? error.message
            : "Failed to get function call trigger workflows",
      },
      { status: 500 }
    );
  }
}
