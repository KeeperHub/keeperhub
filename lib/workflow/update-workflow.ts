import { and, eq, isNull } from "drizzle-orm";
import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { workflowSchedules, workflows } from "@/lib/db/schema";
import { apiError } from "@/lib/errors/api-envelope";
import type { ResolvedAuthContext } from "@/lib/middleware/auth-helpers";
import { finalizeUpdate } from "@/lib/workflow/finalize-update";
import {
  isWorkflowKeyConflict,
  workflowKeyConflictResponse,
} from "@/lib/workflow/key";
import {
  checkIfMatch,
  lockWorkflowRow,
  preconditionFailedResponse,
} from "@/lib/workflow/preconditions";
import { prepareUpdate } from "@/lib/workflow/prepare-update";
import { workflowEtagFor } from "@/lib/workflow/representation";

type WorkflowRow = typeof workflows.$inferSelect;
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

type SaveInput = {
  workflowId: string;
  auth: Pick<
    ResolvedAuthContext,
    "userId" | "organizationId" | "authMethod" | "apiKeyId"
  >;
  request: Request;
  body: Record<string, unknown>;
  // Names the route in logs and schedule sync.
  endpoint: string;
  ifMatch: string | null;
};

export type PatchInput = SaveInput & {
  // The row read before the call; the gates run against it.
  existing: WorkflowRow;
};

export type PatchResult =
  | { kind: "response"; response: NextResponse }
  | { kind: "updated"; workflow: WorkflowRow };

export type ReplaceInput = SaveInput & {
  // The key the caller addressed. A row that no longer has it is not the one to replace.
  key: string;
  // True when a row already equals the request, so nothing is written. `gated` is the definition after the gates normalized it.
  isUnchanged: (
    row: WorkflowRow,
    gated?: { nodes: unknown; edges: unknown }
  ) => boolean;
};

export type ReplaceResult =
  | PatchResult
  | { kind: "gone" }
  | { kind: "unchanged"; workflow: WorkflowRow };

function writeError(error: unknown): NextResponse | null {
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

// `onlyLive` refuses a soft-deleted row, so a write cannot touch a tombstone.
function writeRow(
  tx: Pick<typeof db, "update">,
  workflowId: string,
  updateData: Record<string, unknown>,
  onlyLive: boolean
): Promise<WorkflowRow[]> {
  return tx
    .update(workflows)
    .set(updateData)
    .where(
      onlyLive
        ? and(eq(workflows.id, workflowId), isNull(workflows.deletedAt))
        : eq(workflows.id, workflowId)
    )
    .returning();
}

// Turned back on: missed runs count from now, even if the schedule sync fails.
async function restartScheduleClock(tx: Tx, workflowId: string): Promise<void> {
  await tx
    .update(workflowSchedules)
    .set({ updatedAt: new Date() })
    .where(eq(workflowSchedules.workflowId, workflowId));
}

// Whole-row compare, key order aside: the gates read many columns, and ops
// changes such as a deactivation do not bump updatedAt.
function sameRow(a: WorkflowRow, b: WorkflowRow): boolean {
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every(
      (key) => JSON.stringify(left[key]) === JSON.stringify(right[key])
    )
  );
}

function finalizeInput(input: SaveInput): Parameters<typeof finalizeUpdate>[0] {
  const { workflowId, auth, request, body, endpoint } = input;
  return { workflowId, auth, request, body, endpoint };
}

/**
 * PATCH by id: the gates run against the row the caller read, then the write.
 * Without `If-Match` that is a single UPDATE, as it always was. With it, one
 * short transaction locks the row, checks the ETag and that the row is still
 * the one the gates saw (not deleted, not changed), and writes.
 */
