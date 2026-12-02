import { and, inArray } from "drizzle-orm";
import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import type { workflows } from "@/lib/db/schema";
import { workflowFailureIncidents } from "@/lib/db/schema";
import { hashWorkflowDefinition } from "@/lib/workflow/content-hash";

type WorkflowRow = typeof workflows.$inferSelect;

type MetaSource = Pick<
  WorkflowRow,
  | "id"
  | "organizationId"
  | "nodes"
  | "edges"
  | "workflowType"
  | "createdAt"
  | "updatedAt"
  | "deactivatedAt"
  | "deletedAt"
>;

export type DisabledReason = "failure_alert" | null;

export type WorkflowMeta = {
  id: string;
  organizationId: string | null;
  etag: string;
  contentHash: string;
  workflowType: string | null;
  createdAt: string;
  updatedAt: string;
  deactivatedAt: string | null;
  deletedAt: string | null;
  disabledReason: DisabledReason;
};

const ETAG_HASH_LENGTH = 16;

/** Strong ETag: the first 16 hex of the content hash and the update time in epoch ms. */
export function workflowEtag(contentHash: string, updatedAt: Date): string {
  return `"${contentHash.slice(0, ETAG_HASH_LENGTH)}-${updatedAt.getTime()}"`;
}

export function workflowEtagFor(
  workflow: Pick<WorkflowRow, "nodes" | "edges" | "updatedAt">
): string {
  return workflowEtag(
    hashWorkflowDefinition(workflow.nodes, workflow.edges),
    workflow.updatedAt
  );
}

/** A JSON response for a body carrying `meta`, with its ETag header. */
export function jsonWithEtag<T extends { meta: WorkflowMeta }>(
  body: T,
  init: { status?: number } = {}
): NextResponse {
  return NextResponse.json(body, {
    ...init,
    headers: { ETag: body.meta.etag },
  });
}

/** The ids, among the disabled workflows given, that an incident turned off and still holds. One query. */
async function loadHeldIds(
  workflowIds: readonly string[]
): Promise<Set<string>> {
  if (workflowIds.length === 0) {
    return new Set();
  }
  // Loaded on demand: the module reads the incidents table when it is first evaluated.
  const { HELD_SQL } = await import(
    "@/lib/notifications/failure-alerts/disable-at-limit"
  );
  const held = await db
    .select({ workflowId: workflowFailureIncidents.workflowId })
    .from(workflowFailureIncidents)
    .where(
      and(
        inArray(workflowFailureIncidents.workflowId, [...workflowIds]),
        HELD_SQL
      )
    );
  return new Set(held.map((row) => row.workflowId));
}

function isoOrNull(value: Date | null): string | null {
  return value ? value.toISOString() : null;
}

function buildWorkflowMeta(
  workflow: MetaSource,
  disabledReason: DisabledReason
): WorkflowMeta {
  const contentHash = hashWorkflowDefinition(workflow.nodes, workflow.edges);
  return {
    id: workflow.id,
    organizationId: workflow.organizationId,
    etag: workflowEtag(contentHash, workflow.updatedAt),
    contentHash,
    workflowType: workflow.workflowType,
    createdAt: workflow.createdAt.toISOString(),
    updatedAt: workflow.updatedAt.toISOString(),
    deactivatedAt: isoOrNull(workflow.deactivatedAt),
    deletedAt: isoOrNull(workflow.deletedAt),
    disabledReason,
  };
}

/**
 * Adds `meta` next to the fields a route already returns. `skipDisabledLookup`
 * is for a row known not to be held by an incident: one just inserted, or one
 * the request just turned on.
 */
export async function attachWorkflowMeta<T extends object>(
  workflow: WorkflowRow,
  body: T,
  options: { skipDisabledLookup?: boolean } = {}
): Promise<T & { meta: WorkflowMeta }> {
  const needsLookup = !(options.skipDisabledLookup || workflow.enabled);
  const held = needsLookup
    ? await loadHeldIds([workflow.id])
    : new Set<string>();
  return {
    ...body,
    meta: buildWorkflowMeta(workflow, reasonFor(workflow.id, held)),
  };
}

function reasonFor(id: string, held: ReadonlySet<string>): DisabledReason {
  return held.has(id) ? "failure_alert" : null;
}

/** `attachWorkflowMeta` for a page of workflows: one lookup covers every disabled row. */
export async function attachWorkflowMetaToList<
  T extends { workflow: WorkflowRow; body: object },
>(items: readonly T[]): Promise<(T["body"] & { meta: WorkflowMeta })[]> {
  const held = await loadHeldIds(
    items
      .filter(({ workflow }) => !workflow.enabled)
      .map(({ workflow }) => workflow.id)
  );
  return items.map(({ workflow, body }) => ({
    ...body,
    meta: buildWorkflowMeta(workflow, reasonFor(workflow.id, held)),
  }));
}
