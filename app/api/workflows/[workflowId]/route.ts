import { and, eq, isNull } from "drizzle-orm";
import { workflowWalletsOf } from "@/lib/org-wallets/repository";
import { NextResponse } from "next/server";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import { SCOPE_MCP_WRITE } from "@/lib/mcp/oauth-scopes";
import { authFailureResponse, getDualAuthContext } from "@/lib/middleware/auth-helpers";
import { requireScope } from "@/lib/middleware/require-scope";
import { db } from "@/lib/db";
import { publicTags, workflowExecutions, workflowHistory, workflowPublicTags, workflows } from "@/lib/db/schema";
import { sanitizeDescription } from "@/lib/sanitize-description";
import { getWorkflowAccess } from "@/lib/workflow/access";
import {
  attachWorkflowMeta,
  jsonWithEtag,
  serializeWorkflowRow,
} from "@/lib/workflow/representation";
import {
  isWorkflowRetired,
  orgDeactivatedColumn,
} from "@/lib/workflow/executable";
import { patchWorkflow } from "@/lib/workflow/update-workflow";
import { softDeleteWorkflow } from "@/lib/workflow/delete-workflow";
import { checkIfMatch } from "@/lib/workflow/preconditions";
import { viewerReadOnlyResponse } from "@/lib/security/viewer-policy";

async function fetchWorkflowPublicTags(
  workflowId: string
): Promise<Array<{ id: string; name: string; slug: string }>> {
  const rows = await db
    .select({
      id: publicTags.id,
      name: publicTags.name,
      slug: publicTags.slug,
    })
    .from(workflowPublicTags)
    .innerJoin(publicTags, eq(workflowPublicTags.publicTagId, publicTags.id))
    .where(eq(workflowPublicTags.workflowId, workflowId));
  return rows;
}

// Helper to strip sensitive data from nodes for public viewing
function sanitizeNodesForPublicView(
  nodes: Record<string, unknown>[]
): Record<string, unknown>[] {
  return nodes.map((node) => {
    const sanitizedNode = { ...node };
    if (
      sanitizedNode.data &&
      typeof sanitizedNode.data === "object" &&
      sanitizedNode.data !== null
    ) {
      const data = { ...(sanitizedNode.data as Record<string, unknown>) };
      // Remove integrationId and the picked sender from config to not expose
      // which integrations or wallets are used
      if (
        data.config &&
        typeof data.config === "object" &&
        data.config !== null
      ) {
        const {
          integrationId: _,
          web3Connection: _sender,
          ...configWithoutIntegration
        } = data.config as Record<string, unknown>;
        data.config = configWithoutIntegration;
      }
      sanitizedNode.data = data;
    }
    return sanitizedNode;
  });
}

