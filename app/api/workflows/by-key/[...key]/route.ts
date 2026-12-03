import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { workflows } from "@/lib/db/schema";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import { deriveWorkflowType } from "@/lib/mcp/calldata";
import { SCOPE_MCP_WRITE } from "@/lib/mcp/oauth-scopes";
import {
  authFailureResponse,
  type ResolvedAuthContext,
  getDualAuthContext,
} from "@/lib/middleware/auth-helpers";
import { requireScope } from "@/lib/middleware/require-scope";
import { buildAuditMetadata } from "@/lib/security/audit-log";
import { viewerReadOnlyResponse } from "@/lib/security/viewer-policy";
import { generateId } from "@/lib/utils/id";
import { getWorkflowAccess } from "@/lib/workflow/access";
import { applyWorkflowDefinition } from "@/lib/workflow/apply-definition";
import { hashWorkflowDefinition } from "@/lib/workflow/content-hash";
import { createGates } from "@/lib/workflow/definition-gates";
import { softDeleteWorkflow } from "@/lib/workflow/delete-workflow";
import {
  sanitizeNodesKeepingWeb3Connection,
  sanitizeWorkflowData,
} from "@/lib/workflow/editor/sanitize-nodes";
import {
  isValidWorkflowKey,
  isWorkflowKeyConflict,
  WORKFLOW_KEY_ERROR_MESSAGE,
} from "@/lib/workflow/key";
import {
  checkIfMatch,
  preconditionFailedResponse,
} from "@/lib/workflow/preconditions";
import {
  attachWorkflowMeta,
  jsonWithEtag,
  type WorkflowMeta,
  workflowEtagFor,
} from "@/lib/workflow/representation";
import { updateWorkflow } from "@/lib/workflow/update-workflow";
import { workflowNotDeleted } from "@/lib/workflow/soft-delete";
import {
  findStrictIssues,
  nonCanonicalResponse,
} from "@/lib/workflow/strict-mode";

type RouteContext = { params: Promise<{ key: string[] }> };
type WorkflowRow = typeof workflows.$inferSelect;
type Principal = {
  auth: ResolvedAuthContext & { userId: string };
  organizationId: string;
};

type Definition = {
  name: string;
  description: string | null;
  enabled: boolean;
  projectId: string | null;
  tagId: string | null;
  nodes: Record<string, unknown>[];
  edges: Record<string, unknown>[];
};

type PutContext = {
  request: Request;
  principal: Principal;
  key: string;
  definition: Definition;
  stored: { nodes: Record<string, unknown>[]; edges: Record<string, unknown>[] };
  ifMatch: string | null;
  ifNoneMatch: string | null;
};

const MAX_PUT_ATTEMPTS = 2;
const RACED = "raced";
const GONE = "gone";

function notFound(): NextResponse {
  return NextResponse.json({ error: "NOT_FOUND" }, { status: 404 });
}

function invalidBody(message: string): NextResponse {
  return NextResponse.json({ error: "INVALID_REQUEST", message }, { status: 400 });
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
  const auth = await getDualAuthContext(request);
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
  if (!auth.userId) {
    return {
      response: NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
    };
  }
  if (!auth.organizationId) {
    return {
      response: NextResponse.json(
        { error: "No active organization" },
        { status: 409 }
      ),
    };
  }
  return {
    principal: {
      auth: { ...auth, userId: auth.userId },
      organizationId: auth.organizationId,
    },
  };
}

async function findLiveByKey(
  organizationId: string,
  key: string
): Promise<WorkflowRow | null> {
  const [row] = await db
    .select()
    .from(workflows)
    .where(
      and(
        eq(workflows.organizationId, organizationId),
        eq(workflows.key, key),
        workflowNotDeleted()
      )
    )
    .limit(1);
  return row ?? null;
}

// Null when the caller cannot see the workflow; canEdit is false for viewers.
async function accessFor(
  workflow: WorkflowRow,
  principal: Principal
): Promise<{ canEdit: boolean } | null> {
  const access = await getWorkflowAccess(workflow, {
    userId: principal.auth.userId,
    organizationId: principal.organizationId,
    authMethod: principal.auth.authMethod,
  });
  return access.hasFullAccess && !access.isDeleted
    ? { canEdit: access.canEdit }
    : null;
}

// A viewer reads the organization and creates nothing; the proxy only covers sessions.
async function canCreate(principal: Principal): Promise<boolean> {
  const access = await getWorkflowAccess(
    {
      userId: principal.auth.userId,
      organizationId: principal.organizationId,
      isAnonymous: false,
    },
    {
      userId: principal.auth.userId,
      organizationId: principal.organizationId,
      authMethod: principal.auth.authMethod,
    }
  );
  return access.canEdit;
}

