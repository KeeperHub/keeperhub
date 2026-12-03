import { eq, inArray, sql } from "drizzle-orm";
import { revalidateTag } from "next/cache";
import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import {
  projects,
  tags,
  workflowPublicTags,
  workflowSchedules,
  workflows,
} from "@/lib/db/schema";
import {
  deriveWorkflowType,
  findFirstWriteActionNode,
} from "@/lib/mcp/calldata";
import {
  findBareAtLiterals,
  isInputSchemaPresent,
} from "@/lib/mcp/listing-validators";
import type { ResolvedAuthContext } from "@/lib/middleware/auth-helpers";
import { syncPersistedWorkflowSchedule } from "@/lib/schedule-service";
import { buildAuditMetadata } from "@/lib/security/audit-log";
import { recordWorkflowSaved } from "@/lib/workflow/apply-definition";
import { hashWorkflowDefinition } from "@/lib/workflow/content-hash";
import {
  updateKeyGates,
  updateNodesGates,
  updateProjectTagGates,
  updatePythGates,
  updateSaveGates,
  validateWorkflowDefinition,
} from "@/lib/workflow/definition-gates";
import {
  sanitizeNodesKeepingWeb3Connection,
  sanitizeWorkflowData,
} from "@/lib/workflow/editor/sanitize-nodes";
import {
  isWorkflowKeyConflict,
  workflowKeyConflictResponse,
} from "@/lib/workflow/key";
import {
  checkIfMatch,
  lockWorkflowRow,
  PreconditionFailedError,
  preconditionFailedResponse,
} from "@/lib/workflow/preconditions";
import { workflowEtagFor } from "@/lib/workflow/representation";
import { isReservedSlug } from "@/lib/workflow/reserved-slugs";
import { stepIdsMarkedInHistory } from "@/lib/workflow/sender-mark-history";
import {
  canShareExecutionStatus,
  clearShareExecutionStatus,
} from "@/lib/workflow/share-execution-status";
import {
  enforceStrictDefinition,
  findStrictIssues,
  isStrictRequest,
  nonCanonicalResponse,
} from "@/lib/workflow/strict-mode";
import {
  formatActionConfigValidationResponse,
  hasDraftActionNodes,
  unkeptSenderMarkIds,
  type WorkflowNodeForValidation,
} from "@/lib/workflow/validation/action-config";
import {
  validateEoaExposureLock,
  validateEoaWorkflowLock,
} from "@/lib/workflow/validation/eoa-workflow-lock";

type WorkflowRow = typeof workflows.$inferSelect;

export type UpdateWorkflowInput = {
  workflowId: string;
  // The row read before the call. Ignored when `lockFirst` is set.
  existing: WorkflowRow;
  auth: Pick<
    ResolvedAuthContext,
    "userId" | "organizationId" | "authMethod" | "apiKeyId"
  >;
  request: Request;
  body: Record<string, unknown>;
  strict: boolean;
  ifMatch: string | null;
  // Lock the row first, then re-read it, run the gates and write against it.
  lockFirst: boolean;
  // With `lockFirst`: true when the locked row already equals the request.
  isUnchanged?: (locked: WorkflowRow) => boolean;
};

export type UpdateWorkflowResult =
  | { kind: "response"; response: NextResponse }
  | { kind: "gone" }
  | { kind: "unchanged"; workflow: WorkflowRow }
  | { kind: "updated"; workflow: WorkflowRow };

// Helper to build update data from request body
function buildUpdateData(
  body: Record<string, unknown>
): Record<string, unknown> {
  const updateData: Record<string, unknown> = {
    updatedAt: new Date(),
  };

  const fields = [
    "name",
    "description",
    "nodes",
    "edges",
    "visibility",
    "enabled", // keeperhub custom field //
    "projectId", // keeperhub custom field //
    "tagId", // keeperhub custom field //
    "key",
    "isListed", // v1.7 listing fields //
    "listedSlug", // v1.7 listing fields //
    "inputSchema", // v1.7 listing fields //
    "outputMapping", // v1.7 listing fields //
    "priceUsdcPerCall", // v1.7 listing fields //
    "shareExecutionStatus",
  ];
  for (const field of fields) {
    if (body[field] !== undefined) {
      updateData[field] = body[field];
    }
  }

  // Sanitize nodes/edges: strip React Flow UI state and normalize MCP-generated formats
  if (Array.isArray(updateData.nodes) || Array.isArray(updateData.edges)) {
    const nodes = (updateData.nodes ?? []) as Record<string, unknown>[];
    const edges = (updateData.edges ?? []) as Record<string, unknown>[];
    const sanitized = sanitizeWorkflowData(nodes, edges);
    if (updateData.nodes !== undefined) {
      updateData.nodes = sanitized.nodes;
    }
    if (updateData.edges !== undefined) {
      updateData.edges = sanitized.edges;
    }
  }

  return updateData;
}

