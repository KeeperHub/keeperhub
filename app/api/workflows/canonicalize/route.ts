import { NextResponse } from "next/server";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import { SCOPE_MCP_WRITE } from "@/lib/mcp/oauth-scopes";
import {
  authFailureResponse,
  getDualAuthContext,
} from "@/lib/middleware/auth-helpers";
import { requireScope } from "@/lib/middleware/require-scope";
import { dryRunWorkflowDefinition } from "@/lib/workflow/apply-definition";
import { rejectOversizedBody } from "@/lib/workflow/body-limit";
import { createDefaultNodes } from "@/lib/workflow/default-definition";
import { safeContentHash } from "@/lib/workflow/representation";
import { createGates } from "@/lib/workflow/definition-gates";
import {
  sanitizeNodesKeepingWeb3Connection,
  sanitizeWorkflowData,
} from "@/lib/workflow/editor/sanitize-nodes";
import { findStrictIssues, TOO_DEEP_CODE } from "@/lib/workflow/strict-mode";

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

function badRequest(message: string): NextResponse {
  return NextResponse.json(
    { error: "INVALID_REQUEST", message },
    { status: 400 }
  );
}

// Dry run of a save: strict sanitizer plus every create gate, nothing written.
export async function POST(request: Request): Promise<NextResponse> {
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
    if (!organizationId) {
      return NextResponse.json(
        { error: "No active organization" },
        { status: 409 }
      );
    }

    const tooLarge = rejectOversizedBody(request, "Definition");
    if (tooLarge) {
      return tooLarge;
    }

    let body: Record<string, unknown> | null;
    try {
      body = (await request.json()) as Record<string, unknown> | null;
    } catch {
      return badRequest("The request body is not valid JSON.");
    }
    if (!(body && isObjectArray(body.nodes) && isObjectArray(body.edges))) {
      return badRequest("`nodes` and `edges` must be arrays of objects.");
    }

    if (!(isIdOrNull(body.projectId) && isIdOrNull(body.tagId))) {
      return badRequest("`projectId` and `tagId` must be strings or null.");
    }

    // Like create, an empty definition is stored as the default trigger and action.
    const sent = { nodes: body.nodes, edges: body.edges };
    const isEmpty = sent.nodes.length === 0;
    const toSanitize = isEmpty ? createDefaultNodes() : sent;
    const sanitized = sanitizeWorkflowData(
      toSanitize.nodes as Record<string, unknown>[],
      toSanitize.edges as Record<string, unknown>[]
    );
    const issues = isEmpty ? [] : findStrictIssues(sent, sanitized);
    if (issues.some((issue) => issue.code === TOO_DEEP_CODE)) {
      return NextResponse.json({
        valid: false,
        canonical: { nodes: [], edges: [] },
        contentHash: null,
        issues,
        warnings: [],
      });
    }
    issues.push(
      ...(await dryRunWorkflowDefinition(
        createGates({
          nodes: sanitized.nodes,
          sentNodes: sanitizeNodesKeepingWeb3Connection(
            toSanitize.nodes as Record<string, unknown>[]
          ),
          organizationId,
          enabled: body.enabled,
          projectId: body.projectId,
          tagId: body.tagId,
          editorSession: authContext.authMethod === "session",
        })
      ))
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
      { endpoint: "/api/workflows/canonicalize", operation: "canonicalize" }
    );
    return NextResponse.json(
      {
        error:
          error instanceof Error
            ? error.message
            : "Failed to canonicalize workflow",
      },
      { status: 500 }
    );
  }
}
