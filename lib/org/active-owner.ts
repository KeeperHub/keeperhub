import { and, eq, isNull } from "drizzle-orm";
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
        isNull(users.deactivatedAt)
      )
    );
  return rows.some((row) => includesOwner(row.role));
}
