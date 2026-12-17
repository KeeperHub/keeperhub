import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import type { db } from "@/lib/db";
import { workflows } from "@/lib/db/schema";
import { workflowEtagFor } from "@/lib/workflow/representation";

type WorkflowRow = typeof workflows.$inferSelect;
type Executor = Pick<typeof db, "select">;

/** The stored row, locked until the transaction ends. */
export async function lockWorkflowRow(
  tx: Executor,
  workflowId: string
): Promise<WorkflowRow | null> {
  const [row] = await tx
    .select()
    .from(workflows)
    .where(eq(workflows.id, workflowId))
    .for("update");
  return row ?? null;
}

const WEAK_PREFIX = "W/";

// A CDN may weaken an ETag when it compresses the body; the validator is the same.
function withoutWeakPrefix(value: string): string {
  return value.startsWith(WEAK_PREFIX)
    ? value.slice(WEAK_PREFIX.length)
    : value;
}

/** `*` matches any existing workflow; otherwise one listed ETag, weak or strong, must equal the current one. */
export function ifMatchSatisfied(header: string, currentEtag: string): boolean {
  const current = withoutWeakPrefix(currentEtag);
  return header
    .split(",")
    .map((value) => value.trim())
    .some((value) => value === "*" || withoutWeakPrefix(value) === current);
}

export function preconditionFailedResponse(
  currentEtag: string | null
): NextResponse {
  return NextResponse.json(
    {
      error: "PRECONDITION_FAILED",
      message: "The workflow does not match the precondition in the request.",
      currentEtag,
    },
    { status: 412 }
  );
}

/** Null when the request has no If-Match, or the row satisfies it. */
export function checkIfMatch(
  header: string | null,
  row: WorkflowRow | null
): NextResponse | null {
  if (header === null) {
    return null;
  }
  const currentEtag = row ? workflowEtagFor(row) : null;
  if (currentEtag !== null && ifMatchSatisfied(header, currentEtag)) {
    return null;
  }
  return preconditionFailedResponse(currentEtag);
}
