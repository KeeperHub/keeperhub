import { and, eq, gt } from "drizzle-orm";
import { invitation } from "@/lib/db/schema";
import type { Tx } from "@/lib/db/tx";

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