// Helper to validate visibility value
function isValidVisibility(visibility: unknown): boolean {
  return (
    visibility === undefined ||
    visibility === "private" ||
    visibility === "unlisted" ||
    visibility === "public"
  );
}

function enforceDefinition(
  input: UpdateWorkflowInput,
  updateData: Record<string, unknown>
): NextResponse | null {
  const sent = { nodes: input.body.nodes, edges: input.body.edges };
  const stored = {
    nodes: updateData.nodes as unknown[] | undefined,
    edges: updateData.edges as unknown[] | undefined,
  };
  if (input.strict && !isStrictRequest(input.request)) {
    const issues = findStrictIssues(sent, stored);
    return issues.length > 0 ? nonCanonicalResponse(issues) : null;
  }
  return enforceStrictDefinition({
    request: input.request,
    sent,
    stored,
    endpoint: "/api/workflows/[workflowId]",
  });
}

async function handlePostUpdateSideEffects(
  workflowId: string,
  body: Record<string, unknown>,
  persistedNodes: unknown,
  wasEnabled: boolean
): Promise<void> {
  // Tags are Hub-discovery only; clear them on any demote off of "public",
  // including demote-to-unlisted (link-only) and demote-to-private.
  if (body.visibility === "private" || body.visibility === "unlisted") {
    await db
      .delete(workflowPublicTags)
      .where(eq(workflowPublicTags.workflowId, workflowId));
  }

  // Marketplace leaderboard caches tags + isListed for 60s. Drop the cache
  // whenever a change might have flipped a row in or out of the listed set,
  // or rewritten the tag column on a still-listed row.
  if (
    body.isListed !== undefined ||
    body.visibility !== undefined ||
    body.priceUsdcPerCall !== undefined
  ) {
    revalidateTag("marketplace", "max");
  }

  // Enabling rebuilds the registration as well, not just a definition save. A
  // workflow that reached its first enable through /create, duplicate or import
  // has no schedule row yet, and an UPDATE that matches no row is a silent
  // no-op, so the toggle alone would leave it unregistered.
  if (body.nodes !== undefined || body.enabled === true) {
    await syncPersistedWorkflowSchedule(
      workflowId,
      persistedNodes as Parameters<typeof syncPersistedWorkflowSchedule>[1],
      "/api/workflows/[workflowId]",
      // Turned back on: missed runs count from now, not from while it was off.
      { restart: body.enabled === true && !wasEnabled }
    );
  }
}

