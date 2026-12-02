import { NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { workflows } from "@/lib/db/schema";
import { isAnonymousUser } from "@/lib/is-anonymous";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import { SCOPE_MCP_WRITE } from "@/lib/mcp/oauth-scopes";
import { getMetricsCollector } from "@/lib/metrics";
import { MetricNames } from "@/lib/metrics/types";
import { type DualAuthContext, auditFromAuth, authFailureResponse, getDualAuthContext } from "@/lib/middleware/auth-helpers";
import { requireScope } from "@/lib/middleware/require-scope";
import { generateId } from "@/lib/utils/id";
import { applyWorkflowDefinition } from "@/lib/workflow/apply-definition";
import { importGates } from "@/lib/workflow/definition-gates";
import {
  stripIntegrationsFromImportNodes,
  WORKFLOW_EXPORT_VERSION,
  workflowExportV1Schema,
} from "@/lib/workflow/export-schema";
import { sanitizeWorkflowData } from "@/lib/workflow/editor/sanitize-nodes";
import { releaseUnownedSafes } from "@/lib/workflow/release-unowned-safes";
import { attachWorkflowMeta, jsonWithEtag } from "@/lib/workflow/representation";
import { enforceStrictDefinition } from "@/lib/workflow/strict-mode";

const versionedBodySchema = z
  .object({ version: z.unknown() })
  .passthrough();

const MAX_IMPORT_BYTES = 1_048_576; // 1 MB — locked by CONTEXT.md (D-04)

export async function POST(request: Request): Promise<NextResponse> {
  // SEC-02: Reject oversized payloads BEFORE parsing the body. Content-Length
  // is advisory (a hostile client may omit it), so this is a fast-fail path,
  // not the only defense. The Zod .max() caps in workflowExportV1Schema are
  // the ultimate backstop.
  const contentLengthHeader = request.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const contentLength = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(contentLength) && contentLength > MAX_IMPORT_BYTES) {
      return NextResponse.json(
        {
          error: `Import too large: ${contentLength} bytes > ${MAX_IMPORT_BYTES} bytes`,
        },
        { status: 413 }
      );
    }
  }

  let authContext: DualAuthContext | null = null;
  try {
    authContext = await getDualAuthContext(request);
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
    // The org owns the workflow (organization_id is NOT NULL).
    if (!organizationId) {
      return NextResponse.json(
        { error: "No active organization" },
        { status: 409 }
      );
    }

    // Anonymous (auto-provisioned, not signed-in) sessions cannot import.
    // API key and OAuth callers are real principals and pass through.
    if (authContext.authMethod === "session") {
      const session = await auth.api.getSession({ headers: request.headers });
      if (isAnonymousUser(session?.user)) {
        return NextResponse.json(
          { error: "Sign in to import workflows" },
          { status: 403 }
        );
      }
    }

    const rawBody: unknown = await request.json();

    const versionCheck = versionedBodySchema.safeParse(rawBody);
    if (!versionCheck.success) {
      return NextResponse.json(
        { error: "Invalid workflow export: not a JSON object" },
        { status: 400 }
      );
    }
    if (versionCheck.data.version !== WORKFLOW_EXPORT_VERSION) {
      return NextResponse.json(
        {
          error: `Unsupported workflow export version: ${String(
            versionCheck.data.version
          )}. Expected version ${WORKFLOW_EXPORT_VERSION}.`,
        },
        { status: 400 }
      );
    }

    const parsed = workflowExportV1Schema.safeParse(rawBody);
    if (!parsed.success) {
      return NextResponse.json(
        {
          error: "Invalid workflow export format",
          details: parsed.error.issues,
        },
        { status: 400 }
      );
    }

    const exportPayload = parsed.data;

    const importNodes = stripIntegrationsFromImportNodes(exportPayload.nodes);
    const sanitizedImport = sanitizeWorkflowData(
      importNodes,
      exportPayload.edges as Record<string, unknown>[]
    );
    const nonCanonical = enforceStrictDefinition({
      request,
      sent: { nodes: importNodes, edges: exportPayload.edges },
      stored: sanitizedImport,
      endpoint: "/api/workflows/import",
    });
    if (nonCanonical) {
      return nonCanonical;
    }
    // An export can come from any organization: a step on a Safe this one does
    // not own has no sender until one is picked.
    const { nodes: importedNodes, needingSender: stepsNeedingSender } =
      await releaseUnownedSafes(sanitizedImport.nodes, organizationId);
    const sanitized = { ...sanitizedImport, nodes: importedNodes };

    const result = await applyWorkflowDefinition({
      gates: importGates({ nodes: sanitized.nodes, organizationId }),
      persist: async () => {
        const [inserted] = await db
          .insert(workflows)
          .values({
            id: generateId(),
            name: exportPayload.workflow.name,
            description: exportPayload.workflow.description,
            nodes: sanitized.nodes,
            edges: sanitized.edges,
            userId,
            organizationId,
            isAnonymous: false,
          })
          .returning();
        return inserted;
      },
      schedule: { nodes: sanitized.nodes, endpoint: "/api/workflows/import" },
      actor: {
        userId,
        organizationId,
        authMethod: authContext.authMethod,
        apiKeyId: authContext.apiKeyId,
      },
      source: "create",
      before: null,
    });
    if (!result.ok) {
      return result.response;
    }
    const newWorkflow = result.workflow;

    // Aggregate-only counter to avoid Prometheus label-cardinality blow-up.
    // Per-workflow attribution is available via the structured logs on this
    // route if needed.
    getMetricsCollector().incrementCounter(MetricNames.WORKFLOW_IMPORTS_TOTAL);

    return jsonWithEtag(
      await attachWorkflowMeta(
        newWorkflow,
        {
          ...newWorkflow,
          createdAt: newWorkflow.createdAt.toISOString(),
          updatedAt: newWorkflow.updatedAt.toISOString(),
          integrationBindings: exportPayload.integrationBindings,
          stepsNeedingSender,
        },
        { skipDisabledLookup: true }
      )
    );
  } catch (error) {
    logSystemError(ErrorCategory.DATABASE, "Failed to import workflow", error, {
      endpoint: "/api/workflows/import",
      operation: "import",
      ...auditFromAuth(authContext),
    });
    return NextResponse.json(
      {
        error:
          error instanceof Error ? error.message : "Failed to import workflow",
      },
      { status: 500 }
    );
  }
}