async function representation(
  workflow: WorkflowRow,
  options: { skipDisabledLookup?: boolean } = {}
): Promise<ReturnType<typeof attachWorkflowMeta<Record<string, unknown>>>> {
  return await attachWorkflowMeta(
    workflow,
    {
      ...workflow,
      createdAt: workflow.createdAt.toISOString(),
      updatedAt: workflow.updatedAt.toISOString(),
    },
    options
  );
}

function optionalString(value: unknown): string | null | undefined {
  if (value === undefined || value === null) {
    return null;
  }
  return typeof value === "string" ? value : undefined;
}

function parseDefinition(
  body: Record<string, unknown>
): { definition: Definition } | { response: NextResponse } {
  const { name, nodes, edges, enabled } = body;
  if (typeof name !== "string" || name.length === 0) {
    return { response: invalidBody("name is required.") };
  }
  if (!(Array.isArray(nodes) && Array.isArray(edges))) {
    return { response: invalidBody("nodes and edges must be arrays.") };
  }
  if (enabled !== undefined && typeof enabled !== "boolean") {
    return { response: invalidBody("enabled must be a boolean.") };
  }
  const description = optionalString(body.description);
  const projectId = optionalString(body.projectId);
  const tagId = optionalString(body.tagId);
  if (projectId === "" || tagId === "") {
    return {
      response: invalidBody("projectId and tagId must be a non-empty id or null."),
    };
  }
  if (
    description === undefined ||
    projectId === undefined ||
    tagId === undefined
  ) {
    return {
      response: invalidBody(
        "description, projectId and tagId must be strings or null."
      ),
    };
  }
  return {
    definition: {
      name,
      description,
      enabled: enabled ?? false,
      projectId,
      tagId,
      nodes: nodes as Record<string, unknown>[],
      edges: edges as Record<string, unknown>[],
    },
  };
}

function isNoOp(ctx: PutContext, existing: WorkflowRow): boolean {
  const { definition, stored } = ctx;
  return (
    existing.name === definition.name &&
    existing.description === definition.description &&
    existing.enabled === definition.enabled &&
    existing.projectId === definition.projectId &&
    existing.tagId === definition.tagId &&
    hashWorkflowDefinition(existing.nodes, existing.edges) ===
      hashWorkflowDefinition(stored.nodes, stored.edges)
  );
}

async function createNew(ctx: PutContext): Promise<NextResponse | typeof RACED> {
  const { request, principal, key, definition, stored } = ctx;
  if (ctx.ifMatch !== null) {
    return preconditionFailedResponse(null);
  }
  if (!(await canCreate(principal))) {
    return viewerReadOnlyResponse();
  }
  const { userId } = principal.auth;
  const { organizationId } = principal;
  let raced = false;
  const result = await applyWorkflowDefinition({
    gates: createGates({
      nodes: stored.nodes,
      sentNodes: sanitizeNodesKeepingWeb3Connection(definition.nodes),
      organizationId,
      enabled: definition.enabled,
      projectId: definition.projectId,
      tagId: definition.tagId,
      key,
      editorSession: principal.auth.authMethod === "session",
    }),
    persist: async () => {
      try {
        const [created] = await db
          .insert(workflows)
          .values({
            id: generateId(),
            name: definition.name,
            description: definition.description,
            nodes: stored.nodes,
            edges: stored.edges,
            userId,
            organizationId,
            isAnonymous: false,
            projectId: definition.projectId,
            tagId: definition.tagId,
            key,
            enabled: definition.enabled,
            workflowType: deriveWorkflowType(stored.nodes, "read"),
          })
          .returning();
        return created;
      } catch (error) {
        raced = isWorkflowKeyConflict(error);
        throw error;
      }
    },
    schedule: {
      nodes: stored.nodes,
      endpoint: "/api/workflows/by-key/[...key]",
    },
    actor: {
      userId,
      organizationId,
      authMethod: principal.auth.authMethod,
      apiKeyId: principal.auth.apiKeyId,
    },
    source: "create",
    before: null,
    audit: (created) => ({
      action: "workflow.created",
      after: { name: created.name, enabled: created.enabled },
      metadata: buildAuditMetadata(request),
    }),
  });
  if (raced) {
    return RACED;
  }
  if (!result.ok) {
    return result.response;
  }
  return jsonWithEtag(
    {
      ...(await representation(result.workflow, { skipDisabledLookup: true })),
      changed: true,
    },
    { status: 201 }
  );
}

