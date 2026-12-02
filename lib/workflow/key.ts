import { NextResponse } from "next/server";
import { findInErrorChain } from "@/lib/errors/cause-chain";

const WORKFLOW_KEY_PATTERN = /^[a-z0-9][a-z0-9._/-]{0,127}$/;
const LIKE_WILDCARDS = /[\\%_]/g;

const WORKFLOW_KEY_UNIQUE_INDEX = "idx_workflows_org_key";

const WORKFLOW_KEY_ERROR_MESSAGE =
  "key must start with a lowercase letter or digit, contain only lowercase letters, digits, '.', '_', '/' and '-', be at most 128 characters, and have no empty, '.' or '..' segment between slashes.";

const DOT_SEGMENTS = new Set(["", ".", ".."]);

export function isValidWorkflowKey(value: unknown): value is string {
  return (
    typeof value === "string" &&
    WORKFLOW_KEY_PATTERN.test(value) &&
    !value.split("/").some((segment) => DOT_SEGMENTS.has(segment))
  );
}

// undefined leaves the key as is, null clears it, a string sets it.
export function workflowKeyValidationResponse(
  value: unknown
): NextResponse | null {
  if (value === undefined || value === null || isValidWorkflowKey(value)) {
    return null;
  }
  return NextResponse.json(
    { error: "INVALID_KEY", message: WORKFLOW_KEY_ERROR_MESSAGE },
    { status: 400 }
  );
}

// Matches the unique-violation on the org key index only, by constraint name.
export function isWorkflowKeyConflict(error: unknown): boolean {
  return (
    findInErrorChain(error, (candidate) => {
      const {
        code,
        constraint_name: pgName,
        constraint,
      } = candidate as {
        code?: unknown;
        constraint_name?: unknown;
        constraint?: unknown;
      };
      return (
        code === "23505" &&
        (pgName === WORKFLOW_KEY_UNIQUE_INDEX ||
          constraint === WORKFLOW_KEY_UNIQUE_INDEX)
      );
    }) !== undefined
  );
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

export function escapeLikePattern(value: string): string {
  return value.replace(LIKE_WILDCARDS, "\\$&");
}
