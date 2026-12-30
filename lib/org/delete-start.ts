import "server-only";

import type { NextResponse } from "next/server";
import type { AcceptedRest } from "@/lib/db/schema";
import { readContents } from "@/lib/org/delete-contents";
import type { DeleteContents } from "@/lib/org/delete-contents-types";
import { sendRequestedEmail } from "@/lib/org/delete-emails";
import {
  alreadyAsked,
  deleteRefusal,
  justTransferred,
  type Refusal,
} from "@/lib/org/delete-errors";
import {
  alertDeleteRequested,
  type DeleteRequest,
  endDeleteRequest,
  isDeleteBlocked,
  lockedByTransferUntil,
  openDeleteRequest,
  saveDeleteRequest,
  startWait,
} from "@/lib/org/delete-request";
import type { Unpaid } from "@/lib/org/read-unpaid";

/** What refuses any delete of the organization now, before its contents. */
export async function startRefusal(
  organizationId: string
): Promise<NextResponse | null> {
  const open = await openDeleteRequest(organizationId);
  if (open) {
    return alreadyAsked(open);
  }
  if (await isDeleteBlocked(organizationId)) {
    return deleteRefusal("BLOCKED_BY_SUPPORT");
  }
  const until = await lockedByTransferUntil(organizationId);
  return until ? justTransferred(until) : null;
}

type MustBeSolved = Pick<
  Unpaid,
  "plan" | "invoices" | "debtForSupport" | "unreadable"
>;

/**
 * What must be solved before the wait starts. Money and payments need not: the
 * workflows keep their gas until the end.
 */
export function mustBeSolvedFirst(unpaid: MustBeSolved): Refusal | null {
  const { plan, invoices, debtForSupport, unreadable } = unpaid;
  if (plan === "live" || plan === "unpaid") {
    return "HAS_PLAN";
  }
  if (invoices.length > 0 || debtForSupport) {
    return "HAS_UNPAID";
  }
  return unreadable ? "PLAN_UNREADABLE" : null;
}

/** What the Owner leaves behind: small rests, and tokens without a price. */
function acceptedOf({ money, leftovers }: DeleteContents): AcceptedRest[] {
  return [
    ...leftovers,
    ...money.filter(({ verdict }) => verdict === "confirm"),
  ].map(({ chainId, address, tokenAddress, raw }) => ({
    chainId,
    address,
    ...(tokenAddress ? { tokenAddress } : {}),
    raw,
  }));
}

/**
 * Starts the wait and tells the Owner. Call only after their codes were
 * accepted. Without a single email accepted for sending, nothing is started.
 */
export async function startDelete(params: {
  organizationId: string;
  organizationName: string;
  user: { id: string; email: string | null };
  metadata: Record<string, unknown>;
}): Promise<DeleteRequest | Refusal> {
  const { organizationId, organizationName, user, metadata } = params;
  const contents = await readContents(organizationId);
  const refusal = mustBeSolvedFirst({
    ...contents,
    plan: contents.plan.state,
    unreadable: contents.plan.unreadable,
  });
  if (refusal) {
    return refusal;
  }
  const accepted = acceptedOf(contents);
  const request = await saveDeleteRequest({
    organizationId,
    user,
    accepted,
    metadata,
  });
  if (typeof request === "string") {
    return request;
  }
  const sent = await sendRequestedEmail(
    { request, organizationName },
    contents
  );
  if (sent === 0) {
    await endDeleteRequest(request.id, {
      status: "ended",
      actor: { userId: null, authMethod: "internal", actorLabel: "KeeperHub" },
      metadata: { reason: "email not sent" },
    });
    return "EMAIL_FAILED";
  }
  alertDeleteRequested(organizationId, user);
  // Cancelled from the email already: then nothing waits.
  return (await startWait(request.id)) ?? request;
}
