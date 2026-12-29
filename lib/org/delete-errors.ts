import "server-only";

import { NextResponse } from "next/server";
import type { DeleteRefusal } from "@/lib/org/delete-organization";
import {
  type DeleteRequest,
  deleteState,
  type StartRefusal,
} from "@/lib/org/delete-request";
import { requestExpiry } from "@/lib/org/request-expiry";

const CONTACT = "human@keeperhub.com";

export type Refusal =
  | DeleteRefusal
  | StartRefusal
  | "WRONG_NAME"
  | "NOT_CONFIRMED"
  | "HAS_UNPAID"
  | "EMAIL_FAILED";

// Only when it changes between the check and the delete.
const USED_MEANWHILE =
  "This organization was used just now, so it cannot be deleted right away any more. Nothing was changed. Close this and start again: it is then deleted after 72 hours.";

// Every refusal leaves the organization as it was.
const ERRORS: Record<
  Refusal,
  { message: string; status: number; code: string }
> = {
  NOT_OWNER: {
    message: "Only the organization Owner can delete it.",
    status: 403,
    code: "not_owner",
  },
  HAS_MEMBERS: {
    message:
      "Somebody joined this organization just now, so it cannot be deleted right away any more. Nothing was changed. Close this and start again: it is then deleted after 72 hours.",
    status: 409,
    code: "organization_has_members",
  },
  HAS_RECORDS: {
    message: USED_MEANWHILE,
    status: 409,
    code: "organization_has_records",
  },
  HAS_WALLET: {
    message: USED_MEANWHILE,
    status: 409,
    code: "organization_has_wallet",
  },
  HAS_PLAN: {
    message: `This organization has a paid plan. Cancel it under Billing first. It can be deleted right after that, also before the paid period ends. Nothing was changed. If you cannot, write to ${CONTACT}.`,
    status: 409,
    code: "organization_has_plan",
  },
  PLAN_CHANGED: {
    message:
      "The plan of this organization just changed, so it was not deleted. Nothing was changed. Check Billing, then try again.",
    status: 409,
    code: "organization_plan_changed",
  },
  HAS_UNPAID: {
    message: `This organization has an open invoice or unpaid extra usage. Pay it under Billing first. Nothing was changed. Questions: ${CONTACT}.`,
    status: 409,
    code: "organization_has_unpaid",
  },
  NO_ADDRESS: {
    message:
      "We tell you by email before anything is deleted, and there is no confirmed email address on your account. Add one under Account security first.",
    status: 409,
    code: "no_email_address",
  },
  ALREADY_ASKED: {
    message:
      "The deletion of this organization was already asked for. You can cancel it.",
    status: 409,
    code: "organization_delete_open",
  },
  BLOCKED_BY_SUPPORT: {
    message: `KeeperHub support has blocked deletions of this organization. Write to ${CONTACT}.`,
    status: 409,
    code: "organization_delete_blocked",
  },
  WRONG_NAME: {
    message: "Type the name of the organization exactly as it is shown.",
    status: 400,
    code: "wrong_name",
  },
  NOT_CONFIRMED: {
    message: "Confirm first what KeeperHub cannot check for you.",
    status: 400,
    code: "not_confirmed",
  },
  EMAIL_FAILED: {
    message:
      "We could not send you the email about this, so nothing was started. Try again later.",
    status: 503,
    code: "delete_email_failed",
  },
  PLAN_UNREADABLE: {
    message:
      "We could not check whether this organization still has a paid plan, so it was not deleted. Nothing was changed. Try again later.",
    status: 503,
    code: "organization_plan_unreadable",
  },
};

export function deleteRefusal(refusal: Refusal): NextResponse {
  const { message, status, code } = ERRORS[refusal];
  return NextResponse.json({ error: message, code }, { status });
}

/** With the date, for the window that shows and cancels it. */
export function alreadyAsked(open: DeleteRequest): NextResponse {
  const { message, status, code } = ERRORS.ALREADY_ASKED;
  return NextResponse.json(
    { error: message, code, ...deleteState(open) },
    { status }
  );
}

/** A new Owner has to wait, so the old one has time to notice. */
export function justTransferred(until: Date): NextResponse {
  return NextResponse.json(
    {
      error: `This organization got a new Owner less than 7 days ago. It can be deleted from ${requestExpiry(until)} on. Nothing was changed. Questions: ${CONTACT}.`,
      code: "organization_just_transferred",
    },
    { status: 409 }
  );
}
