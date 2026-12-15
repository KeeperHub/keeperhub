import { and, eq } from "drizzle-orm";
import type { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { workflows } from "@/lib/db/schema";
import { ApiErrorCodes, apiError } from "@/lib/errors/api-envelope";
import { deriveWorkflowType } from "@/lib/mcp/calldata";
import type { AuthMethod } from "@/lib/middleware/auth-helpers";
import { buildAuditMetadata } from "@/lib/security/audit-log";
import { viewerReadOnlyResponse } from "@/lib/security/viewer-policy";
import { generateId } from "@/lib/utils/id";
import { getWorkflowAccess } from "@/lib/workflow/access";
import { applyWorkflowDefinition } from "@/lib/workflow/apply-definition";
import { hashWorkflowDefinition } from "@/lib/workflow/content-hash";
import { createGates } from "@/lib/workflow/definition-gates";
import {
  sanitizeNodesKeepingWeb3Connection,
  sanitizeWorkflowData,
} from "@/lib/workflow/editor/sanitize-nodes";
import {
  isWorkflowKeyConflict,
  workflowKeyConflictResponse,
} from "@/lib/workflow/key";
import { preconditionFailedResponse } from "@/lib/workflow/preconditions";
import {
  attachWorkflowMeta,
  jsonWithEtag,
  serializeWorkflowRow,
  workflowEtagFor,
} from "@/lib/workflow/representation";
import { workflowNotDeleted } from "@/lib/workflow/soft-delete";
import {
  findStrictIssues,
  guardTooDeep,
  logTooDeep,
  nonCanonicalResponse,
  TOO_DEEP_CODE,
  tooDeepIssue,
} from "@/lib/workflow/strict-mode";
import { replaceWorkflow } from "@/lib/workflow/update-workflow";

type WorkflowRow = typeof workflows.$inferSelect;
export type Principal = {
  organizationId: string;
  userId: string;
  authMethod: AuthMethod;
  apiKeyId: string | null;
};
type Nodes = Record<string, unknown>[];

type Definition = {
  name: string;
  description: string | null;
  enabled: boolean;
  projectId: string | null;
  tagId: string | null;
  nodes: Nodes;
  edges: Nodes;
};

type PutContext = {
  request: Request;
  principal: Principal;
  key: string;
  definition: Definition;
  // The sanitized definition, and the nodes as sent with only the sender pick kept.
  stored: { nodes: Nodes; edges: Nodes };
  sentNodes: Nodes;
  ifMatch: string | null;
  ifNoneMatch: string | null;
  // Names the route in logs and schedule sync.
  endpoint: string;
};

const MAX_PUT_ATTEMPTS = 2;
const RACED = "raced";
const GONE = "gone";

export function notFound(request: Request): NextResponse {
  return apiError({
    status: 404,
    code: ApiErrorCodes.NOT_FOUND,
    detail: "Workflow not found",
    requestHeaders: request.headers,
  });
}

function invalidBody(request: Request, detail: string): NextResponse {
  return apiError({
    status: 400,
    code: ApiErrorCodes.INVALID_INPUT,
    detail,
    requestHeaders: request.headers,
  });
}

export async function findLiveByKey(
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
export async function accessFor(
  workflow: WorkflowRow,
  principal: Principal
): Promise<{ canEdit: boolean } | null> {
  const access = await getWorkflowAccess(workflow, {
    userId: principal.userId,
    organizationId: principal.organizationId,
    authMethod: principal.authMethod,
  });
  return access.hasFullAccess && !access.isDeleted
    ? { canEdit: access.canEdit }
    : null;
}

// A viewer reads the organization and creates nothing; the proxy only covers sessions.
async function canCreate(principal: Principal): Promise<boolean> {
  const access = await getWorkflowAccess(
    {
      userId: principal.userId,
      organizationId: principal.organizationId,
      isAnonymous: false,
    },
    {
      userId: principal.userId,
      organizationId: principal.organizationId,
      authMethod: principal.authMethod,
    }
  );
  return access.canEdit;
}

export async function representation(
  workflow: WorkflowRow,
  options: { skipDisabledLookup?: boolean } = {}
): Promise<ReturnType<typeof attachWorkflowMeta<Record<string, unknown>>>> {
  return await attachWorkflowMeta(
    workflow,
    serializeWorkflowRow(workflow),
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
  body: Record<string, unknown>,
  request: Request
): { definition: Definition } | { response: NextResponse } {
  const { name, nodes, edges, enabled } = body;
  if (typeof name !== "string" || name.length === 0) {
    return { response: invalidBody(request, "name is required.") };
  }
  if (!(Array.isArray(nodes) && Array.isArray(edges))) {
    return {
      response: invalidBody(request, "nodes and edges must be arrays."),
    };
  }
  if (enabled !== undefined && typeof enabled !== "boolean") {
    return { response: invalidBody(request, "enabled must be a boolean.") };
  }
  const description = optionalString(body.description);
  const projectId = optionalString(body.projectId);
  const tagId = optionalString(body.tagId);
  if (projectId === "" || tagId === "") {
    return {
      response: invalidBody(
        request,
        "projectId and tagId must be a non-empty id or null."
      ),
    };
  }
  if (
    description === undefined ||
    projectId === undefined ||
    tagId === undefined
  ) {
    return {
      response: invalidBody(
        request,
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
      nodes: nodes as Nodes,
      edges: edges as Nodes,
    },
  };
}

// Node positions are not part of the equality rule, so a PUT that only moves nodes is a no-op.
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

async function createNew(
  ctx: PutContext
): Promise<NextResponse | typeof RACED> {
  const { request, principal, key, definition, stored } = ctx;
  if (ctx.ifMatch !== null) {
    return preconditionFailedResponse(null);
  }
  if (!(await canCreate(principal))) {
    return viewerReadOnlyResponse();
  }
  const { userId, organizationId } = principal;
  let raced = false;
  const result = await applyWorkflowDefinition({
    gates: [
      ...createGates({
        nodes: stored.nodes,
        sentNodes: ctx.sentNodes,
        edges: stored.edges,
        organizationId,
        enabled: definition.enabled,
        projectId: definition.projectId,
        tagId: definition.tagId,
        key,
        editorSession: principal.authMethod === "session",
      }),
      // A replace by key rejects a template token that does not parse; so does a create.
      { gate: "templateSyntax", nodes: definition.nodes },
    ],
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
    schedule: { nodes: stored.nodes, endpoint: ctx.endpoint },
    actor: {
      userId,
      organizationId,
      authMethod: principal.authMethod,
      apiKeyId: principal.apiKeyId,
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

async function replaceExisting(
  ctx: PutContext,
  existing: WorkflowRow
): Promise<NextResponse | typeof GONE> {
  const access = await accessFor(existing, ctx.principal);
  if (!access) {
    return notFound(ctx.request);
  }
  if (!access.canEdit) {
    return viewerReadOnlyResponse();
  }
  if (ctx.ifNoneMatch?.trim() === "*") {
    return preconditionFailedResponse(workflowEtagFor(existing));
  }
  const result = await replaceWorkflow({
    workflowId: existing.id,
    key: ctx.key,
    auth: ctx.principal,
    request: ctx.request,
    body: { ...ctx.definition, key: ctx.key },
    endpoint: ctx.endpoint,
    ifMatch: ctx.ifMatch,
    isUnchanged: (row) => isNoOp(ctx, row),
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
// A create that loses the key race, or finds the key renamed away, is resolved again.
async function put(ctx: PutContext): Promise<NextResponse> {
  for (let attempt = 1; attempt <= MAX_PUT_ATTEMPTS; attempt++) {
    const existing = await findLiveByKey(ctx.principal.organizationId, ctx.key);
    if (existing) {
      const replaced = await replaceExisting(ctx, existing);
      if (replaced !== GONE) {
        return replaced;
      }
    }
    const created = await createNew(ctx);
    if (created !== RACED) {
      return created;
    }
  }
  return workflowKeyConflictResponse();
}

export type PutByKeyInput = {
  request: Request;
  principal: Principal;
  key: string;
  body: unknown;
  ifMatch: string | null;
  ifNoneMatch: string | null;
  endpoint: string;
};

/** Creates or fully replaces the workflow with this key: strict, gated, a no-op when equal. */
export async function putWorkflowByKey(
  input: PutByKeyInput
): Promise<NextResponse> {
  const { request, body } = input;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return invalidBody(request, "The body must be a JSON object.");
  }
  const parsed = parseDefinition(body as Record<string, unknown>, request);
  if ("response" in parsed) {
    return parsed.response;
  }

  const { definition } = parsed;
  const sanitizedResult = guardTooDeep(() => ({
    stored: sanitizeWorkflowData(definition.nodes, definition.edges) as {
      nodes: Nodes;
      edges: Nodes;
    },
    sentNodes: sanitizeNodesKeepingWeb3Connection(definition.nodes) as Nodes,
  }));
  if (!sanitizedResult.ok) {
    logTooDeep(input.endpoint, sanitizedResult.error);
    return nonCanonicalResponse([tooDeepIssue()]);
  }
  const { stored, sentNodes } = sanitizedResult.value;
  const issues = findStrictIssues(
    { nodes: definition.nodes, edges: definition.edges },
    stored
  );
  if (issues.length > 0) {
    if (issues.some((issue) => issue.code === TOO_DEEP_CODE)) {
      logTooDeep(input.endpoint, undefined);
    }
    return nonCanonicalResponse(issues);
  }

  return await put({
    request,
    principal: input.principal,
    key: input.key,
    definition,
    stored,
    sentNodes,
    ifMatch: input.ifMatch,
    ifNoneMatch: input.ifNoneMatch,
    endpoint: input.endpoint,
  });
}
