import "server-only";

import { and, eq, inArray } from "drizzle-orm";
import { isWalletEmail } from "@/lib/auth/wallet-constants";
import { db } from "@/lib/db";
import { member, organization, users } from "@/lib/db/schema";
import {
  type DigestOutcome,
  type MovedEmails,
  sendOwnershipDeclinedEmail,
  sendOwnershipHandedOverEmail,
  sendOwnershipRequestEmail,
  sendOwnershipTransferredEmail,
} from "@/lib/email";
import { ErrorCategory, logSystemWarn } from "@/lib/logging";
import { deliverableAddress } from "@/lib/notifications/deliverable-address";
import { personLabel } from "@/lib/org/person-label";
import { appUrl } from "@/lib/site/identity";

// The request email carries the only copy of the link, so its sender is told
// whether it went out. The other emails describe what already happened: a
// failure is logged only.

async function load(organizationId: string, userIds: string[]) {
  const [people, [org]] = await Promise.all([
    db
      .select({
        id: users.id,
        email: users.email,
        emailVerified: users.emailVerified,
        stepUpEmail: users.stepUpEmail,
        name: users.name,
      })
      .from(users)
      .where(inArray(users.id, userIds)),
    db
      .select({ name: organization.name })
      .from(organization)
      .where(eq(organization.id, organizationId))
      .limit(1),
  ]);
  const find = (id: string) => people.find((person) => person.id === id);
  return { org, find };
}

/** Where the admin can be emailed, or null when nowhere. */
export async function memberAddress(
  organizationId: string,
  memberId: string
): Promise<string | null> {
  const [row] = await db
    .select({
      email: users.email,
      emailVerified: users.emailVerified,
      stepUpEmail: users.stepUpEmail,
      name: users.name,
    })
    .from(member)
    .innerJoin(users, eq(users.id, member.userId))
    .where(
      and(eq(member.id, memberId), eq(member.organizationId, organizationId))
    )
    .limit(1);
  return row ? deliverableAddress(row) : null;
}

const settingsUrl = (organizationId: string): string =>
  `${appUrl()}/settings/${encodeURIComponent(organizationId)}/organization`;

const acceptUrl = (token: string): string =>
  `${appUrl()}/ownership-transfer/${encodeURIComponent(token)}`;

function logFailure(error: unknown, organizationId: string, what: string) {
  logSystemWarn(
    ErrorCategory.EXTERNAL_SERVICE,
    `[Transfer ownership] ${what} email failed`,
    error,
    { organization_id: organizationId }
  );
}

/** Ask the admin to accept; true when the email went out. */
export async function sendRequestNotice(params: {
  organizationId: string;
  fromUserId: string;
  toUserId: string;
  token: string;
  expiresAt: Date;
}): Promise<boolean> {
  try {
    const { org, find } = await load(params.organizationId, [
      params.fromUserId,
      params.toUserId,
    ]);
    const from = find(params.fromUserId);
    const to = find(params.toUserId);
    const address = to && deliverableAddress(to);
    if (!(org && from && to && address)) {
      return false;
    }
    return await sendOwnershipRequestEmail({
      email: address,
      organizationName: org.name,
      requesterName: personLabel(from),
      acceptUrl: acceptUrl(params.token),
      expiresAt: params.expiresAt,
      walletAccount: isWalletEmail(to.email),
    });
  } catch (error) {
    logFailure(error, params.organizationId, "Request");
    return false;
  }
}

/** Tell the owner the admin declined. */
export async function sendDeclinedNotice(params: {
  organizationId: string;
  fromUserId: string;
  toUserId: string;
}): Promise<void> {
  try {
    const { org, find } = await load(params.organizationId, [
      params.fromUserId,
      params.toUserId,
    ]);
    const from = find(params.fromUserId);
    const to = find(params.toUserId);
    const address = from && deliverableAddress(from);
    if (!(org && from && to && address)) {
      return;
    }
    await sendOwnershipDeclinedEmail({
      email: address,
      organizationName: org.name,
      adminName: personLabel(to),
      settingsUrl: settingsUrl(params.organizationId),
    });
  } catch (error) {
    logFailure(error, params.organizationId, "Declined");
  }
}

/** After the swap: tell the new owner and the previous one. */
export async function sendTransferredNotices(params: {
  organizationId: string;
  previousOwnerUserId: string;
  newOwnerUserId: string;
  moved: MovedEmails;
  digest?: DigestOutcome;
}): Promise<void> {
  const { organizationId, previousOwnerUserId, newOwnerUserId, moved, digest } =
    params;
  try {
    const { org, find } = await load(organizationId, [
      previousOwnerUserId,
      newOwnerUserId,
    ]);
    const previous = find(previousOwnerUserId);
    const next = find(newOwnerUserId);
    if (!(org && previous && next)) {
      return;
    }
    const link = settingsUrl(organizationId);
    const toNext = deliverableAddress(next);
    const toPrevious = deliverableAddress(previous);
    await Promise.all([
      toNext &&
        sendOwnershipTransferredEmail({
          email: toNext,
          organizationName: org.name,
          previousOwnerName: personLabel(previous),
          settingsUrl: link,
          walletAccount: isWalletEmail(next.email),
          moved,
          digest,
        }),
      toPrevious &&
        sendOwnershipHandedOverEmail({
          email: toPrevious,
          organizationName: org.name,
          newOwnerName: personLabel(next),
          settingsUrl: link,
          walletAccount: isWalletEmail(previous.email),
          moved,
          digest,
        }),
    ]);
  } catch (error) {
    logFailure(error, organizationId, "Notice");
  }
}
