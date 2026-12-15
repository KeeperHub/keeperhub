import { NextResponse } from "next/server";
import { ApiErrorCodes, apiError } from "@/lib/errors/api-envelope";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import { SCOPE_MCP_WRITE } from "@/lib/mcp/oauth-scopes";
import {
  authFailureResponse,
  getDualCreatorContext,
} from "@/lib/middleware/auth-helpers";
import { requireScope } from "@/lib/middleware/require-scope";
import {
  MAX_DEFINITION_BYTES,
  oversizedBodyLength,
} from "@/lib/workflow/body-limit";
import { canonicalizeDefinition } from "@/lib/workflow/canonicalize";

const ENDPOINT = "/api/workflows/canonicalize";

function badRequest(request: Request, detail: string): NextResponse {
  return apiError({
    status: 400,
    code: ApiErrorCodes.INVALID_INPUT,
    detail,
    requestHeaders: request.headers,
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

    const result = await canonicalizeDefinition({
      organizationId: authContext.organizationId,
      body,
      editorSession: authContext.authMethod === "session",
      endpoint: ENDPOINT,
    });
    if ("badRequest" in result) {
      return badRequest(request, result.badRequest);
    }
    return NextResponse.json(result);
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