// The shared update path locks the row, then re-reads it, runs the gates and writes.
async function replaceExisting(
  ctx: PutContext,
  existing: WorkflowRow
): Promise<NextResponse | typeof GONE> {
  const access = await accessFor(existing, ctx.principal);
  if (!access) {
    return notFound();
  }
  if (!access.canEdit) {
    return viewerReadOnlyResponse();
  }
  if (ctx.ifNoneMatch?.trim() === "*") {
    return preconditionFailedResponse(workflowEtagFor(existing));
  }
  const result = await updateWorkflow({
    workflowId: existing.id,
    existing,
    auth: ctx.principal.auth,
    request: ctx.request,
    body: { ...ctx.definition, key: ctx.key },
    strict: true,
    ifMatch: ctx.ifMatch,
    lockFirst: true,
    isUnchanged: (locked) => isNoOp(ctx, locked),
  });
  switch (result.kind) {
    case "response":
      return result.response;
    case "gone":
      return GONE;
    case "unchanged":
      return jsonWithEtag({
        ...(await representation(result.workflow)),
        changed: false,
      });
    default:
      return jsonWithEtag({
        ...(await representation(result.workflow)),
        changed: true,
      });
  }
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
      return notFound();
    }
    return jsonWithEtag(await representation(workflow));
  } catch (error) {
    logSystemError(ErrorCategory.DATABASE, "Failed to get workflow", error, {
      endpoint: "/api/workflows/by-key/[...key]",
      operation: "get",
    });
    return NextResponse.json(
      { error: "Failed to get workflow" },
      { status: 500 }
    );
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

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return invalidBody("The body is not valid JSON.");
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return invalidBody("The body must be a JSON object.");
    }
    const parsed = parseDefinition(body as Record<string, unknown>);
    if ("response" in parsed) {
      return parsed.response;
    }

    const { definition } = parsed;
    const stored = sanitizeWorkflowData(definition.nodes, definition.edges) as {
      nodes: Record<string, unknown>[];
      edges: Record<string, unknown>[];
    };
    const issues = findStrictIssues(
      { nodes: definition.nodes, edges: definition.edges },
      stored
    );
    if (issues.length > 0) {
      return nonCanonicalResponse(issues);
    }

    const ctx: PutContext = {
      request,
      principal: authResult.principal,
      key: keyResult.key,
      definition,
      stored,
      ifMatch: request.headers.get("If-Match"),
      ifNoneMatch: request.headers.get("If-None-Match"),
    };
    return await put(ctx);
  } catch (error) {
    logSystemError(ErrorCategory.DATABASE, "Failed to put workflow", error, {
      endpoint: "/api/workflows/by-key/[...key]",
      operation: "put",
    });
    return NextResponse.json(
      { error: "Failed to save workflow" },
      { status: 500 }
    );
  }
}

// A create that loses the key race is retried once as an update.
async function put(ctx: PutContext): Promise<NextResponse> {
  for (let attempt = 1; attempt <= MAX_PUT_ATTEMPTS; attempt++) {
    const existing = await findLiveByKey(ctx.principal.organizationId, ctx.key);
    if (existing) {
      const replaced = await replaceExisting(ctx, existing);
      if (replaced !== GONE) {
        return replaced;
      }
      // Deleted between the read and the lock: the key is gone, so create.
    }
    const created = await createNew(ctx);
    if (created !== RACED) {
      return created;
    }
  }
  return NextResponse.json(
    {
      error: "KEY_CONFLICT",
      message: "Another workflow in this organization already uses this key.",
    },
    { status: 409 }
  );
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
      return notFound();
    }
    if (!access.canEdit) {
      return viewerReadOnlyResponse();
    }
    await softDeleteWorkflow({
      workflowId: workflow.id,
      purgeHistory:
        new URL(request.url).searchParams.get("purgeHistory") === "true",
      actor: {
        userId: principal.auth.userId,
        organizationId: principal.organizationId,
        authMethod: principal.auth.authMethod,
        apiKeyId: principal.auth.apiKeyId,
      },
      request,
    });
    return new NextResponse(null, { status: 204 });
  } catch (error) {
    logSystemError(ErrorCategory.DATABASE, "Failed to delete workflow", error, {
      endpoint: "/api/workflows/by-key/[...key]",
      operation: "delete",
    });
    return NextResponse.json(
      { error: "Failed to delete workflow" },
      { status: 500 }
    );
  }
}
