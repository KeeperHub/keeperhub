import { and, eq, isNull, like } from "drizzle-orm";
import type { db } from "@/lib/db";
import { member, users } from "@/lib/db/schema";
import type { Tx } from "@/lib/db/tx";
import { includesOwner } from "@/lib/org/assignable-role";

// No "server-only" here: lib/auth imports it, and tests load lib/auth.
/** Whether an active (not deactivated) Owner is still in the organization. */
export async function hasActiveOwner(
  executor: typeof db | Tx,
  organizationId: string
): Promise<boolean> {
  const rows = await executor
    .select({ role: member.role })
    .from(member)
    .innerJoin(users, eq(users.id, member.userId))
    .where(
      and(
        eq(member.organizationId, organizationId),
        like(member.role, "%owner%"),
        isNull(users.deactivatedAt)
      )
    );
  return rows.some((row) => includesOwner(row.role));
}

const MAX_OWNER_LOCK_PASSES = 3;

/**
 * Waits for an Owner deactivation in progress: both deactivation routes lock
 * the Owner's member rows. Locks again, up to 3 passes, until the Owner set
 * stops changing (a transfer may have promoted someone meanwhile). Check
 * hasActiveOwner after.
 */
export async function lockOwnerRows(
  tx: Tx,
  organizationId: string
): Promise<void> {
  let previous: string | null = null;
  for (let pass = 0; pass < MAX_OWNER_LOCK_PASSES; pass++) {
    const rows = await tx
      .select({ id: member.id })
      .from(member)
      .where(
        and(
          eq(member.organizationId, organizationId),
          like(member.role, "%owner%")
        )
      )
      .orderBy(member.id)
      .for("share");
    const current = rows.map((row) => row.id).join(",");
    if (current === previous) {
      return;
    }
    previous = current;
  }
}

export const NO_ACTIVE_OWNER_MESSAGE =
  "This invitation can no longer be accepted: the organization has no active Owner. Contact the organization; it needs an active Owner before anyone can join.";
