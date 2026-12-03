import "server-only";

import { and, count, eq, inArray, ne } from "drizzle-orm";
import type { db } from "@/lib/db";
import { member, organization } from "@/lib/db/schema";
import type { Tx } from "@/lib/db/tx";
import { includesOwner } from "@/lib/org/assignable-role";

export type OwnedOrg = { id: string; name: string };

/**
 * Organizations the user owns that someone else is also in: they would be
 * left with an Owner nobody can act as. Locks the user's member rows when
 * given a transaction, so an accept committing meanwhile is seen.
 */
export async function ownedOrgsWithOthers(
  executor: typeof db | Tx,
  userId: string,
  lock = false
): Promise<OwnedOrg[]> {
  const query = executor
    .select({
      id: member.organizationId,
      role: member.role,
      name: organization.name,
    })
    .from(member)
    .innerJoin(organization, eq(organization.id, member.organizationId))
    .where(eq(member.userId, userId));
  const rows = lock ? await query.for("update", { of: member }) : await query;
  const owned = rows.filter((row) => includesOwner(row.role));
  if (owned.length === 0) {
    return [];
  }
  const others = await executor
    .select({ id: member.organizationId, total: count() })
    .from(member)
    .where(
      and(
        inArray(
          member.organizationId,
          owned.map((row) => row.id)
        ),
        ne(member.userId, userId)
      )
    )
    .groupBy(member.organizationId);
  const shared = new Set(
    others.filter((row) => row.total > 0).map((row) => row.id)
  );
  return owned
    .filter((row) => shared.has(row.id))
    .map(({ id, name }) => ({ id, name }));
}

/** Why the Owner cannot deactivate, naming the organizations. */
export function ownerMustTransferMessage(orgs: OwnedOrg[]): string {
  const names = orgs.map((org) => org.name).join(", ");
  return `You are the Owner of ${names}. Transfer ownership to an Admin first (they accept by email), or delete the organization, then deactivate your account.`;
}
