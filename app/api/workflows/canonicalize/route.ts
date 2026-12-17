import { NextResponse } from "next/server";
import { ApiErrorCodes, apiError } from "@/lib/errors/api-envelope";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import { SCOPE_MCP_WRITE } from "@/lib/mcp/oauth-scopes";
import {
  authFailureResponse,
  getDualCreatorContext,
} from "@/lib/middleware/auth-helpers";
import { requireScope } from "@/lib/middleware/require-scope";
import { dryRunWorkflowDefinition } from "@/lib/workflow/apply-definition";
import {
  MAX_DEFINITION_BYTES,
  oversizedBodyLength,
} from "@/lib/workflow/body-limit";
import { createDefaultNodes } from "@/lib/workflow/default-definition";
import { createGates } from "@/lib/workflow/definition-gates";
import {
  sanitizeNodesKeepingWeb3Connection,
  sanitizeWorkflowData,
} from "@/lib/workflow/editor/sanitize-nodes";
import { safeContentHash } from "@/lib/workflow/representation";
import {
  type DefinitionIssue,
  findDefaultedDefinitionIssues,
  findStrictIssues,
  guardTooDeep,
  logTooDeep,
  TOO_DEEP_CODE,
  tooDeepIssue,
} from "@/lib/workflow/strict-mode";

const ENDPOINT = "/api/workflows/canonicalize";

function isObjectArray(value: unknown): value is Record<string, unknown>[] {
  return (
    Array.isArray(value) &&
    value.every(
      (item) => typeof item === "object" && item !== null && !Array.isArray(item)
    )
  );
}

function isIdOrNull(value: unknown): boolean {
  return value === undefined || value === null || typeof value === "string";
}

function badRequest(request: Request, detail: string): NextResponse {
  return apiError({
    status: 400,
    code: ApiErrorCodes.INVALID_INPUT,
    detail,
    requestHeaders: request.headers,
  });
}

// A definition too deep to walk has no canonical form to return.
function unreadable(issues: DefinitionIssue[]): NextResponse {
  return NextResponse.json({
    valid: false,
    canonical: { nodes: [], edges: [] },
    contentHash: null,
    issues,
    warnings: [],
  });
}

// Dry run of a save: the strict sanitizer plus the gates a PUT by key runs, nothing written.
export async function POST(request: Request): Promise<NextResponse> {
  try {
    const authContext = await getDualCreatorContext(request);
    if ("error" in authContext) {
      return authFailureResponse(authContext, request.headers);
    }

    const scopeError = requireScope(authContext.scope, SCOPE_MCP_WRITE, {
      credentialType: authContext.authMethod,
    });
    if (scopeError) {
      return scopeError;
    }

    const { organizationId } = authContext;

    const oversized = oversizedBodyLength(request);
    if (oversized !== null) {
      return apiError({
        status: 413,
        code: "payload_too_large",
        detail: `Definition too large: ${oversized} bytes > ${MAX_DEFINITION_BYTES} bytes`,
        requestHeaders: request.headers,
      });
    }

    let body: Record<string, unknown> | null;
    try {
      body = (await request.json()) as Record<string, unknown> | null;
    } catch {
      return badRequest(request, "The request body is not valid JSON.");
    }
    if (!(body && isObjectArray(body.nodes) && isObjectArray(body.edges))) {
      return badRequest(request, "`nodes` and `edges` must be arrays of objects.");
    }

    if (!(isIdOrNull(body.projectId) && isIdOrNull(body.tagId))) {
      return badRequest(request, "`projectId` and `tagId` must be strings or null.");
    }

    // Like create, an empty definition is stored as the default trigger and action.
    const sent = { nodes: body.nodes, edges: body.edges };
    const isEmpty = sent.nodes.length === 0;
    const toSanitize = isEmpty ? createDefaultNodes() : sent;
    const sanitizedResult = guardTooDeep(() => ({
      sanitized: sanitizeWorkflowData(
        toSanitize.nodes as Record<string, unknown>[],
        toSanitize.edges as Record<string, unknown>[]
      ),
      sentNodes: sanitizeNodesKeepingWeb3Connection(
        toSanitize.nodes as Record<string, unknown>[]
      ),
    }));
    if (!sanitizedResult.ok) {
      logTooDeep(ENDPOINT, sanitizedResult.error);
      return unreadable([tooDeepIssue()]);
    }
    const { sanitized, sentNodes } = sanitizedResult.value;
    const issues = isEmpty
      ? findDefaultedDefinitionIssues(sent)
      : findStrictIssues(sent, sanitized);
    if (issues.some((issue) => issue.code === TOO_DEEP_CODE)) {
      return unreadable(issues);
    }
    issues.push(
      ...(await dryRunWorkflowDefinition([
        ...createGates({
          nodes: sanitized.nodes,
          sentNodes,
          edges: sanitized.edges,
          organizationId,
          enabled: body.enabled,
          projectId: body.projectId,
          tagId: body.tagId,
          editorSession: authContext.authMethod === "session",
          name: body.name,
        }),
        // A PUT by key also rejects a template token that does not parse
        { gate: "templateSyntax", nodes: toSanitize.nodes },
      ]))
    );

    return NextResponse.json({
      valid: issues.length === 0,
      canonical: sanitized,
      // The default ids are random, so their hash would differ on every call
      contentHash: isEmpty
        ? null
        : safeContentHash(sanitized.nodes, sanitized.edges),
      issues,
      warnings: isEmpty
        ? [
            {
              path: "nodes",
              code: "DEFAULT_NODES",
              message:
                "an empty definition is saved with a default trigger and action",
            },
          ]
        : [],
    });
  } catch (error) {
    logSystemError(
      ErrorCategory.WORKFLOW_ENGINE,
      "Failed to canonicalize workflow",
      error,
      { endpoint: ENDPOINT, operation: "canonicalize" }
    );
    return apiError({
      status: 500,
      code: ApiErrorCodes.INTERNAL_ERROR,
      detail: "Failed to canonicalize workflow",
      requestHeaders: request.headers,
    });
  }
}
