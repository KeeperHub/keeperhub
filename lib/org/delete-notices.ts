import "server-only";

import { eq, inArray } from "drizzle-orm";
import { db } from "@/lib/db";
import { organization, users } from "@/lib/db/schema";
import { sendNoticeEmail, sendOrganizationDeletedEmail } from "@/lib/email";
import { ErrorCategory, logSystemWarn } from "@/lib/logging";
import { deliverableAddress } from "@/lib/notifications/deliverable-address";
import type { MoneyItem } from "@/lib/org/delete-contents-types";
import { moneyLine } from "@/lib/org/delete-emails";
import { type DeletedMember, restorableUntil } from "@/lib/org/deleted-record";
import { OrgRoles } from "@/lib/organization/role-label";
import { appUrl } from "@/lib/site/identity";

/** Tells everybody who was in it. A failure is logged only: it is deleted. */
export async function sendDeletedNotices(params: {
  organizationId: string;
  name: string;
  deletedAt: Date;
  members: DeletedMember[];
  /** Where the Owner was told about the request. */
  ownerEmails: string[];
  /** Tokens without a known price that stayed behind. */
  unpriced: MoneyItem[];
}): Promise<void> {
  const { organizationId, name, deletedAt, members, ownerEmails, unpriced } =
    params;
  try {
    const people = await db
      .select({
        id: users.id,
        email: users.email,
        emailVerified: users.emailVerified,
        stepUpEmail: users.stepUpEmail,
        name: users.name,
      })
      .from(users)
      .where(
        inArray(
          users.id,
          members.map(({ userId }) => userId)
        )
      );
    const owners = new Set(
      members
        .filter(({ role }) => role === OrgRoles.OWNER)
        .map(({ userId }) => userId)
    );
    const addressesOf = (list: typeof people): string[] =>
      list.flatMap((person) => deliverableAddress(person) ?? []);
    const toOwner = new Set([
      ...ownerEmails,
      ...addressesOf(people.filter(({ id }) => owners.has(id))),
    ]);
    const more =
      unpriced.length > 0
        ? [
            `These tokens without a known price stayed in it: ${unpriced.map(moneyLine).join("; ")}.`,
          ]
        : [];
    for (const email of new Set([...toOwner, ...addressesOf(people)])) {
      await sendOrganizationDeletedEmail({
        email,
        organizationName: name,
        deletedAt,
        restorableUntil: restorableUntil(deletedAt),
        more: toOwner.has(email) ? more : [],
      });
    }
  } catch (error) {
    logSystemWarn(
      ErrorCategory.EXTERNAL_SERVICE,
      "[Delete organization] Could not send the notices",
      error,
      { organization_id: organizationId }
    );
  }
}

/** Tells the Owner that support brought it back, and what is left to do. */
export async function sendRestoredNotice(
  organizationId: string,
  ownerIds: string[]
): Promise<void> {
  try {
    const [org] = await db
      .select({ name: organization.name })
      .from(organization)
      .where(eq(organization.id, organizationId))
      .limit(1);
    const people = await db
      .select({
        email: users.email,
        emailVerified: users.emailVerified,
        stepUpEmail: users.stepUpEmail,
        name: users.name,
      })
      .from(users)
      .where(inArray(users.id, ownerIds));
    for (const person of people) {
      const email = deliverableAddress(person);
      if (org && email) {
        await sendNoticeEmail({
          email,
          subject: `${org.name} was restored on KeeperHub`,
          title: `${org.name} is back`,
          paragraphs: [
            `KeeperHub support restored ${org.name} with its members and their roles.`,
            "Everything in it is still stopped. To use it again, click Start again in the bar at the top of the app, then turn on the workflows you need. API keys and agent connections did not come back: make new ones. A plan you cancelled stays cancelled.",
          ],
          link: `${appUrl()}/settings/${encodeURIComponent(organizationId)}/organization`,
          linkLabel: "Open the organization",
          footer: `You get this because you own ${org.name}.`,
          failure: "organization restored notice",
        });
      }
    }
  } catch (error) {
    logSystemWarn(
      ErrorCategory.EXTERNAL_SERVICE,
      "[Restore organization] Could not send the notice",
      error,
      { organization_id: organizationId }
    );
  }
}
