import { AUDIT_ACTIONS } from "@/lib/security/audit-actions";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import { SCOPE_MCP_WRITE } from "@/lib/mcp/oauth-scopes";
import { recordWorkflowCreatedFromSource } from "@/lib/metrics/collectors/prometheus";
import { authFailureResponse, getDualAuthContext } from "@/lib/middleware/auth-helpers";
import { requireScope } from "@/lib/middleware/require-scope";
import { buildAuditMetadata } from "@/lib/security/audit-log";
import { db } from "@/lib/db";
import { workflows } from "@/lib/db/schema";
import {
  beginIdempotentFromRequest,
  idempotencyEarlyResponse,
  recordIdempotentResponse,
} from "@/lib/idempotency";
import { generateId } from "@/lib/utils/id";
import { createDefaultNodes } from "@/lib/workflow/default-definition";
import { applyWorkflowDefinition } from "@/lib/workflow/apply-definition";
import { createGates } from "@/lib/workflow/definition-gates";
import {
  sanitizeNodesKeepingWeb3Connection,
  sanitizeWorkflowData,
} from "@/lib/workflow/editor/sanitize-nodes";
import {
  attachWorkflowMeta,
  jsonWithEtag,
  serializeWorkflowRow,
} from "@/lib/workflow/representation";
import { workflowNotDeleted } from "@/lib/workflow/soft-delete";
import {
  enforceStrictDefinition,
  guardTooDeep,
  tooDeepResponse,
} from "@/lib/workflow/strict-mode";

// Helper to generate workflow name
async function generateWorkflowName(
  name: string,
  organizationId: string
): Promise<string> {
  if (name !== "Untitled Workflow") {
    return name;
  }

  // The org owns every workflow, so the untitled counter is org-scoped.
  const orgWorkflows = await db.query.workflows.findMany({
    where: and(
      eq(workflows.organizationId, organizationId),
      workflowNotDeleted()
    ),
  });

  const count = orgWorkflows.length + 1;
  return `Untitled ${count}`;
}

// A replayed create carries the ETag its body already holds in `meta.etag`.
function replayResponse(early: {
  status: number;
  body: unknown;
}): NextResponse {
  const etag = (early.body as { meta?: { etag?: unknown } } | null)?.meta?.etag;
  return NextResponse.json(early.body, {
    status: early.status,
    ...(typeof etag === "string" ? { headers: { ETag: etag } } : {}),
  });
}

const WORKFLOW_KEY_ERROR_CODES = new Set(["INVALID_KEY", "KEY_CONFLICT"]);

async function isWorkflowKeyFailure(response: Response): Promise<boolean> {
  try {
    const body = (await response.clone().json()) as { error?: unknown };
    return (
      typeof body.error === "string" && WORKFLOW_KEY_ERROR_CODES.has(body.error)
    );
  } catch {
    return false;
  }
}

export async function POST(request: Request) {
  try {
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
    if (!userId) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    // The org owns the workflow (organization_id is NOT NULL). Every account
    // has an org, so a missing one is an unexpected state, not anonymous use.
    if (!organizationId) {
      return NextResponse.json(
        { error: "No active organization" },
        { status: 409 }
      );
    }

    const body = await request.json();

    if (!(body.name && body.nodes && body.edges)) {
      return NextResponse.json(
        { error: "Name, nodes, and edges are required" },
        { status: 400 }
      );
    }

    // Idempotency: a retry with the same key + body returns the original
    // created workflow instead of creating a duplicate shell.
    const idem = await beginIdempotentFromRequest({
      request,
      organizationId,
      scope: "workflow-create",
      requestBody: body,
    });
    if (idem) {
      const early = idempotencyEarlyResponse(idem);
      if (early) {
        return replayResponse(early);
      }
    }

    // Ensure there are always default nodes (trigger + action) if nodes array is empty
    let nodes = body.nodes;
    let edges = body.edges;
    const sentDefinition = { nodes, edges };
    if (nodes.length === 0) {
      const defaults = createDefaultNodes();
      nodes = defaults.nodes;
      edges = defaults.edges;
    }

    // Sanitize nodes/edges: strip React Flow UI state and normalize MCP-generated formats
    const sanitizedResult = guardTooDeep(() => ({
      sentNodes: sanitizeNodesKeepingWeb3Connection(nodes),
      sanitized: sanitizeWorkflowData(nodes, edges),
    }));
    if (!sanitizedResult.ok) {
      return recordIdempotentResponse(
        idem,
        tooDeepResponse(request, "/api/workflows/create", sanitizedResult.error)
      );
    }
    const { sentNodes, sanitized } = sanitizedResult.value;
    nodes = sanitized.nodes;
    edges = sanitized.edges;
    const nonCanonical = enforceStrictDefinition({
      request,
      sent: sentDefinition,
      stored: sanitized,
      endpoint: "/api/workflows/create",
      defaulted: sentDefinition.nodes.length === 0,
    });
    if (nonCanonical) {
      return recordIdempotentResponse(idem, nonCanonical);
    }

    const authActor = {
      userId,
      organizationId,
      authMethod: authContext.authMethod,
      apiKeyId: authContext.apiKeyId,
    };
    const result = await applyWorkflowDefinition({
      gates: createGates({
        nodes,
        sentNodes,
        edges,
        organizationId,
        enabled: body.enabled,
        projectId: body.projectId,
        tagId: body.tagId,
        key: body.key,
        editorSession: authContext.authMethod === "session",
        name: body.name,
      }),
      persist: async () => {
        const workflowName = await generateWorkflowName(
          body.name,
          organizationId
        );
        const [newWorkflow] = await db
          .insert(workflows)
          .values({
            id: generateId(),
            name: workflowName,
            description: body.description,
            nodes,
            edges,
            userId,
            organizationId,
            isAnonymous: false,
            projectId: body.projectId || null,
            tagId: body.tagId || null,
            key: body.key ?? null,
            ...(typeof body.enabled === "boolean"
              ? { enabled: body.enabled }
              : {}),
          })
          .returning();
        return newWorkflow;
      },
      schedule: { nodes, endpoint: "/api/workflows/create" },
      actor: authActor,
      source: "create",
      before: null,
      audit: (created) => ({
        action: AUDIT_ACTIONS.workflowCreated,
        after: { name: created.name, enabled: created.enabled },
        metadata: buildAuditMetadata(request),
      }),
    });
    if (!result.ok) {
      return (await isWorkflowKeyFailure(result.response))
        ? recordIdempotentResponse(idem, result.response)
        : result.response;
    }
    const newWorkflow = result.workflow;

    // Scan-funnel conversion signal: the scan drawer / pending-scan runner
    // tag their create calls with x-keeperhub-source; everything else counts
    // as "other". Header values outside the allowlist are coerced, so the
    // label cannot be polluted by arbitrary client input.
    recordWorkflowCreatedFromSource(
      request.headers.get("x-keeperhub-source")
    );

    return recordIdempotentResponse(
      idem,
      jsonWithEtag(
        await attachWorkflowMeta(
          newWorkflow,
          serializeWorkflowRow(newWorkflow),
          { skipDisabledLookup: true }
        )
      )
    );
  } catch (error) {
    logSystemError(ErrorCategory.DATABASE, "Failed to create workflow", error, {
      endpoint: "/api/workflows/create",
      operation: "create",
    });
    return NextResponse.json(
      {
        error:
          error instanceof Error ? error.message : "Failed to create workflow",
      },
      { status: 500 }
    );
  }
}
