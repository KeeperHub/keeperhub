import { eq, inArray } from "drizzle-orm";
import { revalidateTag } from "next/cache";
import { db } from "@/lib/db";
import {
  projects,
  tags,
  workflowPublicTags,
  type workflows,
} from "@/lib/db/schema";
import type { ResolvedAuthContext } from "@/lib/middleware/auth-helpers";
import { syncPersistedWorkflowSchedule } from "@/lib/schedule-service";
import { AUDIT_ACTIONS } from "@/lib/security/audit-actions";
import { buildAuditMetadata } from "@/lib/security/audit-log";
import { recordWorkflowSaved } from "@/lib/workflow/apply-definition";
import { hashWorkflowDefinition } from "@/lib/workflow/content-hash";

type WorkflowRow = typeof workflows.$inferSelect;

type FinalizeInput = {
  workflowId: string;
  auth: Pick<
    ResolvedAuthContext,
    "userId" | "organizationId" | "authMethod" | "apiKeyId"
  >;
  request: Request;
  body: Record<string, unknown>;
  // Names the route in logs and schedule sync.
  endpoint: string;
};

async function handlePostUpdateSideEffects(
  input: FinalizeInput,
  persistedNodes: unknown,
  wasEnabled: boolean
): Promise<void> {
  const { workflowId, body, endpoint } = input;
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
      endpoint,
      // Turned back on: missed runs count from now, not from while it was off.
      { restart: body.enabled === true && !wasEnabled }
    );
  }
}

/** The side effects and the record of a committed save: tags, caches, schedule, history and audit. */
export async function finalizeUpdate(
  input: FinalizeInput,
  existingWorkflow: WorkflowRow,
  updatedWorkflow: WorkflowRow
): Promise<void> {
  const { auth, request } = input;
  const { userId, organizationId } = auth;
  await handlePostUpdateSideEffects(
    input,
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
      action: AUDIT_ACTIONS.workflowUpdated,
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