// Runs every save gate against `existingWorkflow` and returns what to write.
async function prepareUpdate(
  input: UpdateWorkflowInput,
  existingWorkflow: WorkflowRow
): Promise<NextResponse | Record<string, unknown>> {
  const { workflowId, auth, body } = input;
  const { organizationId } = auth;
  // A deactivated workflow is fully off and cannot be re-enabled from the
  // app. Clearing deactivatedAt (reactivation) is a DB/ops action, mirroring
  // user and org reactivation, so the editor toggle cannot flip it back on.
  if (existingWorkflow.deactivatedAt && body.enabled === true) {
    return NextResponse.json(
      { error: "Workflow is deactivated and cannot be enabled" },
      { status: 409 }
    );
  }

  const updateData = buildUpdateData(body);

  const nonCanonical = enforceDefinition(input, updateData);
  if (nonCanonical) {
    return nonCanonical;
  }

  if (
    body.enabled === true ||
    (existingWorkflow.enabled &&
      body.enabled !== false &&
      Array.isArray(body.nodes))
  ) {
    const effectiveNodes = updateData.nodes ?? existingWorkflow.nodes;
    const pythFailure = await validateWorkflowDefinition(
      updatePythGates(effectiveNodes)
    );
    if (pythFailure) {
      return pythFailure;
    }
  }

  if (Array.isArray(body.nodes)) {
    const definitionFailure = await validateWorkflowDefinition(
      updateNodesGates({
        rawNodes: body.nodes,
        sanitizedNodes: updateData.nodes,
      })
    );
    if (definitionFailure) {
      return definitionFailure;
    }
  }

  // Validate visibility value if provided
  if (!isValidVisibility(body.visibility)) {
    return NextResponse.json(
      {
        error:
          "Invalid visibility value. Must be 'private', 'unlisted', or 'public'",
      },
      { status: 400 }
    );
  }

  const keyFailure = await validateWorkflowDefinition(updateKeyGates(body.key));
  if (keyFailure) {
    return keyFailure;
  }

  const projectTagFailure = await validateWorkflowDefinition(
    updateProjectTagGates({
      projectId: body.projectId,
      tagId: body.tagId,
      organizationId: existingWorkflow.organizationId || organizationId,
    })
  );
  if (projectTagFailure) {
    return projectTagFailure;
  }

  // Reserved-slug guard (HUB-11): reject listed slugs that collide with reserved
  // path segments under /hub/tags/[tag]. Applies only to non-null new values.
  if (
    body.listedSlug !== undefined &&
    body.listedSlug !== null &&
    typeof body.listedSlug === "string" &&
    isReservedSlug(body.listedSlug)
  ) {
    return NextResponse.json(
      {
        error: `"${body.listedSlug}" is a reserved word and cannot be used.`,
      },
      { status: 400 }
    );
  }

  // Slug immutability: reject changes to listedSlug when workflow is already listed
  if (
    body.listedSlug !== undefined &&
    existingWorkflow.isListed === true &&
    existingWorkflow.listedSlug !== null &&
    body.listedSlug !== existingWorkflow.listedSlug
  ) {
    return NextResponse.json(
      {
        error:
          "This slug cannot be changed after listing. Create a new workflow if you need a different slug.",
      },
      { status: 400 }
    );
  }

  if (Array.isArray(updateData.nodes)) {
    // Integration gate checks authorization, not existence.
    const incomingNodes = updateData.nodes;
    const storedNodes = existingWorkflow.nodes ?? [];
    const definitionFailure = await validateWorkflowDefinition(
      updateSaveGates({
        nodes: incomingNodes,
        organizationId: existingWorkflow.organizationId,
        actionConfigOptions: async () => {
          const savedNodes = sanitizeWorkflowData(storedNodes, []).nodes;
          const unkeptMarks = unkeptSenderMarkIds(incomingNodes, savedNodes);
          return {
            savedNodes,
            senderMarksInHistory:
              unkeptMarks.length > 0
                ? await stepIdsMarkedInHistory(workflowId, unkeptMarks)
                : undefined,
            web3Connections: {
              incomingNodes: sanitizeNodesKeepingWeb3Connection(
                body.nodes as Record<string, unknown>[]
              ),
              storedNodes: sanitizeNodesKeepingWeb3Connection(storedNodes),
              editorSession: auth.authMethod === "session",
            },
          };
        },
      })
    );
    if (definitionFailure) {
      return definitionFailure;
    }
  }

  // While a step sends from the EOA, an API key or OAuth caller may only
  // send the workflow back, remove that pin, or reduce its exposure.
  if (auth.authMethod !== "session") {
    const storedNodes = existingWorkflow.nodes ?? [];
    const storedEdges = existingWorkflow.edges ?? [];
    const graphLock =
      body.nodes !== undefined || body.edges !== undefined
        ? validateEoaWorkflowLock({
            // A non-array (null included) never equals the stored graph.
            incomingNodes: body.nodes === undefined ? storedNodes : body.nodes,
            incomingEdges: body.edges === undefined ? storedEdges : body.edges,
            storedNodes,
            storedEdges,
          })
        : { valid: true, issues: [] };
    const eoaLock = graphLock.valid
      ? validateEoaExposureLock(
          { ...existingWorkflow, nodes: storedNodes },
          body
        )
      : graphLock;
    if (!eoaLock.valid) {
      return NextResponse.json(formatActionConfigValidationResponse(eoaLock), {
        status: 422,
      });
    }
  }

  // Set listedAt server-side on first listing (never from client, never cleared on unlist)
  if (body.isListed === true && existingWorkflow.listedAt === null) {
    updateData.listedAt = new Date();
  }

  // Re-run the publish-time gates from /listing/route.ts when this PATCH
  // either (a) edits a workflow that's already listed or (b) is the act of
  // listing it. This route is a backdoor around the dedicated listing
  // curator route — without these checks an author could publish a clean
  // workflow via /listing then PATCH `nodes` here to introduce a bare-@
  // literal, leaving a broken listing live in the bazaar.
  //
  // Field-touched-only semantics: stay backwards-compatible with workflows
  // listed before the gates existed by only validating the field the PATCH
  // actually changes. Legacy listings with null inputSchema continue to
  // work until the next edit that touches THAT field. The exception is a
  // fresh isListed=true transition through this route, which validates the
  // full final state (effectively a publish event).
  //
  // Unlist-and-clean-up bypass: a PATCH that explicitly sets isListed=false
  // is leaving the listed surface — the bazaar will never see the
  // post-patch state, so there's no value in blocking the user from fixing
  // a corrupted workflow on the way out. Skip the gates in that case.
  //
  // The 422 messages here intentionally diverge from the listing curator's
  // (app/api/mcp/workflows/[slug]/listing/route.ts:mapListingError) — they
  // include "or unlist the workflow before saving these changes" as
  // context-aware UX guidance. The curator-publish path has no such
  // option, so its messages don't mention unlisting.
  const isTransitioningToUnlisted =
    body.isListed === false && existingWorkflow.isListed === true;
  const isTransitioningToListed =
    body.isListed === true && existingWorkflow.isListed !== true;
  // Sharing is an explicit owner opt-in, so it has to be cleared on every
  // path that retires the surface it applies to - not just unlisting.
  // Demoting visibility to private already makes the share links 404
  // (isPubliclyShareableWorkflow requires public/unlisted), which reads to
  // the owner as "sharing is off"; leaving the column true meant a later
  // promotion back to public/unlisted silently re-exposed every historical
  // run, including ones from the private period, with no re-consent.
  const isTransitioningToPrivate =
    body.visibility === "private" && existingWorkflow.visibility !== "private";
  if (isTransitioningToUnlisted || isTransitioningToPrivate) {
    Object.assign(updateData, clearShareExecutionStatus());
  }

  // Enforce the sharing invariant against the visibility this request will
  // leave behind, not the one it started with, so `{visibility: "private",
  // shareExecutionStatus: true}` in a single PATCH is refused rather than
  // half-applied. Rejecting beats silently dropping the field: a caller that
  // is told nothing assumes sharing is on and hands out links that 404,
  // which is the failure this invariant exists to prevent.
  const effectiveVisibility = (body.visibility ??
    existingWorkflow.visibility) as string | null;
  if (
    body.shareExecutionStatus === true &&
    !canShareExecutionStatus(effectiveVisibility)
  ) {
    return NextResponse.json(
      {
        error: "SHARE_REQUIRES_PUBLIC_VISIBILITY",
        message:
          "Execution status can only be shared on a public or unlisted workflow. Change the workflow's visibility before enabling sharing.",
      },
      { status: 422 }
    );
  }
  const willBeListed =
    !isTransitioningToUnlisted &&
    (isTransitioningToListed || existingWorkflow.isListed === true);

  // `finalNodes` is `unknown` (updateData.nodes is unknown after the generic
  // Record cast). Both code paths actually hold an array — the body branch
  // went through `sanitizeWorkflowData`, the existing branch is `nodes`
  // declared `$type<any[]>` in lib/db/schema.ts. The cast is honest and
  // matches how lib/mcp/listing.ts calls the same function.
  const finalNodes =
    updateData.nodes === undefined ? existingWorkflow.nodes : updateData.nodes;

  if (
    body.enabled === true &&
    hasDraftActionNodes(finalNodes as WorkflowNodeForValidation[])
  ) {
    return NextResponse.json(
      {
        error: "UNCONFIGURED_ACTION_NODES",
        message:
          "Workflow cannot be enabled while it contains unconfigured action nodes. Open the workflow editor and configure all action nodes before enabling.",
      },
      { status: 422 }
    );
  }

  // Auto-derive workflowType from content via the shared helper
  // (lib/mcp/calldata.ts::deriveWorkflowType). This intentionally replaces
  // the historical "workflowType is curator-only" model: a body's
  // `workflowType` is still dropped at the persistence layer (not in
  // `buildUpdateData`'s allowlist), so the requested type passed to the
  // helper is the row's current value. The curator listing path
  // (lib/mcp/listing.ts) calls the same helper for symmetry.
  const resolvedWorkflowType = deriveWorkflowType(
    finalNodes as unknown[],
    existingWorkflow.workflowType
  );
  const workflowTypeChanged =
    resolvedWorkflowType !== existingWorkflow.workflowType;
  // Derive freely until the workflow is published, freeze it afterwards.
  // Once a row is listed its workflowType is part of a call contract that
  // external, possibly paying, callers already depend on, so an ordinary
  // editor save must not change it as a side effect — the
  // WORKFLOW_TYPE_FROZEN gate below rejects the edits that would.
  //
  // The freeze deliberately does not cover the PATCH that does the listing
  // (`isTransitioningToListed`): that request is the publish event itself,
  // there is no prior contract to protect, and the curator publish path
  // (lib/mcp/listing.ts::listWorkflow) derives at exactly the same moment.
  //
  // A row that is already listed and whose stored type already disagreed
  // with its nodes before this PATCH still reaches here with
  // workflowTypeChanged true when the PATCH does not touch nodes. It is
  // left as-is rather than silently repaired: repairing would republish a
  // different contract on the back of an unrelated edit, and rejecting
  // would lock the owner out of renaming their own workflow.
  const isWorkflowTypeFrozen =
    !isTransitioningToUnlisted && existingWorkflow.isListed === true;
  const workflowTypePersisted = workflowTypeChanged && !isWorkflowTypeFrozen;
  if (workflowTypePersisted) {
    updateData.workflowType = resolvedWorkflowType;
  }

  if (willBeListed) {
    // A listed workflow must always carry a non-empty slug — external callers
    // invoke it by slug at /api/mcp/workflows/<slug>/call, so a listed-but-
    // slugless row is discoverable in the catalog yet uncallable. The curator
    // publish path enforces this (lib/mcp/listing.ts::listWorkflow); without
    // the same gate on this backdoor PATCH, a caller could list a workflow
    // with a null slug or strip the slug off one that is already listed.
    // Checked for any willBeListed state (not field-touched-only) because the
    // invariant holds regardless of which field the PATCH changed; unlisting
    // already makes willBeListed false, so a PATCH setting isListed=false is
    // exempt. Same error code as the curator route (SLUG_REQUIRED) so both
    // surfaces reject identically.
    const finalSlug =
      updateData.listedSlug === undefined
        ? existingWorkflow.listedSlug
        : updateData.listedSlug;
    if (typeof finalSlug !== "string" || finalSlug.trim().length === 0) {
      return NextResponse.json(
        {
          error: "SLUG_REQUIRED",
          message:
            "Listed workflows must have a slug. Set a non-empty `listedSlug` (lowercase letters, numbers, and hyphens), or unlist the workflow before saving these changes.",
        },
        { status: 422 }
      );
    }
    // When the body sets the slug, persist the trimmed value so the stored
    // slug matches what was validated (no leading/trailing whitespace).
    if (updateData.listedSlug !== undefined) {
      updateData.listedSlug = finalSlug.trim();
    }

    const checkNodes =
      updateData.nodes !== undefined || isTransitioningToListed;
    const checkSchema =
      updateData.inputSchema !== undefined || isTransitioningToListed;
    const finalSchema =
      updateData.inputSchema === undefined
        ? existingWorkflow.inputSchema
        : updateData.inputSchema;

    // Freezing workflowType on a listed row is the mirror of
    // MISSING_WRITE_ACTION below: that gate stops a listed "write" from
    // losing the write node its type promises, this one stops a listed
    // "read" from gaining one. Without it, adding a write node to a listed,
    // priced "read" workflow silently reclassified the row — the call route
    // switched from executing the workflow with the owner's wallet to
    // returning unsigned calldata the caller must sign and send, and the
    // advertised x402 output example, the OpenAPI response shape and
    // readOnlyHint changed with it — leaving a listingVersion bump as the
    // only signal to callers.
    //
    // `checkNodes` is what keeps this to edits that introduce the change.
    // On a frozen (already-listed) row it means `updateData.nodes !== undefined`,
    // since isTransitioningToListed is false there by construction; a
    // divergence that pre-dates the PATCH is handled at the derive above.
    if (isWorkflowTypeFrozen && checkNodes && workflowTypeChanged) {
      return NextResponse.json(
        {
          error: "WORKFLOW_TYPE_FROZEN",
          message: `Listed workflows cannot change workflowType. This edit would change it from '${existingWorkflow.workflowType}' to '${resolvedWorkflowType}', which changes what POST /api/mcp/workflows/<slug>/call returns for callers of the published listing. Revert the change, or unlist the workflow before saving these changes.`,
        },
        { status: 422 }
      );
    }

    // Gate ordering matches the publish path (lib/mcp/listing.ts::listWorkflow):
    // write-action -> bare-@ -> input-schema. Same DB state therefore yields
    // the same error code regardless of which gate-bearing route the caller
    // hits, which keeps client-side error handling consistent. The gate uses
    // `existingWorkflow.workflowType` because the auto-flip above only flips
    // to "write" (never back to "read"), so a workflow that WAS write and
    // now has no write node still trips this guard correctly.
    if (
      checkNodes &&
      existingWorkflow.workflowType === "write" &&
      findFirstWriteActionNode(finalNodes as unknown[]) === undefined
    ) {
      return NextResponse.json(
        {
          error: "MISSING_WRITE_ACTION",
          message:
            "Workflows listed as workflowType='write' must contain at least one write-contract, protocol-write, or batch-write-contract action node. Add the action back, or unlist the workflow before saving these changes.",
        },
        { status: 422 }
      );
    }

    if (checkNodes) {
      const literals = findBareAtLiterals(finalNodes);
      if (literals.length > 0) {
        return NextResponse.json(
          {
            error: "INVALID_TEMPLATE_LITERALS",
            message:
              "Listed workflow contains a bare `@<word>` literal in a node config field outside a `{{...}}` template wrapper. Replace it with a `{{@nodeId:Label.field}}` reference, or unlist the workflow before saving these changes.",
            literals,
          },
          { status: 422 }
        );
      }
    }
    if (checkSchema && !isInputSchemaPresent(finalSchema)) {
      return NextResponse.json(
        {
          error: "INPUT_SCHEMA_REQUIRED",
          message:
            'Listed workflows must declare an `inputSchema`. Set it to a JSON-schema-shaped object (`{"type": "object"}` is fine for workflows that take no inputs), or unlist the workflow before saving these changes.',
        },
        { status: 422 }
      );
    }
  }

  // Bump listingVersion when a listed (or about-to-be-listed) workflow has
  // its schema-defining fields changed via this route — including an
  // auto-flip of workflowType on the PATCH that lists it. Keeps per-workflow
  // MCP consumers in sync without a dedicated version endpoint. The flip is
  // keyed to what was persisted, not to what was derived: on a frozen row
  // the derived type is discarded, so a bump there would advertise a change
  // that did not happen.
  if (
    willBeListed &&
    (body.nodes !== undefined ||
      body.edges !== undefined ||
      body.inputSchema !== undefined ||
      body.outputMapping !== undefined ||
      workflowTypePersisted)
  ) {
    updateData.listingVersion = sql`${workflows.listingVersion} + 1`;
  }

  return updateData;
}

