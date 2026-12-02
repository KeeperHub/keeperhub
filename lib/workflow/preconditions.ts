import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import type { db } from "@/lib/db";
import { workflows } from "@/lib/db/schema";
import { workflowEtagFor } from "@/lib/workflow/representation";

type WorkflowRow = typeof workflows.$inferSelect;
type Executor = Pick<typeof db, "select">;

// Thrown inside a transaction to roll it back when If-Match no longer holds.
export class PreconditionFailedError extends Error {
  readonly currentEtag: string | null;

  constructor(currentEtag: string | null) {
    super("If-Match precondition failed");
    this.currentEtag = currentEtag;
  }
}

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

/** `*` matches any existing workflow; otherwise one listed ETag must equal the current one. */
export function ifMatchSatisfied(header: string, currentEtag: string): boolean {
  return header
    .split(",")
    .map((value) => value.trim())
    .some((value) => value === "*" || value === currentEtag);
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
