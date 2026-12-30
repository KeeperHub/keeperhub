import "server-only";

import { inArray } from "drizzle-orm";
import { db } from "@/lib/db";
import { users } from "@/lib/db/schema";
import { sendOrganizationDeletedEmail } from "@/lib/email";
import { ErrorCategory, logSystemWarn } from "@/lib/logging";
import { deliverableAddress } from "@/lib/notifications/deliverable-address";
import { type DeletedMember, restorableUntil } from "@/lib/org/deleted-record";

/** Tells everybody who was in it. A failure is logged only: it is deleted. */
export async function sendDeletedNotices(params: {
  organizationId: string;
  name: string;
  deletedAt: Date;
  members: DeletedMember[];
}): Promise<void> {
  const { organizationId, name, deletedAt, members } = params;
  try {
    const people = await db
      .select({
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
    const addresses = new Set(
      people.flatMap((person) => deliverableAddress(person) ?? [])
    );
    for (const email of addresses) {
      await sendOrganizationDeletedEmail({
        email,
        organizationName: name,
        deletedAt,
        restorableUntil: restorableUntil(deletedAt),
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
