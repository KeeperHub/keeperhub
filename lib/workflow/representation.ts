import { and, inArray } from "drizzle-orm";
import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import type { workflows } from "@/lib/db/schema";
import { workflowFailureIncidents } from "@/lib/db/schema";
import { ErrorCategory, logSystemWarn } from "@/lib/logging";
import { heldSql } from "@/lib/notifications/failure-alerts/held-sql";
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
  etag: string | null;
  contentHash: string | null;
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

/** The ETag of a stored row, or null when the definition nests too deeply to hash. */
export function workflowEtagFor(
  workflow: Pick<WorkflowRow, "nodes" | "edges" | "updatedAt">
): string | null {
  const contentHash = safeContentHash(workflow.nodes, workflow.edges);
  return contentHash ? workflowEtag(contentHash, workflow.updatedAt) : null;
}

/** The row as a response body: its dates as ISO strings, every other column as stored. */
export function serializeWorkflowRow<
  T extends { createdAt: Date; updatedAt: Date },
>(
  row: T
): Omit<T, "createdAt" | "updatedAt"> & {
  createdAt: string;
  updatedAt: string;
} {
  return {
    ...row,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** A JSON response for a body carrying `meta`, with its ETag header. */
export function jsonWithEtag<T extends { meta: WorkflowMeta }>(
  body: T,
  init: { status?: number } = {}
): NextResponse {
  return NextResponse.json(body, {
    ...init,
    ...(body.meta.etag ? { headers: { ETag: body.meta.etag } } : {}),
  });
}

/**
 * The ids, among the disabled workflows given, that an incident turned off and still holds. One query.
 * A failed lookup reads as none held: `meta` must not fail a save that already went through.
 */
async function loadHeldIds(
  workflowIds: readonly string[]
): Promise<Set<string>> {
  if (workflowIds.length === 0) {
    return new Set();
  }
  try {
    const held = await db
      .select({ workflowId: workflowFailureIncidents.workflowId })
      .from(workflowFailureIncidents)
      .where(
        and(
          inArray(workflowFailureIncidents.workflowId, [...workflowIds]),
          heldSql()
        )
      );
    return new Set(held.map((row) => row.workflowId));
  } catch (error) {
    logSystemWarn(
      ErrorCategory.DATABASE,
      "[Meta] Could not look up held workflows, reporting none",
      error,
      { operation: "load-held-ids" }
    );
    return new Set();
  }
}

function isoOrNull(value: Date | null): string | null {
  return value ? value.toISOString() : null;
}

/** The content hash, or null when the definition nests too deeply to serialize. */
export function safeContentHash(nodes: unknown, edges: unknown): string | null {
  try {
    return hashWorkflowDefinition(nodes, edges);
  } catch (error) {
    if (error instanceof RangeError) {
      return null;
    }
    throw error;
  }
}

// `redact` is for readers outside the org: the hash would let them test guesses against hidden config.
function buildWorkflowMeta(
  workflow: MetaSource,
  disabledReason: DisabledReason,
  redact: boolean
): WorkflowMeta {
  const contentHash = redact
    ? null
    : safeContentHash(workflow.nodes, workflow.edges);
  return {
    id: workflow.id,
    organizationId: workflow.organizationId,
    etag: contentHash ? workflowEtag(contentHash, workflow.updatedAt) : null,
    contentHash,
    workflowType: workflow.workflowType,
    createdAt: workflow.createdAt.toISOString(),
    updatedAt: workflow.updatedAt.toISOString(),
    deactivatedAt: isoOrNull(workflow.deactivatedAt),
    deletedAt: isoOrNull(workflow.deletedAt),
    disabledReason: redact ? null : disabledReason,
  };
}

/**
 * Adds `meta` next to the fields a route already returns. `skipDisabledLookup`
 * is for a row known not to be held by an incident: one just inserted, or one
 * the request just turned on. `redactPrivate` drops the hash, etag and
 * disabled reason, and skips the lookup, for a reader without full access.
 */
export async function attachWorkflowMeta<T extends object>(
  workflow: WorkflowRow,
  body: T,
  options: { skipDisabledLookup?: boolean; redactPrivate?: boolean } = {}
): Promise<T & { meta: WorkflowMeta }> {
  const needsLookup = !(
    options.skipDisabledLookup ||
    options.redactPrivate ||
    workflow.enabled
  );
  const held = needsLookup
    ? await loadHeldIds([workflow.id])
    : new Set<string>();
  return {
    ...body,
    meta: buildWorkflowMeta(
      workflow,
      reasonFor(workflow.id, held),
      options.redactPrivate === true
    ),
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
    meta: buildWorkflowMeta(workflow, reasonFor(workflow.id, held), false),
  }));
}
