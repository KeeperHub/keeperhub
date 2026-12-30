import { NextResponse } from "next/server";
import { isConstraintViolationOn } from "@/lib/db/errors";

// No "server-only" here: lib/auth imports it, and tests load lib/auth.
const CONSTRAINT = "org_delete_request_open";
const CHECK_VIOLATION = "23514";

/**
 * While a delete is asked for, the Owner stays the Owner and keeps their email
 * address, so nobody can take away the way to cancel. Two triggers hold it for
 * every path (migration 0197); this names their refusal.
 */
export const DELETE_LOCK_REPLY = {
  code: "organization_delete_open",
  message:
    "A delete of an organization you own is waiting. Cancel it first: until then its Owner, your email address and your account stay as they are.",
};

/** The triggers' refusal, under any wrappers. */
export function isDeleteLock(error: unknown): boolean {
  return isConstraintViolationOn(error, CHECK_VIOLATION, CONSTRAINT);
}

/** The refusal as this app's own routes answer it. */
export const deleteLockResponse = (): NextResponse =>
  NextResponse.json(
    { error: DELETE_LOCK_REPLY.message, code: DELETE_LOCK_REPLY.code },
    { status: 409 }
  );