export async function GET(
  request: Request,
  context: { params: Promise<{ workflowId: string }> }
) {
  try {
    const { workflowId } = await context.params;

    const authContext = await getDualAuthContext(request, { required: false });
    if ("error" in authContext) {
      return authFailureResponse(authContext, request.headers);
    }
    const { userId, organizationId } = authContext;

    // First, try to find the workflow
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
    const { orgDeactivated, ...workflow } = row;

    const access = await getWorkflowAccess(workflow, {
      userId,
      organizationId,
      authMethod: authContext.authMethod,
    });

    // Access control:
    // - Public workflows: anyone can view (sanitized), Hub-listed
    // - Unlisted workflows: anyone with the link can view (sanitized), not on Hub
    // - Private workflows: owner or org member can view
    // - Anonymous workflows: only owner can view
    if (!access.hasFullAccess && workflow.visibility === "private") {
      return NextResponse.json(
        { error: "Workflow not found" },
        { status: 404 }
      );
    }

    // KEEP-440: a soft-deleted workflow stays readable for its owner/org so the
    // UI can render a deleted marker, but is gone for everyone else.
    if (access.isDeleted && !access.hasFullAccess) {
      return NextResponse.json(
        { error: "Workflow not found" },
        { status: 404 }
      );
    }

    const hasFullAccess = access.hasFullAccess;

    // A deactivated workflow, or one whose org was deactivated, is gone for
    // everyone outside the org, the same as a soft-deleted one.
    if (!hasFullAccess && isWorkflowRetired({ ...workflow, orgDeactivated })) {
      return NextResponse.json(
        { error: "Workflow not found" },
        { status: 404 }
      );
    }

    // ?version=N returns a historical snapshot instead of the live row. It is
    // the edit history of a workflow the caller already has full access to, so
    // any current org member can read it (same gate as the /history timeline);
    // the org-wide security audit stays admin/owner only elsewhere.
    const versionParam = new URL(request.url).searchParams.get("version");
    if (versionParam !== null) {
      const versionNumber = Number.parseInt(versionParam, 10);
      if (Number.isNaN(versionNumber)) {
        return NextResponse.json({ error: "Invalid version" }, { status: 400 });
      }
      if (!(hasFullAccess && userId && workflow.organizationId)) {
        return NextResponse.json({ error: "Forbidden" }, { status: 403 });
      }
      const [historyRow] = await db
        .select()
        .from(workflowHistory)
        .where(
          and(
            eq(workflowHistory.workflowId, workflowId),
            eq(workflowHistory.version, versionNumber)
          )
        )
        .limit(1);
      if (!historyRow) {
        return NextResponse.json(
          { error: "Version not found" },
          { status: 404 }
        );
      }
      const snapshot = (historyRow.snapshot ?? {}) as Record<string, unknown>;
      return NextResponse.json({
        ...workflow,
        ...snapshot,
        id: workflow.id,
        version: historyRow.version,
        isHistoricalVersion: true,
        versionCreatedAt: historyRow.createdAt.toISOString(),
        createdAt: workflow.createdAt.toISOString(),
        updatedAt: workflow.updatedAt.toISOString(),
        isOwner: access.canEdit,
        canRead: hasFullAccess,
      });
    }

    const workflowTags = await fetchWorkflowPublicTags(workflowId);

    // For public workflows viewed by non-owners, sanitize sensitive data
    const responseData = {
      ...workflow,
      nodes: hasFullAccess
        ? workflow.nodes
        : sanitizeNodesForPublicView(
            workflow.nodes as Record<string, unknown>[]
          ),
      publicTags: workflowTags,
      // The key is the org's own handle; other readers never see it.
      key: hasFullAccess ? workflow.key : null,
      createdAt: workflow.createdAt.toISOString(),
      updatedAt: workflow.updatedAt.toISOString(),
      // Note: `isOwner` controls edit permissions in the frontend.
      // We use `canEdit` here so that all org members except viewers can
      // edit, not just the original creator. This is a bit of a misnomer but
      // avoids refactoring the frontend atom naming (isWorkflowOwnerAtom).
      isOwner: access.canEdit,
      canRead: hasFullAccess,
    };

    // INFRA-05: Sanitize description for non-owner reads of listed workflows
    if (!hasFullAccess && workflow.isListed && responseData.description) {
      responseData.description = sanitizeDescription(responseData.description);
    }

    const withMeta = await attachWorkflowMeta(
      workflow,
      { ...responseData, ...(await walletFields(workflow, hasFullAccess)) },
      { redactPrivate: !hasFullAccess }
    );
    // The ETag hashes the stored definition; a redacted `meta` has none.
    return jsonWithEtag(withMeta);
  } catch (error) {
    logSystemError(ErrorCategory.DATABASE, "Failed to get workflow", error, {
      endpoint: "/api/workflows/[workflowId]",
    });
    return NextResponse.json(
      {
        error:
          error instanceof Error ? error.message : "Failed to get workflow",
      },
      { status: 500 }
    );
  }
}

/** The workflow's wallet and fallback, for its own org's readers only. */
async function walletFields(
  workflow: { id: string; organizationId: string | null },
  hasFullAccess: boolean
): Promise<{ walletId?: string | null; fallbackWalletId?: string | null }> {
  if (!(hasFullAccess && workflow.organizationId)) {
    return {};
  }
  const setting = (
    await workflowWalletsOf(workflow.organizationId, [workflow.id])
  ).get(workflow.id);
  return {
    walletId: setting?.walletId ?? null,
    fallbackWalletId: setting?.fallbackWalletId ?? null,
  };
}

