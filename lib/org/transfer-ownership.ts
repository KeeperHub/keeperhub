import "server-only";

import { and, asc, eq, or } from "drizzle-orm";
import { member, users } from "@/lib/db/schema";
import type { Tx } from "@/lib/db/tx";

export type TransferOwnershipError =
  | "NOT_MEMBER"
  | "NOT_OWNER"
  | "TARGET_IS_SELF"
  | "TARGET_NOT_FOUND"
  | "TARGET_NOT_ADMIN"
  | "TARGET_DEACTIVATED";

export type TransferOwnershipResult =
  | {
      success: true;
      previousOwnerMemberId: string;
      newOwnerMemberId: string;
      newOwnerUserId: string;
    }
  | { success: false; error: TransferOwnershipError };

type LockedMember = {
  id: string;
  userId: string;
  role: string;
  deactivatedAt: Date | null;
};

/**
 * Hand an organization from its owner to one of its admins: the owner becomes
 * an admin and the admin the owner. Both rows are locked first, so a member
 * removed or re-roled meanwhile is seen. The owner is demoted before the admin
 * is promoted, because the database allows one owner row per organization.
 */
export async function transferOwnership(
  tx: Tx,
  params: {
    organizationId: string;
    ownerUserId: string;
    newOwnerMemberId: string;
  }
): Promise<TransferOwnershipResult> {
  const { organizationId, ownerUserId, newOwnerMemberId } = params;

  // Locked in id order, so two transfers on the same rows cannot deadlock.
  const rows: LockedMember[] = await tx
    .select({
      id: member.id,
      userId: member.userId,
      role: member.role,
      deactivatedAt: users.deactivatedAt,
    })
    .from(member)
    .innerJoin(users, eq(users.id, member.userId))
    .where(
      and(
        eq(member.organizationId, organizationId),
        or(eq(member.userId, ownerUserId), eq(member.id, newOwnerMemberId))
      )
    )
    .orderBy(asc(member.id))
    .for("update", { of: member });

  const caller = rows.find((row) => row.userId === ownerUserId);
  if (!caller) {
    return { success: false, error: "NOT_MEMBER" };
  }
  if (caller.role !== "owner") {
    return { success: false, error: "NOT_OWNER" };
  }
  if (caller.id === newOwnerMemberId) {
    return { success: false, error: "TARGET_IS_SELF" };
  }
  const target = rows.find((row) => row.id === newOwnerMemberId);
  if (!target) {
    return { success: false, error: "TARGET_NOT_FOUND" };
  }
  if (target.role !== "admin") {
    return { success: false, error: "TARGET_NOT_ADMIN" };
  }
  if (target.deactivatedAt !== null) {
    return { success: false, error: "TARGET_DEACTIVATED" };
  }

  await tx
    .update(member)
    .set({ role: "admin" })
    .where(eq(member.id, caller.id));
  await tx
    .update(member)
    .set({ role: "owner" })
    .where(eq(member.id, target.id));

  return {
    success: true,
    previousOwnerMemberId: caller.id,
    newOwnerMemberId: target.id,
    newOwnerUserId: target.userId,
  };
}
