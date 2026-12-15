import { NextResponse } from "next/server";
import { ApiErrorCodes, apiError } from "@/lib/errors/api-envelope";
import {
  gitHubManagedInfo,
  managedInGitHubResponse,
} from "@/lib/github/managed";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import { SCOPE_MCP_WRITE } from "@/lib/mcp/oauth-scopes";
import {
  authFailureResponse,
  getDualCreatorContext,
} from "@/lib/middleware/auth-helpers";
import { requireScope } from "@/lib/middleware/require-scope";
import { viewerReadOnlyResponse } from "@/lib/security/viewer-policy";
import { rejectOversizedBody } from "@/lib/workflow/body-limit";
import { softDeleteWorkflow } from "@/lib/workflow/delete-workflow";
import {
  isValidWorkflowKey,
  WORKFLOW_KEY_ERROR_MESSAGE,
} from "@/lib/workflow/key-format";
import {
  accessFor,
  findLiveByKey,
  notFound,
  type Principal,
  putWorkflowByKey,
  representation,
} from "@/lib/workflow/put-by-key";
import { jsonWithEtag } from "@/lib/workflow/representation";

const ENDPOINT = "/api/workflows/by-key/[...key]";

type RouteContext = { params: Promise<{ key: string[] }> };

function invalidBody(request: Request, detail: string): NextResponse {
  return apiError({
    status: 400,
    code: ApiErrorCodes.INVALID_INPUT,
    detail,
    requestHeaders: request.headers,
  });
}

function internalError(request: Request, detail: string): NextResponse {
  return apiError({
    status: 500,
    code: ApiErrorCodes.INTERNAL_ERROR,
    detail,
    requestHeaders: request.headers,
  });
}

async function readKey(
  context: RouteContext
): Promise<{ key: string } | { response: NextResponse }> {
  const { key: segments } = await context.params;
  const key = segments.join("/");
  if (isValidWorkflowKey(key)) {
    return { key };
  }
  return {
    response: NextResponse.json(
      { error: "INVALID_KEY", message: WORKFLOW_KEY_ERROR_MESSAGE },
      { status: 400 }
    ),
  };
}

async function authenticate(
  request: Request,
  write: boolean
): Promise<{ principal: Principal } | { response: NextResponse }> {
  const auth = await getDualCreatorContext(request);
  if ("error" in auth) {
    return { response: authFailureResponse(auth, request.headers) };
  }
  if (write) {
    const scopeError = requireScope(auth.scope, SCOPE_MCP_WRITE, {
      credentialType: auth.authMethod,
    });
    if (scopeError) {
      return { response: scopeError };
    }
  }
  return { principal: auth };
}

export async function GET(
  request: Request,
  context: RouteContext
): Promise<NextResponse> {
  try {
    const authResult = await authenticate(request, false);
    if ("response" in authResult) {
      return authResult.response;
    }
    const keyResult = await readKey(context);
    if ("response" in keyResult) {
      return keyResult.response;
    }
    const workflow = await findLiveByKey(
      authResult.principal.organizationId,
      keyResult.key
    );
    if (!(workflow && (await accessFor(workflow, authResult.principal)))) {
      return notFound(request);
    }
    return jsonWithEtag(await representation(workflow));
  } catch (error) {
    logSystemError(ErrorCategory.DATABASE, "Failed to get workflow", error, {
      endpoint: ENDPOINT,
      operation: "get",
    });
    return internalError(request, "Failed to get workflow");
  }
}

export async function PUT(
  request: Request,
  context: RouteContext
): Promise<NextResponse> {
  try {
    const authResult = await authenticate(request, true);
    if ("response" in authResult) {
      return authResult.response;
    }
    const keyResult = await readKey(context);
    if ("response" in keyResult) {
      return keyResult.response;
    }

    const oversized = rejectOversizedBody(request, "Definition");
    if (oversized) {
      return oversized;
    }
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return invalidBody(request, "The body is not valid JSON.");
    }

    const current = await findLiveByKey(
      authResult.principal.organizationId,
      keyResult.key
    );
    // Only a caller who can see the workflow learns where it is managed.
    const visible =
      current && (await accessFor(current, authResult.principal));
    const managed =
      current && visible ? await gitHubManagedInfo(current.id) : null;
    if (managed) {
      return managedInGitHubResponse(managed);
    }

    return await putWorkflowByKey({
      request,
      principal: authResult.principal,
      key: keyResult.key,
      body,
      ifMatch: request.headers.get("If-Match"),
      ifNoneMatch: request.headers.get("If-None-Match"),
      endpoint: ENDPOINT,
    });
  } catch (error) {
    logSystemError(ErrorCategory.DATABASE, "Failed to put workflow", error, {
      endpoint: ENDPOINT,
      operation: "put",
    });
    return internalError(request, "Failed to save workflow");
  }
}

export async function DELETE(
  request: Request,
  context: RouteContext
): Promise<NextResponse> {
  try {
    const authResult = await authenticate(request, true);
    if ("response" in authResult) {
      return authResult.response;
    }
    const keyResult = await readKey(context);
    if ("response" in keyResult) {
      return keyResult.response;
    }
    const { principal } = authResult;
    const workflow = await findLiveByKey(
      principal.organizationId,
      keyResult.key
    );
    const access = workflow ? await accessFor(workflow, principal) : null;
    if (!(workflow && access)) {
      return notFound(request);
    }
    if (!access.canEdit) {
      return viewerReadOnlyResponse();
    }
    const managed = await gitHubManagedInfo(workflow.id);
    if (managed) {
      return managedInGitHubResponse(managed);
    }
    const deleted = await softDeleteWorkflow({
      workflowId: workflow.id,
      purgeHistory:
        new URL(request.url).searchParams.get("purgeHistory") === "true",
      actor: {
        userId: principal.userId,
        organizationId: principal.organizationId,
        authMethod: principal.authMethod,
        apiKeyId: principal.apiKeyId,
      },
      request,
      onlyIfKey: {
        key: keyResult.key,
        organizationId: principal.organizationId,
      },
    });
    return deleted
      ? new NextResponse(null, { status: 204 })
      : notFound(request);
  } catch (error) {
    logSystemError(ErrorCategory.DATABASE, "Failed to delete workflow", error, {
      endpoint: ENDPOINT,
      operation: "delete",
    });
    return internalError(request, "Failed to delete workflow");
  }
}
