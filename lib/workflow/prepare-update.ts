import { sql } from "drizzle-orm";
import { NextResponse } from "next/server";
import { workflows } from "@/lib/db/schema";
import {
  deriveWorkflowType,
  findFirstWriteActionNode,
} from "@/lib/mcp/calldata";
import {
  checkListingPriceUpdate,
  findBareAtLiterals,
  isInputSchemaPresent,
} from "@/lib/mcp/listing-validators";
import { hasWalletStep, walletStepReason } from "@/lib/mcp/wallet-steps";
import type { ResolvedAuthContext } from "@/lib/middleware/auth-helpers";
import { hashWorkflowDefinition } from "@/lib/workflow/content-hash";
import {
  updateEdgesGates,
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
import { isReservedSlug } from "@/lib/workflow/reserved-slugs";
import { stepIdsMarkedInHistory } from "@/lib/workflow/sender-mark-history";
import {
  canShareExecutionStatus,
  clearShareExecutionStatus,
} from "@/lib/workflow/share-execution-status";
import {
  enforceStrictDefinition,
  guardTooDeep,
  tooDeepResponse,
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

type PrepareInput = {
  workflowId: string;
  auth: Pick<
    ResolvedAuthContext,
    "userId" | "organizationId" | "authMethod" | "apiKeyId"
  >;
  request: Request;
  body: Record<string, unknown>;
  // Names the route in logs.
  endpoint: string;
  // "patch" sends only the fields it changes; "replace" sends the whole definition and was strict-checked by its caller.
  mode: "patch" | "replace";
};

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

// A patch touches the definition when it sends one; a replace always sends one, so it counts only when it differs.
function definitionTouched(
  mode: PrepareInput["mode"],
  body: Record<string, unknown>,
  existing: WorkflowRow,
  updateData: Record<string, unknown>
): boolean {
  if (mode === "patch") {
    return body.nodes !== undefined || body.edges !== undefined;
  }
  return (
    hashWorkflowDefinition(existing.nodes, existing.edges) !==
    hashWorkflowDefinition(updateData.nodes, updateData.edges)
  );
}

// A patch checks the nodes it sends. A replace always sends them, so it checks them only when they differ and otherwise, like a patch of the edges alone, checks just the edges.
function nodesNeedSaveGates(
  mode: PrepareInput["mode"],
  existing: WorkflowRow,
  updateData: Record<string, unknown>
): boolean {
  if (!Array.isArray(updateData.nodes)) {
    return false;
  }
  return (
    mode === "patch" ||
    hashWorkflowDefinition(existing.nodes, []) !==
      hashWorkflowDefinition(updateData.nodes, [])
  );
}

function isValidVisibility(visibility: unknown): boolean {
  return (
    visibility === undefined ||
    visibility === "private" ||
    visibility === "unlisted" ||
    visibility === "public"
  );
}

// An omitted field keeps its value and null clears it; anything else must be a non-empty id.
function invalidIdField(
  body: Record<string, unknown>
): "projectId" | "tagId" | null {
  for (const field of ["projectId", "tagId"] as const) {
    const value = body[field];
    if (value === undefined || value === null) {
      continue;
    }
    if (typeof value !== "string" || value.length === 0) {
      return field;
    }
  }
  return null;
}

/** Runs every save gate against `existingWorkflow`; returns the response that rejects the save, or what to write. */
export async function prepareUpdate(
  input: PrepareInput,
  existingWorkflow: WorkflowRow
): Promise<NextResponse | Record<string, unknown>> {
  const { workflowId, auth, body, request, endpoint } = input;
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

  const built = guardTooDeep(() => buildUpdateData(body));
  if (!built.ok) {
    return tooDeepResponse(request, endpoint, built.error);
  }
  const updateData = built.value;

  // A replace was strict-checked by its caller, which has the sanitized form already.
  if (input.mode === "patch") {
    const nonCanonical = enforceStrictDefinition({
      request,
      sent: { nodes: body.nodes, edges: body.edges },
      stored: {
        nodes: updateData.nodes as unknown[] | undefined,
        edges: updateData.edges as unknown[] | undefined,
      },
      endpoint,
    });
    if (nonCanonical) {
      return nonCanonical;
    }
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

  const badIdField = invalidIdField(body);
  if (badIdField) {
    return NextResponse.json(
      { error: `${badIdField} must be a non-empty id or null` },
      { status: 400 }
    );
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

  const priceFailure = checkListingPriceUpdate(body, existingWorkflow);
  if (priceFailure) {
    return NextResponse.json(
      { error: priceFailure.code, message: priceFailure.message },
      {
        status: priceFailure.code === "INVALID_PRICE" ? 400 : 409,
      }
    );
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

  if (nodesNeedSaveGates(input.mode, existingWorkflow, updateData)) {
    // Integration gate checks authorization, not existence.
    const incomingNodes = updateData.nodes as WorkflowNodeForValidation[];
    const storedNodes = existingWorkflow.nodes ?? [];
    const definitionFailure = await validateWorkflowDefinition(
      updateSaveGates({
        nodes: incomingNodes,
        organizationId: existingWorkflow.organizationId,
        workflow: {
          id: existingWorkflow.id,
          name: existingWorkflow.name,
          storedNodes,
        },
        actionConfigOptions: async () => {
          const savedNodes = sanitizeWorkflowData(storedNodes, []).nodes;
          const unkeptMarks = unkeptSenderMarkIds(incomingNodes, savedNodes);
          return {
            savedNodes,
            organizationId: existingWorkflow.organizationId ?? undefined,
            edges: Array.isArray(updateData.edges)
              ? updateData.edges
              : (existingWorkflow.edges ?? []),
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
  } else if (Array.isArray(updateData.edges)) {
    // Edges alone can wire a saved bundle step into a nested For Each.
    const edgesFailure = await validateWorkflowDefinition(
      updateEdgesGates({
        savedNodes: sanitizeWorkflowData(existingWorkflow.nodes ?? [], [])
          .nodes,
        organizationId: existingWorkflow.organizationId,
        edges: updateData.edges,
      })
    );
    if (edgesFailure) {
      return edgesFailure;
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

    // Callers run a "read" listing with the owner's wallet.
    if (
      checkNodes &&
      resolvedWorkflowType !== "write" &&
      hasWalletStep(finalNodes)
    ) {
      return NextResponse.json(
        {
          error: "WALLET_STEP_IN_READ_LISTING",
          message: `${walletStepReason(finalNodes)} ${
            isTransitioningToListed
              ? "Remove that step before listing the workflow."
              : "Remove that step, or unlist the workflow before saving these changes."
          }`,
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
    (definitionTouched(input.mode, body, existingWorkflow, updateData) ||
      body.inputSchema !== undefined ||
      body.outputMapping !== undefined ||
      workflowTypePersisted)
  ) {
    updateData.listingVersion = sql`${workflows.listingVersion} + 1`;
  }

  return updateData;
}
