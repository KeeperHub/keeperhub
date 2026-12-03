import { NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { validateWorkflowIntegrations } from "@/lib/db/integrations";
import { workflows } from "@/lib/db/schema";
import { extractActionTypeNodes } from "@/lib/features";
import { filterUsableIntegrationIds } from "@/lib/integrations/authorization";
import { enforceWorkflowFeatures } from "@/lib/features/route-guard";
import { isAnonymousUser } from "@/lib/is-anonymous";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import { SCOPE_MCP_WRITE } from "@/lib/mcp/oauth-scopes";
import { getMetricsCollector } from "@/lib/metrics";
import { MetricNames } from "@/lib/metrics/types";
import { type DualAuthContext, auditFromAuth, authFailureResponse, getDualAuthContext } from "@/lib/middleware/auth-helpers";
import { requireScope } from "@/lib/middleware/require-scope";
import { IntervalTooSmallError } from "@/lib/cron-utils";
import {
  extractScheduleConfig,
  syncPersistedWorkflowSchedule,
} from "@/lib/schedule-service";
import { generateId } from "@/lib/utils/id";
import {
  CONNECTION_IDS_KEPT,
  collectConnectionIds,
  keepUsableConnectionsInImportNodes,
  stripIntegrationsFromImportNodes,
  WORKFLOW_EXPORT_VERSION,
  workflowExportV1Schema,
} from "@/lib/workflow/export-schema";
import { sanitizeWorkflowData } from "@/lib/workflow/editor/sanitize-nodes";
import { recordWorkflowSnapshot } from "@/lib/workflow/history";
import { releaseUnownedSafes } from "@/lib/workflow/release-unowned-safes";
import { formatActionConfigValidationResponse } from "@/lib/workflow/validation/action-config";
import { validateWorkflowNodesForSave } from "@/lib/workflow/validation/save";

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
    const sanitizedImport = sanitizeWorkflowData(
      importNodes,
      exportPayload.edges as Record<string, unknown>[]
    );
    // An export can come from any organization: a step on a Safe this one does
    // not own has no sender until one is picked.
    const { nodes: importedNodes, needingSender: stepsNeedingSender } =
      await releaseUnownedSafes(sanitizedImport.nodes, organizationId);
    const sanitized = { ...sanitizedImport, nodes: importedNodes };

    // Org principal: the imported workflow is org-owned (matches runtime).
    const validation = await validateWorkflowIntegrations(
      sanitized.nodes,
      organizationId
    );
    if (!validation.valid) {
      return NextResponse.json(
        { error: "Invalid integration references in workflow" },
        { status: 403 }
      );
    }

    // Same pre-check the create and PATCH handlers run, so no import can
    // persist an interval the dispatcher cannot honour.
    try {
      extractScheduleConfig(
        sanitized.nodes as Parameters<typeof extractScheduleConfig>[0]
      );
    } catch (error) {
      if (error instanceof IntervalTooSmallError) {
        return NextResponse.json(
          { error: "SCHEDULE_INTERVAL_TOO_SMALL", message: error.message },
          { status: 400 }
        );
      }
      throw error;
    }

    // Run the plan-gate before action-config validation so a plan-gated
    // action (e.g. Run Code, Send Webhook) reports "upgrade required" instead
    // of a generic INVALID_ACTION_CONFIG when its config is also incomplete.
    const featureGuard = await enforceWorkflowFeatures(
      extractActionTypeNodes(sanitized.nodes),
      organizationId
    );
    if (featureGuard.blocked) {
      return featureGuard.response;
    }

    // An import keeps the file's needs-sender marks and leaves its own.
    const actionConfigValidation = await validateWorkflowNodesForSave(
      sanitized.nodes,
      {
        keepLegacy: true,
        organizationId,
        edges: sanitized.edges,
        fromImport: true,
      }
    );
    if (!actionConfigValidation.valid) {
      return NextResponse.json(
        formatActionConfigValidationResponse(actionConfigValidation),
        { status: 422 }
      );
    }

    const workflowId = generateId();
    const [newWorkflow] = await db
      .insert(workflows)
      .values({
        id: workflowId,
        name: exportPayload.workflow.name,
        description: exportPayload.workflow.description,
        nodes: sanitized.nodes,
        edges: sanitized.edges,
        userId,
        organizationId,
        isAnonymous: false,
      })
      .returning();

    // An imported Schedule trigger needs its own row. The import lands
    // disabled, so the row stays inert until the user enables it.
    await syncPersistedWorkflowSchedule(
      newWorkflow.id,
      sanitized.nodes as Parameters<typeof syncPersistedWorkflowSchedule>[1],
      "/api/workflows/import"
    );

    // The import's first version: History can restore it, and a needs-sender
    // mark it leaves is one a later save may bring back.
    await recordWorkflowSnapshot({
      workflowId: newWorkflow.id,
      before: null,
      after: newWorkflow,
      actor: {
        userId,
        organizationId,
        authMethod: authContext.authMethod,
        apiKeyId: authContext.apiKeyId,
      },
      source: "create",
    });

    // Aggregate-only counter to avoid Prometheus label-cardinality blow-up.
    // Per-workflow attribution is available via the structured logs on this
    // route if needed.
    getMetricsCollector().incrementCounter(MetricNames.WORKFLOW_IMPORTS_TOTAL);

    return NextResponse.json({
      ...newWorkflow,
      createdAt: newWorkflow.createdAt.toISOString(),
      updatedAt: newWorkflow.updatedAt.toISOString(),
      integrationBindings: exportPayload.integrationBindings,
      stepsNeedingSender,
      ...(stepsNeedingConnection === undefined
        ? {}
        : { stepsNeedingConnection }),
    });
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
