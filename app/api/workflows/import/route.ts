import { NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { workflows } from "@/lib/db/schema";
import { filterUsableIntegrationIds } from "@/lib/integrations/authorization";
import { isAnonymousUser } from "@/lib/is-anonymous";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import { SCOPE_MCP_WRITE } from "@/lib/mcp/oauth-scopes";
import { getMetricsCollector } from "@/lib/metrics";
import { MetricNames } from "@/lib/metrics/types";
import { type DualAuthContext, auditFromAuth, authFailureResponse, getDualAuthContext } from "@/lib/middleware/auth-helpers";
import { requireScope } from "@/lib/middleware/require-scope";
import { generateId } from "@/lib/utils/id";
import { applyWorkflowDefinition } from "@/lib/workflow/apply-definition";
import { rejectOversizedBody } from "@/lib/workflow/body-limit";
import { importGates } from "@/lib/workflow/definition-gates";
import {
  CONNECTION_IDS_KEPT,
  collectConnectionIds,
  keepUsableConnectionsInImportNodes,
  stripIntegrationsFromImportNodes,
  WORKFLOW_EXPORT_VERSION,
  workflowExportV1Schema,
} from "@/lib/workflow/export-schema";
import { sanitizeWorkflowData } from "@/lib/workflow/editor/sanitize-nodes";
import { releaseUnownedSafes } from "@/lib/workflow/release-unowned-safes";
import {
  attachWorkflowMeta,
  jsonWithEtag,
  serializeWorkflowRow,
} from "@/lib/workflow/representation";
import {
  enforceStrictDefinition,
  guardTooDeep,
  tooDeepResponse,
} from "@/lib/workflow/strict-mode";
import {
  clearedForeignCopyKeys,
  clearForeignCopyFields,
} from "@/lib/workflow/validation/action-config";

const versionedBodySchema = z
  .object({ version: z.unknown() })
  .passthrough();

export async function POST(request: Request): Promise<NextResponse> {
  // SEC-02: Reject oversized payloads BEFORE parsing the body. The Zod .max()
  // caps in workflowExportV1Schema are the ultimate backstop.
  const tooLarge = rejectOversizedBody(request, "Import");
  if (tooLarge) {
    return tooLarge;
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

    // A file that kept its connection ids keeps only this organization's.
    let importNodes: Record<string, unknown>[];
    let stepsNeedingConnection: number | undefined;
    if (exportPayload.connectionIds === CONNECTION_IDS_KEPT) {
      const usableIds = await filterUsableIntegrationIds(
        collectConnectionIds(exportPayload.nodes),
        { organizationId }
      );
      const kept = keepUsableConnectionsInImportNodes(
        exportPayload.nodes,
        usableIds
      );
      importNodes = kept.nodes;
      stepsNeedingConnection = kept.stepsNeedingConnection;
    } else {
      importNodes = stripIntegrationsFromImportNodes(exportPayload.nodes);
    }
    const sanitizedResult = guardTooDeep(() =>
      sanitizeWorkflowData(
        importNodes,
        exportPayload.edges as Record<string, unknown>[]
      )
    );
    if (!sanitizedResult.ok) {
      return tooDeepResponse(
        request,
        "/api/workflows/import",
        sanitizedResult.error
      );
    }
    const sanitizedImport = sanitizedResult.value;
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
    // An import is foreign content by construction: fields an action
    // marks as the author's own to type (the Paid Request payee) are
    // cleared, so the importer has to supply them before the workflow
    // can act on them. The cleared keys go to the action-config gate
    // below: a required field this call cleared saves unset rather
    // than failing the import, and the step refuses to run until the
    // importer supplies it.
    const clearedKeys = clearedForeignCopyKeys(importedNodes);
    const sanitized = {
      ...sanitizedImport,
      nodes: clearForeignCopyFields(importedNodes),
    };

    const result = await applyWorkflowDefinition({
      gates: importGates({
        nodes: sanitized.nodes,
        edges: sanitized.edges,
        organizationId,
        clearedFields: clearedKeys,
      }),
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
          ...serializeWorkflowRow(newWorkflow),
          integrationBindings: exportPayload.integrationBindings,
          stepsNeedingSender,
          ...(stepsNeedingConnection === undefined
            ? {}
            : { stepsNeedingConnection }),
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