async function finalizeUpdate(
  input: UpdateWorkflowInput,
  existingWorkflow: WorkflowRow,
  updatedWorkflow: WorkflowRow
): Promise<void> {
  const { workflowId, auth, body, request } = input;
  const { userId, organizationId } = auth;
  await handlePostUpdateSideEffects(
    workflowId,
    body,
    updatedWorkflow.nodes,
    existingWorkflow.enabled
  );

  // Resolve project/tag names so a move/tagging shows "Project: A -> B" in
  // the activity feed rather than opaque ids.
  const movementProjectIds = [
    existingWorkflow.projectId,
    updatedWorkflow.projectId,
  ].filter((v): v is string => Boolean(v));
  const movementTagIds = [existingWorkflow.tagId, updatedWorkflow.tagId].filter(
    (v): v is string => Boolean(v)
  );
  const [projectNameRows, tagNameRows] = await Promise.all([
    movementProjectIds.length > 0
      ? db
          .select({ id: projects.id, name: projects.name })
          .from(projects)
          .where(inArray(projects.id, movementProjectIds))
      : Promise.resolve([]),
    movementTagIds.length > 0
      ? db
          .select({ id: tags.id, name: tags.name })
          .from(tags)
          .where(inArray(tags.id, movementTagIds))
      : Promise.resolve([]),
  ]);
  const projectNameById = new Map(projectNameRows.map((r) => [r.id, r.name]));
  const tagNameById = new Map(tagNameRows.map((r) => [r.id, r.name]));
  const nameFor = (
    map: Map<string, string>,
    id: string | null
  ): string | null => (id ? (map.get(id) ?? null) : null);

  await recordWorkflowSaved({
    before: existingWorkflow,
    after: updatedWorkflow,
    actor: {
      userId,
      organizationId,
      authMethod: auth.authMethod,
      apiKeyId: auth.apiKeyId,
    },
    source: "update",
    audit: {
      action: "workflow.updated",
      before: {
        name: existingWorkflow.name,
        enabled: existingWorkflow.enabled,
        visibility: existingWorkflow.visibility,
        isListed: existingWorkflow.isListed,
        project: nameFor(projectNameById, existingWorkflow.projectId),
        tag: nameFor(tagNameById, existingWorkflow.tagId),
        contentHash: hashWorkflowDefinition(
          existingWorkflow.nodes,
          existingWorkflow.edges
        ),
      },
      after: {
        name: updatedWorkflow.name,
        enabled: updatedWorkflow.enabled,
        visibility: updatedWorkflow.visibility,
        isListed: updatedWorkflow.isListed,
        project: nameFor(projectNameById, updatedWorkflow.projectId),
        tag: nameFor(tagNameById, updatedWorkflow.tagId),
        contentHash: hashWorkflowDefinition(
          updatedWorkflow.nodes,
          updatedWorkflow.edges
        ),
      },
      metadata: buildAuditMetadata(request),
    },
  });
}

