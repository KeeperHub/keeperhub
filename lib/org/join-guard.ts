import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { invitation, member, sessions } from "@/lib/db/schema";
import { hasActiveOwner, lockOwnerRows } from "@/lib/org/active-owner";

// No "server-only" here: lib/auth imports it, and tests load lib/auth.
/**
 * After better-auth adds an invited member: waits for an Owner deactivation
 * in progress (both deactivation routes lock the Owner's member rows), then
 * checks again. If the Owner is gone, the join is undone and false returned.
 */
export async function keepJoinIfOwnerActive(params: {
  organizationId: string;
  memberId: string;
  userId: string;
  invitationId: string;
}): Promise<boolean> {
  return await db.transaction(async (tx) => {
    await lockOwnerRows(tx, params.organizationId);
    // A new statement, so a deactivation that just committed is seen.
    if (await hasActiveOwner(tx, params.organizationId)) {
      return true;
    }
    await tx.delete(member).where(eq(member.id, params.memberId));
    // Cancelled, as self-deactivation does to the organization's other invitations.
    await tx
      .update(invitation)
      .set({ status: "canceled" })
      .where(
        and(
          eq(invitation.id, params.invitationId),
          eq(invitation.status, "accepted")
        )
      );
    await tx
      .update(sessions)
      .set({ activeOrganizationId: null })
      .where(
        and(
          eq(sessions.userId, params.userId),
          eq(sessions.activeOrganizationId, params.organizationId)
        )
      );
    return false;
  });
}
