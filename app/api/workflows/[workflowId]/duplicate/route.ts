import { and, eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import { NextResponse } from "next/server";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import { SCOPE_MCP_WRITE } from "@/lib/mcp/oauth-scopes";
import { authFailureResponse, getDualAuthContext } from "@/lib/middleware/auth-helpers";
import { requireScope } from "@/lib/middleware/require-scope";
import { db } from "@/lib/db";
import { workflows } from "@/lib/db/schema";
import { extractActionTypeNodes } from "@/lib/features";
import { enforceWorkflowFeatures } from "@/lib/features/route-guard";
import { syncPersistedWorkflowSchedule } from "@/lib/schedule-service";
import { generateId } from "@/lib/utils/id";
import { remapNodeReferencesInConfig } from "@/lib/utils/template";
import { findActionById, flattenConfigFields } from "@/plugins/registry";
import { getWorkflowAccess } from "@/lib/workflow/access";
import { recordWorkflowSnapshot } from "@/lib/workflow/history";
import { listStepsNeedingSender } from "@/lib/workflow/copy-safe-connections";
import { releaseUnownedSafes } from "@/lib/workflow/release-unowned-safes";
import { sanitizeWorkflowData } from "@/lib/workflow/editor/sanitize-nodes";
import {
  clearStrayToggles,
  formatActionConfigValidationResponse,
  type WorkflowNodeForValidation,
} from "@/lib/workflow/validation/action-config";
import { validateSendModeForSave } from "@/lib/workflow/validation/send-mode";
import { workflowNotDeleted } from "@/lib/workflow/soft-delete";
import { stripOrgRpcSelection } from "@/lib/workflow/strip-org-rpc-selection";
import { workflowCoverageResponse } from "@/lib/rpc/engine/org/http";
import {
  isWorkflowRetired,
  orgDeactivatedColumn,
} from "@/lib/workflow/executable";
// Node type for type-safe node manipulation
type WorkflowNodeLike = {
  id: string;
  data?: {
    config?: {
      integrationId?: string;
      [key: string]: unknown;
    };
    status?: string;
    [key: string]: unknown;
  };
  [key: string]: unknown;
};

/**
 * Config keys on this action that hold a node id on its own rather than inside
 * a `{{@nodeId:...}}` template, so duplication knows which bare values to
 * rewrite. Derived from the field type, so a plugin adding a node picker is
 * covered without touching this file.
 */
function nodeReferenceKeys(actionType: unknown): ReadonlySet<string> {
  if (typeof actionType !== "string") {
    return new Set();
  }
  const action = findActionById(actionType);
  if (!action?.configFields) {
    return new Set();
  }
  const keys = new Set<string>();
  for (const field of flattenConfigFields(action.configFields)) {
    if (field.type?.endsWith("-node-select")) {
      keys.add(field.key);
    }
  }
  return keys;
}

/** Duplicate nodes with new IDs, strip integration IDs, and remap node refs in config */
function duplicateNodes(
  oldNodes: WorkflowNodeLike[],
  idMap: Map<string, string>
): WorkflowNodeLike[] {
  return oldNodes.map((node) => {
    const newId = idMap.get(node.id) ?? nanoid();
    const newNode: WorkflowNodeLike = { ...node, id: newId };
    if (newNode.data) {
      const data = { ...newNode.data };
      if (data.config) {
        const { integrationId: _, ...configWithoutIntegration } = data.config;
        data.config = remapNodeReferencesInConfig(
          configWithoutIntegration,
          idMap,
          nodeReferenceKeys(data.config.actionType)
        );
      }
      data.status = "idle";
      newNode.data = data;
    }
    return newNode;
  });
}

// Edge type for type-safe edge manipulation
type WorkflowEdgeLike = {
  id: string;
  source: string;
  target: string;
  [key: string]: unknown;
};

// Helper to update edge references to new node IDs
function updateEdgeReferences(
  edges: WorkflowEdgeLike[],
  oldNodes: WorkflowNodeLike[],
  newNodes: WorkflowNodeLike[]
): WorkflowEdgeLike[] {
  // Create mapping from old node IDs to new node IDs
  const idMap = new Map<string, string>();
  oldNodes.forEach((oldNode, index) => {
    idMap.set(oldNode.id, newNodes[index].id);
  });

  return edges.map((edge) => ({
    ...edge,
    id: nanoid(),
    source: idMap.get(edge.source) || edge.source,
    target: idMap.get(edge.target) || edge.target,
  }));
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Sequential workflow duplication logic
export async function POST(
  request: Request,
  context: { params: Promise<{ workflowId: string }> }
) {
  try {
    const { workflowId } = await context.params;
    const authContext = await getDualAuthContext(request);
    if ("error" in authContext) {
      return authFailureResponse(authContext, request.headers);
    }

    const scopeError = requireScope(authContext.scope, SCOPE_MCP_WRITE, {
      credentialType: authContext.authMethod,
    });
    if (scopeError) {
      return scopeError;
    }

    const { userId, organizationId } = authContext;

    if (!userId && !organizationId) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    // The duplicate is owned by the caller's org (organization_id is NOT NULL).
    if (!organizationId) {
      return NextResponse.json(
        { error: "No active organization" },
        { status: 409 }
      );
    }

    // Find the workflow to duplicate
    const row = await db.query.workflows.findFirst({
      where: eq(workflows.id, workflowId),
      extras: { orgDeactivated: orgDeactivatedColumn() },
    });

    if (!row) {
      return NextResponse.json(
        { error: "Workflow not found" },
        { status: 404 }
      );
    }
    const { orgDeactivated, ...sourceWorkflow } = row;

    const access = await getWorkflowAccess(sourceWorkflow, {
      userId,
      organizationId,
      authMethod: authContext.authMethod,
    });

    // If not owner, check if workflow is public
    if (!access.hasFullAccess && sourceWorkflow.visibility !== "public") {
      return NextResponse.json(
        { error: "Workflow not found" },
        { status: 404 }
      );
    }

    // A soft-deleted workflow cannot be duplicated, and nobody outside the
    // org can copy one that is deactivated or whose org is.
    if (
      access.isDeleted ||
      (!access.hasFullAccess &&
        isWorkflowRetired({ ...sourceWorkflow, orgDeactivated }))
    ) {
      return NextResponse.json(
        { error: "Workflow not found" },
        { status: 404 }
      );
    }

    // Generate new IDs for nodes
    const oldNodes = sourceWorkflow.nodes as WorkflowNodeLike[];
    const idMap = new Map<string, string>();
    for (const n of oldNodes) {
      idMap.set(n.id, nanoid());
    }
    const duplicatedNodes = duplicateNodes(oldNodes, idMap);
    const duplicatedEdges = updateEdgeReferences(
      sourceWorkflow.edges as WorkflowEdgeLike[],
      oldNodes,
      duplicatedNodes
    );

    // Sanitize nodes/edges: strip React Flow UI state and normalize formats
    const sanitized = sanitizeWorkflowData(
      duplicatedNodes as Record<string, unknown>[],
      duplicatedEdges as Record<string, unknown>[]
    );
    // Cross-org: no stray toggles, EOA pick or pinned RPC config, as those
    // belong to the source org, and a foreign Safe leaves no sender.
    // Same-org keeps every value but still names steps with no sender.
    const { nodes: newNodes, needingSender: stepsNeedingSender } =
      sourceWorkflow.organizationId === organizationId
        ? {
            nodes: sanitized.nodes,
            needingSender: listStepsNeedingSender(sanitized.nodes),
          }
        : await releaseUnownedSafes(
            stripOrgRpcSelection(clearStrayToggles(sanitized.nodes)),
            organizationId
          );
    const newEdges = sanitized.edges;

    const featureGuard = await enforceWorkflowFeatures(
      extractActionTypeNodes(newNodes),
      organizationId
    );
    if (featureGuard.blocked) {
      return featureGuard.response;
    }

    // A copied bundle step is checked for the copy's organization, so a copy
    // it cannot run is refused whole; other steps pass as saved.
    const sendModes = await validateSendModeForSave(
      newNodes as WorkflowNodeForValidation[],
      {
        savedNodes: newNodes as WorkflowNodeForValidation[],
        recheckBundles: true,
        copy: true,
        organizationId,
        edges: newEdges,
      }
    );
    if (!sendModes.valid) {
      return NextResponse.json(
        formatActionConfigValidationResponse(sendModes, {
          lead: "This workflow cannot be copied into your organization.",
          end: "Nothing was copied.",
        }),
        { status: 422 }
      );
    }

    // Count workflows in the owning org to generate a unique name.
    const existingWorkflows = await db.query.workflows.findMany({
      where: and(
        eq(workflows.organizationId, organizationId),
        workflowNotDeleted()
      ),
    });

    // Generate a unique name
    const baseName = `${sourceWorkflow.name} (Copy)`;
    let workflowName = baseName;
    const existingNames = new Set(existingWorkflows.map((w) => w.name));

    if (existingNames.has(workflowName)) {
      let counter = 2;
      while (existingNames.has(`${baseName} ${counter}`)) {
        counter += 1;
      }
      workflowName = `${baseName} ${counter}`;
    }

    // Create the duplicated workflow
    const newWorkflowId = generateId();
    const rpcRefusal = await workflowCoverageResponse(organizationId, {
      id: newWorkflowId,
      name: workflowName,
      nodes: newNodes,
    });
    if (rpcRefusal) {
      return rpcRefusal;
    }

    const [newWorkflow] = await db
      .insert(workflows)
      .values({
        id: newWorkflowId,
        name: workflowName,
        description: sourceWorkflow.description,
        nodes: newNodes,
        edges: newEdges,
        userId: userId ?? sourceWorkflow.userId,
        organizationId,
        isAnonymous: false,
        visibility: "private", // Duplicated workflows are always private
        sourceWorkflowId: sourceWorkflow.visibility === "public" ? workflowId : null,
      })
      .returning();

    // The copy needs its own schedule row. It is created disabled, so the row
    // stays inert until the user enables the copy.
    await syncPersistedWorkflowSchedule(
      newWorkflow.id,
      newNodes as Parameters<typeof syncPersistedWorkflowSchedule>[1],
      "/api/workflows/[workflowId]/duplicate"
    );

    // The copy's first version: History can restore it, and a needs-sender
    // mark it leaves is one a later save may bring back.
    await recordWorkflowSnapshot({
      workflowId: newWorkflow.id,
      before: null,
      after: newWorkflow,
      actor: {
        userId: userId ?? null,
        organizationId,
        authMethod: authContext.authMethod,
        apiKeyId: authContext.apiKeyId,
      },
      source: "create",
    });

    return NextResponse.json({
      ...newWorkflow,
      createdAt: newWorkflow.createdAt.toISOString(),
      updatedAt: newWorkflow.updatedAt.toISOString(),
      isOwner: true,
      stepsNeedingSender,
    });
  } catch (error) {
    logSystemError(
      ErrorCategory.DATABASE,
      "Failed to duplicate workflow",
      error,
      {
        endpoint: "/api/workflows/[workflowId]/duplicate",
        operation: "create",
      }
    );
    return NextResponse.json(
      {
        error:
          error instanceof Error
            ? error.message
            : "Failed to duplicate workflow",
      },
      { status: 500 }
    );
  }
}