function writeError(error: unknown): NextResponse | null {
  if (error instanceof PreconditionFailedError) {
    return preconditionFailedResponse(error.currentEtag);
  }
  if (isWorkflowKeyConflict(error)) {
    return workflowKeyConflictResponse();
  }
  const cause = error instanceof Error ? error.cause : undefined;
  if (
    cause &&
    typeof cause === "object" &&
    "code" in cause &&
    cause.code === "23505"
  ) {
    return NextResponse.json(
      { error: "This slug is already in use. Choose a different slug." },
      { status: 400 }
    );
  }
  return null;
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

function writeRow(
  tx: Pick<typeof db, "update">,
  workflowId: string,
  updateData: Record<string, unknown>
): Promise<WorkflowRow[]> {
  return tx
    .update(workflows)
    .set(updateData)
    .where(eq(workflows.id, workflowId))
    .returning();
}

// Turned back on: missed runs count from now, even if the schedule sync fails.
async function restartScheduleClock(tx: Tx, workflowId: string): Promise<void> {
  await tx
    .update(workflowSchedules)
    .set({ updatedAt: new Date() })
    .where(eq(workflowSchedules.workflowId, workflowId));
}

async function updateInPlace(
  input: UpdateWorkflowInput
): Promise<UpdateWorkflowResult> {
  const { workflowId, existing, body, ifMatch } = input;
  const prepared = await prepareUpdate(input, existing);
  if (prepared instanceof NextResponse) {
    return { kind: "response", response: prepared };
  }
  let updated: WorkflowRow | undefined;
  try {
    const turningOn = body.enabled === true && !existing.enabled;
    // The lock makes the If-Match check and the write one atomic step.
    [updated] =
      turningOn || ifMatch !== null
        ? await db.transaction(async (tx) => {
            if (ifMatch !== null) {
              const locked = await lockWorkflowRow(tx, workflowId);
              if (checkIfMatch(ifMatch, locked)) {
                throw new PreconditionFailedError(
                  locked ? workflowEtagFor(locked) : null
                );
              }
            }
            const rows = await writeRow(tx, workflowId, prepared);
            if (turningOn) {
              await restartScheduleClock(tx, workflowId);
            }
            return rows;
          })
        : await writeRow(db, workflowId, prepared);
  } catch (error) {
    const response = writeError(error);
    if (response) {
      return { kind: "response", response };
    }
    throw error;
  }
  if (!updated) {
    return {
      kind: "response",
      response: NextResponse.json(
        { error: "Workflow not found" },
        { status: 404 }
      ),
    };
  }
  await finalizeUpdate(input, existing, updated);
  return { kind: "updated", workflow: updated };
}

type LockedOutcome =
  | UpdateWorkflowResult
  | { kind: "stale"; currentEtag: string | null }
  | { kind: "written"; before: WorkflowRow; after: WorkflowRow };

const MAX_OPTIMISTIC_ATTEMPTS = 10;
const MAX_JITTER_MS = 25;

// Whole-row compare: the gates read many columns, and ops changes such as a
// deactivation do not bump updatedAt.
function sameRow(a: WorkflowRow, b: WorkflowRow): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

// Holds the row lock for lock, compare and write only; every query goes through tx.
async function commitIfCurrent(
  input: UpdateWorkflowInput,
  tx: Tx,
  gated: WorkflowRow,
  updateData: Record<string, unknown>
): Promise<LockedOutcome> {
  const { workflowId, body, ifMatch } = input;
  const locked = await lockWorkflowRow(tx, workflowId);
  // A tombstone means the key is gone.
  if (!locked || locked.deletedAt) {
    return { kind: "gone" };
  }
  const failed = checkIfMatch(ifMatch, locked);
  if (failed) {
    return { kind: "response", response: failed };
  }
  if (!sameRow(locked, gated)) {
    return { kind: "stale", currentEtag: workflowEtagFor(locked) };
  }
  const [after] = await writeRow(tx, workflowId, updateData);
  if (body.enabled === true && !locked.enabled) {
    await restartScheduleClock(tx, workflowId);
  }
  return { kind: "written", before: gated, after };
}

// Same-process writers to one workflow queue here, which cuts stale retries.
// An entry is removed as soon as its chain drains, so the map holds only
// workflows with a write in flight.
const queues = new Map<string, Promise<unknown>>();

/** Workflows with a queued write in flight; for tests. */
export function queuedWorkflowCount(): number {
  return queues.size;
}

async function serialized<T>(id: string, work: () => Promise<T>): Promise<T> {
  const previous = queues.get(id) ?? Promise.resolve();
  const run = previous.then(work, work);
  const tail = run.catch(() => undefined);
  queues.set(id, tail);
  try {
    return await run;
  } finally {
    if (queues.get(id) === tail) {
      queues.delete(id);
    }
  }
}

async function readRow(workflowId: string): Promise<WorkflowRow | null> {
  const [row] = await db
    .select()
    .from(workflows)
    .where(eq(workflows.id, workflowId))
    .limit(1);
  return row ?? null;
}

function busyResponse(): NextResponse {
  return NextResponse.json(
    {
      error: "WRITE_CONTENTION",
      message: "The workflow is being updated concurrently. Retry the request.",
    },
    { status: 503, headers: { "Retry-After": "1" } }
  );
}

// Gates run outside any transaction, against the row as read; the short
// transaction then writes only if that row is still current.
async function attemptLocked(
  input: UpdateWorkflowInput
): Promise<LockedOutcome> {
  const row = await readRow(input.workflowId);
  if (!row || row.deletedAt) {
    return { kind: "gone" };
  }
  const failed = checkIfMatch(input.ifMatch, row);
  if (failed) {
    return { kind: "response", response: failed };
  }
  if (input.isUnchanged?.(row)) {
    return { kind: "unchanged", workflow: row };
  }
  const prepared = await prepareUpdate(input, row);
  if (prepared instanceof NextResponse) {
    return { kind: "response", response: prepared };
  }
  const outcome = await db.transaction((tx) =>
    commitIfCurrent(input, tx, row, prepared)
  );
  return outcome;
}

async function updateLocked(
  input: UpdateWorkflowInput
): Promise<UpdateWorkflowResult> {
  // A caller who pinned an ETag never loops: a changed row is its 412.
  const pinned = input.ifMatch !== null && input.ifMatch.trim() !== "*";
  const attempts = pinned ? 1 : MAX_OPTIMISTIC_ATTEMPTS;
  let currentEtag: string | null = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    let outcome: Awaited<ReturnType<typeof attemptLocked>>;
    try {
      outcome = await serialized(input.workflowId, () => attemptLocked(input));
    } catch (error) {
      const response = writeError(error);
      if (response) {
        return { kind: "response", response };
      }
      throw error;
    }
    if (outcome.kind === "written") {
      await finalizeUpdate(input, outcome.before, outcome.after);
      return { kind: "updated", workflow: outcome.after };
    }
    if (outcome.kind !== "stale") {
      return outcome;
    }
    currentEtag = outcome.currentEtag;
    await new Promise((resolve) =>
      setTimeout(resolve, Math.random() * MAX_JITTER_MS)
    );
  }
  if (pinned) {
    return {
      kind: "response",
      response: preconditionFailedResponse(currentEtag),
    };
  }
  return { kind: "response", response: busyResponse() };
}

/** The one update path behind PATCH by id and PUT by key. */
export function updateWorkflow(
  input: UpdateWorkflowInput
): Promise<UpdateWorkflowResult> {
  return input.lockFirst ? updateLocked(input) : updateInPlace(input);
}