// Helper to validate workflow access for PATCH/DELETE operations
async function validateWorkflowAccess(
  workflowId: string,
  userId: string | null,
  organizationId: string | null,
  authMethod: "api-key" | "oauth" | "session"
): Promise<{
  workflow: typeof workflows.$inferSelect | null;
  hasAccess: boolean;
  canEdit: boolean;
}> {
  const existingWorkflow = await db.query.workflows.findFirst({
    where: eq(workflows.id, workflowId),
  });

  if (!existingWorkflow) {
    return { workflow: null, hasAccess: false, canEdit: false };
  }

  const access = await getWorkflowAccess(existingWorkflow, {
    userId,
    organizationId,
    authMethod,
  });

  // KEEP-440: a soft-deleted workflow is not mutable. PATCH and DELETE both
  // treat it as not-found rather than re-deleting or editing a tombstone.
  return {
    workflow: existingWorkflow,
    hasAccess: access.hasFullAccess && !access.isDeleted,
    canEdit: access.canEdit,
  };
}

export async function PATCH(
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
    const {
      workflow: existingWorkflow,
      hasAccess,
      canEdit,
    } = await validateWorkflowAccess(
      workflowId,
      userId,
      organizationId,
      authContext.authMethod
    );

    if (!(existingWorkflow && hasAccess)) {
      return NextResponse.json(
        { error: "Workflow not found" },
        { status: 404 }
      );
    }
    if (!canEdit) {
      return viewerReadOnlyResponse();
    }

    const ifMatch = request.headers.get("If-Match");
    const earlyPrecondition = checkIfMatch(ifMatch, existingWorkflow);
    if (earlyPrecondition) {
      return earlyPrecondition;
    }

    const body = await request.json();

    const result = await patchWorkflow({
      workflowId,
      existing: existingWorkflow,
      auth: authContext,
      request,
      body,
      endpoint: "/api/workflows/[workflowId]",
      ifMatch,
    });
    if (result.kind === "response") {
      return result.response;
    }
    const updatedWorkflow = result.workflow;

    return jsonWithEtag(
      await attachWorkflowMeta(
        updatedWorkflow,
        { ...serializeWorkflowRow(updatedWorkflow), isOwner: true },
        { skipDisabledLookup: body.enabled === true }
      )
    );
  } catch (error) {
    logSystemError(ErrorCategory.DATABASE, "Failed to update workflow", error, {
      endpoint: "/api/workflows/[workflowId]",
    });
    return NextResponse.json(
      {
        error:
          error instanceof Error ? error.message : "Failed to update workflow",
      },
      { status: 500 }
    );
  }
}

export async function DELETE(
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

    const { hasAccess, canEdit } = await validateWorkflowAccess(
      workflowId,
      userId,
      organizationId,
      authContext.authMethod
    );

    if (!hasAccess) {
      return NextResponse.json(
        { error: "Workflow not found" },
        { status: 404 }
      );
    }
    if (!canEdit) {
      return viewerReadOnlyResponse();
    }

    // Check for existing executions before deleting
    const { searchParams } = new URL(request.url);
    const force = searchParams.get("force") === "true";

    // Soft-deleted runs (history already purged, see the executions DELETE
    // route) are not "execution history" for this guard's purpose.
    const hasExecutions = await db.query.workflowExecutions.findFirst({
      where: and(
        eq(workflowExecutions.workflowId, workflowId),
        isNull(workflowExecutions.deletedAt)
      ),
      columns: { id: true },
    });

    if (hasExecutions && !force) {
      return NextResponse.json(
        {
          error:
            "Workflow has execution history. Delete executions first before deleting the workflow.",
          hasExecutions: true,
        },
        { status: 409 }
      );
    }

    await softDeleteWorkflow({
      workflowId,
      purgeHistory: force,
      actor: {
        userId,
        organizationId,
        authMethod: authContext.authMethod,
        apiKeyId: authContext.apiKeyId,
      },
      request,
    });

    return NextResponse.json({ success: true });
  } catch (error) {
    // Handle FK constraint violation from race condition (execution inserted between check and delete)
    const cause = error instanceof Error ? error.cause : undefined;
    if (cause && typeof cause === "object" && "code" in cause && cause.code === "23503") {
      return NextResponse.json(
        {
          error:
            "Workflow has execution history. Delete executions first before deleting the workflow.",
        },
        { status: 409 }
      );
    }

    logSystemError(ErrorCategory.DATABASE, "Failed to delete workflow", error, {
      endpoint: "/api/workflows/[workflowId]",
    });
    return NextResponse.json(
      {
        error:
          error instanceof Error ? error.message : "Failed to delete workflow",
      },
      { status: 500 }
    );
  }
}
