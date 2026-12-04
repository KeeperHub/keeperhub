import "server-only";

import { and, count, eq, inArray, isNull, ne } from "drizzle-orm";
import type { db } from "@/lib/db";
import { invitation, member, organization, users } from "@/lib/db/schema";
import type { Tx } from "@/lib/db/tx";
import { includesOwner } from "@/lib/org/assignable-role";

export type OwnedOrg = { id: string; name: string };

/**
 * Organizations the user owns that another active member is also in: they
 * would be left with an Owner nobody can act as. Locks the user's member rows
 * when given a transaction, so an accept committing meanwhile is seen.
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
    .innerJoin(users, eq(users.id, member.userId))
    .where(
      and(
        inArray(
          member.organizationId,
          owned.map((row) => row.id)
        ),
        ne(member.userId, userId),
        isNull(users.deactivatedAt)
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

/**
 * Cancels the open invitations of every organization the user owns, so nobody
 * joins one after its Owner is deactivated. Returns how many were cancelled.
 */
export async function cancelOwnedOrgInvitations(
  tx: Tx,
  userId: string
): Promise<number> {
  // Locked first, so an ownership accept landing meanwhile is waited for.
  const rows = await tx
    .select({ id: member.organizationId, role: member.role })
    .from(member)
    .where(eq(member.userId, userId))
    .for("update");
  const owned = rows
    .filter((row) => includesOwner(row.role))
    .map((row) => row.id);
  if (owned.length === 0) {
    return 0;
  }
  const cancelled = await tx
    .update(invitation)
    .set({ status: "canceled" })
    .where(
      and(
        inArray(invitation.organizationId, owned),
        eq(invitation.status, "pending")
      )
    )
    .returning({ id: invitation.id });
  return cancelled.length;
}

/** Why the Owner cannot deactivate, naming the organizations. */
export function ownerMustTransferMessage(orgs: OwnedOrg[]): string {
  const names = orgs.map((org) => org.name).join(", ");
  const handOver =
    orgs.length === 1
      ? "Transfer ownership to an Admin (they accept by email), or delete the organization (withdraw its funds first)"
      : "Transfer ownership of each to an Admin (they accept by email), or delete them (withdraw their funds first)";
  return `You are the Owner of ${names}. ${handOver}, then deactivate your account.`;
}

/**
 * Inside the deactivation transaction: open invitations first, so a wallet
 * accept either loses its claim here or is counted below; then the locked
 * Owner check, as an ownership accept may have landed meanwhile.
 */
export async function ownedOrgsBlockingDeactivation(
  tx: Tx,
  userId: string
): Promise<OwnedOrg[]> {
  await cancelOwnedOrgInvitations(tx, userId);
  return ownedOrgsWithOthers(tx, userId, true);
}
