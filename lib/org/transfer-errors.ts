import "server-only";

import { NextResponse } from "next/server";
import type { TransferOwnershipError } from "@/lib/org/transfer-ownership";

type TransferRefusal =
  | TransferOwnershipError
  | "TARGET_UNREACHABLE"
  | "REQUEST_REPLACED"
  | "INVALID_TAKE_OVER_DIGEST";

// Every refusal leaves the roles as they were.
const ERRORS: Record<
  TransferRefusal,
  { message: string; status: number; code: string }
> = {
  NOT_MEMBER: {
    message: "You are not a member of this organization.",
    status: 403,
    code: "not_member",
  },
  NOT_OWNER: {
    message: "Only the organization Owner can transfer ownership.",
    status: 403,
    code: "not_owner",
  },
  TARGET_IS_SELF: {
    message: "You are already the Owner of this organization.",
    status: 400,
    code: "target_is_self",
  },
  TARGET_NOT_FOUND: {
    message:
      "That member is no longer in this organization, so nothing changed. You are still the Owner.",
    status: 404,
    code: "target_not_found",
  },
  TARGET_NOT_ADMIN: {
    message:
      "That member is no longer an Admin, so nothing changed. Only an Admin can become the Owner.",
    status: 409,
    code: "target_not_admin",
  },
  TARGET_DEACTIVATED: {
    message:
      "That member's account is deactivated, so nothing changed. A deactivated account cannot own the organization.",
    status: 409,
    code: "target_deactivated",
  },
  TARGET_UNREACHABLE: {
    message:
      "We cannot email that Admin: their account has no verified email address. Ask them to verify one (wallet accounts add an email under Account security), then try again.",
    status: 409,
    code: "target_unreachable",
  },
  REQUEST_REPLACED: {
    message:
      "Another request replaced this one or it was cancelled meanwhile. Check the Users list.",
    status: 409,
    code: "request_replaced",
  },
  INVALID_TAKE_OVER_DIGEST: {
    message: "takeOverDigest must be true or false, or left out.",
    status: 400,
    code: "invalid_take_over_digest",
  },
};

export function refusal(error: TransferRefusal): NextResponse {
  const { message, status, code } = ERRORS[error];
  return NextResponse.json({ error: message, code }, { status });
}

export const unauthorized = (message = "Unauthorized"): NextResponse =>
  NextResponse.json(
    { error: message, code: "session_required" },
    { status: 401 }
  );

/** The email did not go out; the message says what that left behind. */
export const emailFailed = (message: string): NextResponse =>
  NextResponse.json(
    { error: message, code: "email_send_failed" },
    { status: 503 }
  );
