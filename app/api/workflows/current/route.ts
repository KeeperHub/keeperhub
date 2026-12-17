import { and, desc, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { workflows } from "@/lib/db/schema";
import { getOrgContext } from "@/lib/middleware/org-context";
import { isViewerRole } from "@/lib/organization/role-label";
import { viewerReadOnlyResponse } from "@/lib/security/viewer-policy";
import { workflowCoverageResponse } from "@/lib/rpc/engine/org/http";
import { generateId } from "@/lib/utils/id";
import { CURRENT_WORKFLOW_NAME } from "@/lib/workflow/current-workflow";
import {
  draftGates,
  validateWorkflowDefinition,
} from "@/lib/workflow/definition-gates";
import { sanitizeWorkflowData } from "@/lib/workflow/editor/sanitize-nodes";
import {
  ArnSegment,
  Capability,
  type PolicyRole,
  toPolicyRole,
} from "@/lib/policy";
import { enforceControlPlane } from "@/lib/policy/control-plane";
import { getOrgRole } from "@/lib/security/org-role";

/** The caller's role, or nothing when it cannot be established. */
async function orgRoleOf(
  userId: string,
  organizationId: string
): Promise<PolicyRole | null> {
  // Not defaulted to member: a role this build does not recognise, or no
  // membership at all, is not the least authority, it is an unknown actor.
  return toPolicyRole(await getOrgRole(userId, organizationId));
}

export async function GET(request: Request) {
  try {
    const session = await auth.api.getSession({
      headers: request.headers,
    });

    if (!session?.user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const orgContext = await getOrgContext();
    const organizationId = orgContext.organization?.id;
    if (!organizationId) {
      return NextResponse.json({ nodes: [], edges: [] });
    }

    const [currentWorkflow] = await db
      .select()
      .from(workflows)
      .where(
        and(
          eq(workflows.name, CURRENT_WORKFLOW_NAME),
          eq(workflows.userId, session.user.id),
          eq(workflows.organizationId, organizationId)
        )
      )
      .orderBy(desc(workflows.updatedAt))
      .limit(1);

    if (!currentWorkflow) {
      // Return empty workflow if no current state exists
      return NextResponse.json({
        nodes: [],
        edges: [],
      });
    }

    return NextResponse.json({
      id: currentWorkflow.id,
      nodes: currentWorkflow.nodes,
      edges: currentWorkflow.edges,
    });
  } catch (error) {
    logSystemError(
      ErrorCategory.DATABASE,
      "Failed to get current workflow",
      error,
      {
        endpoint: "/api/workflows/current",
        operation: "get",
      }
    );
    return NextResponse.json(
      {
        error:
          error instanceof Error
            ? error.message
            : "Failed to get current workflow",
      },
      { status: 500 }
    );
  }
}

export async function POST(request: Request) {
  try {
    const session = await auth.api.getSession({
      headers: request.headers,
    });

    if (!session?.user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const body = await request.json();
    const { nodes: rawNodes, edges: rawEdges } = body;

    if (!(rawNodes && rawEdges)) {
      return NextResponse.json(
        { error: "Nodes and edges are required" },
        { status: 400 }
      );
    }

    // Sanitize nodes/edges: strip React Flow UI state and normalize formats
    const sanitized = sanitizeWorkflowData(rawNodes, rawEdges);
    const { nodes, edges } = sanitized;
    const orgContext = await getOrgContext();
    const organizationId = orgContext.organization?.id;
    if (!organizationId) {
      return NextResponse.json(
        { error: "No active organization" },
        { status: 409 }
      );
    }
    if (isViewerRole(orgContext.member?.role)) {
      return viewerReadOnlyResponse();
    }

    // Both filters are required: userId scopes the draft to the editing user,
    // organizationId prevents access after the user has left the org.
    const findExistingDraft = async () => {
      const [row] = await db
        .select()
        .from(workflows)
        .where(
          and(
            eq(workflows.name, CURRENT_WORKFLOW_NAME),
            eq(workflows.userId, session.user.id),
            eq(workflows.organizationId, organizationId)
          )
        )
        .limit(1);
      return row;
    };

    // The draft is read only once the integration and plan gates pass.
    const lookup: { draft?: Awaited<ReturnType<typeof findExistingDraft>> } =
      {};
    const gateFailure = await validateWorkflowDefinition(
      draftGates({
        nodes,
        organizationId,
        actionConfigOptions: async () => {
          lookup.draft = await findExistingDraft();
          // Nodes kept as in the stored draft (old "(Flashbots)" ones included) pass, as on PATCH.
          return {
            organizationId,
            edges,
            savedNodes: lookup.draft
              ? sanitizeWorkflowData(lookup.draft.nodes ?? [], []).nodes
              : undefined,
          };
        },
      })
    );
    if (gateFailure) {
      return gateFailure;
    }
    const existingWorkflow = lookup.draft;

    const workflowId = existingWorkflow?.id ?? generateId();

    // Same rule as every other save: a step the organization's RPC settings
    // would leave without a route is refused, not found at run time.
    const rpcRefusal = await workflowCoverageResponse(
      organizationId,
      { id: workflowId, name: CURRENT_WORKFLOW_NAME, nodes },
      existingWorkflow?.nodes
    );
    if (rpcRefusal) {
      return rpcRefusal;
    }

    // Saving a draft creates a workflow, which is a governed change like any
    // other. After the validations above, which need no policy to decide, and
    // before anything is written.
    const role = await orgRoleOf(session.user.id, organizationId);
    if (role === null) {
      return NextResponse.json(
        { error: "You are not a member of this organization" },
        { status: 403 }
      );
    }

    const policyRefusal = await enforceControlPlane({
      organizationId,
      userId: session.user.id,
      role,
      capability: Capability.WORKFLOW_CREATE,
      resource: { type: ArnSegment.WORKFLOW, id: "new" },
    });
    if (policyRefusal) {
      return policyRefusal;
    }

    if (existingWorkflow) {
      // Update existing current workflow
      const [updatedWorkflow] = await db
        .update(workflows)
        .set({
          nodes,
          edges,
          updatedAt: new Date(),
        })
        .where(eq(workflows.id, existingWorkflow.id))
        .returning();

      return NextResponse.json({
        id: updatedWorkflow.id,
        nodes: updatedWorkflow.nodes,
        edges: updatedWorkflow.edges,
      });
    }

    const [savedWorkflow] = await db
      .insert(workflows)
      .values({
        id: workflowId,
        name: CURRENT_WORKFLOW_NAME,
        description: "Auto-saved current workflow",
        nodes,
        edges,
        userId: session.user.id,
        organizationId,
        isAnonymous: false,
      })
      .returning();

    return NextResponse.json({
      id: savedWorkflow.id,
      nodes: savedWorkflow.nodes,
      edges: savedWorkflow.edges,
    });
  } catch (error) {
    logSystemError(
      ErrorCategory.DATABASE,
      "Failed to save current workflow",
      error,
      {
        endpoint: "/api/workflows/current",
        operation: "create",
      }
    );
    return NextResponse.json(
      {
        error:
          error instanceof Error
            ? error.message
            : "Failed to save current workflow",
      },
      { status: 500 }
    );
  }
}
