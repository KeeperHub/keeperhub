import { NextResponse } from "next/server";
import { isUniqueViolationOn } from "@/lib/db/errors";

const WORKFLOW_KEY_UNIQUE_INDEX = "idx_workflows_org_key";

// Matches the unique-violation on the org key index only, by constraint name.
export function isWorkflowKeyConflict(error: unknown): boolean {
  return isUniqueViolationOn(error, WORKFLOW_KEY_UNIQUE_INDEX);
}

export function workflowKeyConflictResponse(): NextResponse {
  return NextResponse.json(
    {
      error: "KEY_CONFLICT",
      message: "Another workflow in this organization already uses this key.",
    },
    { status: 409 }
  );
}

/** The row is the live workflow this key names in this organization. */
export function isLiveWorkflowForKey(
  row: {
    key: string | null;
    organizationId: string | null;
    deletedAt: Date | null;
  },
  target: { key: string; organizationId: string | null }
): boolean {
  return (
    row.key === target.key &&
    row.organizationId === target.organizationId &&
    row.deletedAt === null
  );
}
