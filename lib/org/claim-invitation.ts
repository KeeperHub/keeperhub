import "server-only";
import { and, eq, gt } from "drizzle-orm";
import { invitation, member } from "@/lib/db/schema";
import type { Tx } from "@/lib/db/tx";
import { hasActiveOwner, lockOwnerRows } from "@/lib/org/active-owner";
import { generateId } from "@/lib/utils/id";

/** Marks the invitation accepted if it is still pending and unexpired. */
export async function claimPendingInvitation(
  tx: Tx,
  invitationId: string
): Promise<boolean> {
  const claimed = await tx
    .update(invitation)
    .set({ status: "accepted" })
    .where(
      and(
        eq(invitation.id, invitationId),
        eq(invitation.status, "pending"),
        gt(invitation.expiresAt, new Date())
      )
    )
    .returning({ id: invitation.id });
  return claimed.length > 0;
}

export type ClosedReason = "not_pending" | "no_active_owner";

/** Thrown to roll the join back; the reason names why. */
export class InvitationClosed extends Error {
  readonly reason: ClosedReason;
  constructor(reason: ClosedReason) {
    super(reason);
    this.reason = reason;
  }
}

/**
 * Claims the invitation, then adds the member, inside the caller's
 * transaction. The Owner's rows are locked first, in the order deactivation
 * takes them, so a deactivation still running is waited for, not deadlocked.
 */
export async function joinByInvitation(
  tx: Tx,
  join: {
    invitationId: string;
    organizationId: string;
    userId: string;
    role: string;
  }
): Promise<void> {
  await lockOwnerRows(tx, join.organizationId);
  if (!(await claimPendingInvitation(tx, join.invitationId))) {
    throw new InvitationClosed("not_pending");
  }
  if (!(await hasActiveOwner(tx, join.organizationId))) {
    throw new InvitationClosed("no_active_owner");
  }
  const [existing] = await tx
    .select({ id: member.id })
    .from(member)
    .where(
      and(
        eq(member.organizationId, join.organizationId),
        eq(member.userId, join.userId)
      )
    )
    .limit(1);
  if (!existing) {
    await tx.insert(member).values({
      id: generateId(),
      organizationId: join.organizationId,
      userId: join.userId,
      role: join.role,
      createdAt: new Date(),
    });
  }
}
