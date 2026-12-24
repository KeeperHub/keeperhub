import { asc, eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { member } from "@/lib/db/schema";
import { VIEWER_ROLE } from "@/lib/organization/role-label";

/**
 * The organization a new session starts in: one the user can act in, then the
 * oldest. The CLI login mints its key for it, and /device names it beforehand.
 */
export async function defaultMembership(
  userId: string
): Promise<typeof member.$inferSelect | undefined> {
  const [row] = await db
    .select()
    .from(member)
    .where(eq(member.userId, userId))
    .orderBy(
      sql`case when ${member.role} = ${VIEWER_ROLE} then 1 else 0 end`,
      asc(member.createdAt)
    )
    .limit(1);
  return row;
}