export async function patchWorkflow(input: PatchInput): Promise<PatchResult> {
  const { workflowId, existing, body, ifMatch } = input;
  const prepared = await prepareUpdate({ ...input, mode: "patch" }, existing);
  if (prepared instanceof NextResponse) {
    return { kind: "response", response: prepared };
  }
  let updated: WorkflowRow | undefined;
  try {
    const turningOn = body.enabled === true && !existing.enabled;
    if (ifMatch !== null) {
      const outcome = await db.transaction(
        async (
          tx
        ): Promise<{ rows: WorkflowRow[] } | { failed: NextResponse }> => {
          const locked = await lockWorkflowRow(tx, workflowId);
          if (!locked || locked.deletedAt) {
            return { rows: [] };
          }
          const failed = checkIfMatch(ifMatch, locked);
          if (failed) {
            return { failed };
          }
          if (!sameRow(locked, existing)) {
            return {
              failed: preconditionFailedResponse(workflowEtagFor(locked)),
            };
          }
          const rows = await writeRow(tx, workflowId, prepared, true);
          if (turningOn && rows.length > 0) {
            await restartScheduleClock(tx, workflowId);
          }
          return { rows };
        }
      );
      if ("failed" in outcome) {
        return { kind: "response", response: outcome.failed };
      }
      [updated] = outcome.rows;
    } else if (turningOn) {
      [updated] = await db.transaction(async (tx) => {
        const rows = await writeRow(tx, workflowId, prepared, false);
        await restartScheduleClock(tx, workflowId);
        return rows;
      });
    } else {
      [updated] = await writeRow(db, workflowId, prepared, false);
    }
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
  await finalizeUpdate(finalizeInput(input), existing, updated);
  return { kind: "updated", workflow: updated };
}

type Attempt =
  | ReplaceResult
  | { kind: "stale"; currentEtag: string | null }
  | { kind: "written"; before: WorkflowRow; after: WorkflowRow };

const MAX_OPTIMISTIC_ATTEMPTS = 10;
const MAX_JITTER_MS = 25;

async function readRow(workflowId: string): Promise<WorkflowRow | null> {
  const [row] = await db
    .select()
    .from(workflows)
    .where(eq(workflows.id, workflowId))
    .limit(1);
  return row ?? null;
}

// The row still is the live workflow this key names in the caller's organization.
function isLiveForKey(row: WorkflowRow | null, input: ReplaceInput): boolean {
  return (
    row !== null &&
    row.key === input.key &&
    row.organizationId === input.auth.organizationId &&
    row.deletedAt === null
  );
}

// Lock, compare and write; every query goes through `tx`.
async function commitIfCurrent(
  input: ReplaceInput,
  tx: Tx,
  gated: WorkflowRow,
  updateData: Record<string, unknown>
): Promise<Attempt> {
  const { workflowId, body, ifMatch } = input;
  const locked = await lockWorkflowRow(tx, workflowId);
  if (!(locked && isLiveForKey(locked, input))) {
    return { kind: "gone" };
  }
  const failed = checkIfMatch(ifMatch, locked);
  if (failed) {
    return { kind: "response", response: failed };
  }
  if (!sameRow(locked, gated)) {
    return { kind: "stale", currentEtag: workflowEtagFor(locked) };
  }
  const [after] = await writeRow(tx, workflowId, updateData, true);
  if (!after) {
    return { kind: "gone" };
  }
  if (body.enabled === true && !locked.enabled) {
    await restartScheduleClock(tx, workflowId);
  }
  return { kind: "written", before: gated, after };
}

async function attempt(input: ReplaceInput): Promise<Attempt> {
  const row = await readRow(input.workflowId);
  if (!(row && isLiveForKey(row, input))) {
    return { kind: "gone" };
  }
  const failed = checkIfMatch(input.ifMatch, row);
  if (failed) {
    return { kind: "response", response: failed };
  }
  if (input.isUnchanged(row)) {
    return { kind: "unchanged", workflow: row };
  }
  const prepared = await prepareUpdate({ ...input, mode: "replace" }, row);
  if (prepared instanceof NextResponse) {
    return { kind: "response", response: prepared };
  }
  return await db.transaction((tx) =>
    commitIfCurrent(input, tx, row, prepared)
  );
}

function contentionResponse(request: Request): NextResponse {
  return apiError({
    status: 503,
    code: "WRITE_CONTENTION",
    detail: "The workflow is being updated concurrently. Retry the request.",
    headers: { "Retry-After": "1" },
    requestHeaders: request.headers,
  });
}

/**
 * PUT by key on an existing workflow: replace its whole definition.
 *
 * Concurrency protocol. The gates do I/O (integrations, plan, project and tag
 * lookups), so they never run inside a transaction: a held row lock plus a
 * pool connection per request would let a burst of PUTs on different keys
 * exhaust the pool while each waits for a connection the others hold. Each
 * attempt is therefore:
 *   1. Read the row by id. If it no longer has the key the caller addressed
 *      in the caller's organization, or is deleted, the answer is `gone`: the
 *      caller re-resolves the key (a create, or a 412 under its
 *      preconditions) and never overwrites a workflow that was renamed.
 *   2. Check `If-Match`, and return `unchanged` when the row already equals
 *      the request.
 *   3. Run the gates against that row.
 *   4. In one short transaction, lock the row, repeat the key, organization
 *      and deleted checks and the `If-Match` check, compare the whole row to
 *      the one the gates saw, and write only if it is identical.
 * A row that changed in between is `stale`. A caller holding an ETag gets its
 * 412 with the current ETag, because it asked for exactly that version.
 * Anyone else repeats from step 1 with jitter, up to MAX_OPTIMISTIC_ATTEMPTS,
 * then gets 503 `WRITE_CONTENTION`; the row lock alone orders the writers.
 */
export async function replaceWorkflow(
  input: ReplaceInput
): Promise<ReplaceResult> {
  const pinned = input.ifMatch !== null && input.ifMatch.trim() !== "*";
  const attempts = pinned ? 1 : MAX_OPTIMISTIC_ATTEMPTS;
  let currentEtag: string | null = null;
  for (let n = 1; n <= attempts; n++) {
    let outcome: Attempt;
    try {
      outcome = await attempt(input);
    } catch (error) {
      const response = writeError(error);
      if (response) {
        return { kind: "response", response };
      }
      throw error;
    }
    if (outcome.kind === "written") {
      await finalizeUpdate(finalizeInput(input), outcome.before, outcome.after);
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
  return {
    kind: "response",
    response: pinned
      ? preconditionFailedResponse(currentEtag)
      : contentionResponse(input.request),
  };
}
