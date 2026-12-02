import { NextResponse } from "next/server";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import { SCOPE_MCP_WRITE } from "@/lib/mcp/oauth-scopes";
import {
  authFailureResponse,
  getDualAuthContext,
} from "@/lib/middleware/auth-helpers";
import { requireScope } from "@/lib/middleware/require-scope";
import { dryRunWorkflowDefinition } from "@/lib/workflow/apply-definition";
import { hashWorkflowDefinition } from "@/lib/workflow/content-hash";
import { createGates } from "@/lib/workflow/definition-gates";
import {
  sanitizeNodesKeepingWeb3Connection,
  sanitizeWorkflowData,
} from "@/lib/workflow/editor/sanitize-nodes";
import { findStrictIssues } from "@/lib/workflow/strict-mode";

function isObjectArray(value: unknown): value is Record<string, unknown>[] {
  return (
    Array.isArray(value) &&
    value.every(
      (item) => typeof item === "object" && item !== null && !Array.isArray(item)
    )
  );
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

    let body: Record<string, unknown> | null;
    try {
      body = (await request.json()) as Record<string, unknown> | null;
    } catch {
      return badRequest("The request body is not valid JSON.");
    }
    if (!(body && isObjectArray(body.nodes) && isObjectArray(body.edges))) {
      return badRequest("`nodes` and `edges` must be arrays of objects.");
    }

    const sent = { nodes: body.nodes, edges: body.edges };
    const sanitized = sanitizeWorkflowData(sent.nodes, sent.edges);
    const issues = findStrictIssues(sent, sanitized);
    issues.push(
      ...(await dryRunWorkflowDefinition(
        createGates({
          nodes: sanitized.nodes,
          sentNodes: sanitizeNodesKeepingWeb3Connection(sent.nodes),
          organizationId,
          enabled: body.enabled,
          projectId: undefined,
          tagId: undefined,
          editorSession: authContext.authMethod === "session",
        })
      ))
    );

    return NextResponse.json({
      valid: issues.length === 0,
      canonical: sanitized,
      contentHash: hashWorkflowDefinition(sanitized.nodes, sanitized.edges),
      issues,
      warnings: [],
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
