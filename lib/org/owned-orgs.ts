import "server-only";

import { and, count, eq, inArray, isNull, like, ne, sql } from "drizzle-orm";
import type { db } from "@/lib/db";
import { invitation, member, organization, users } from "@/lib/db/schema";
import type { Tx } from "@/lib/db/tx";
import { includesOwner } from "@/lib/org/assignable-role";
import {
  AUDIT_ACTIONS,
  AUDIT_RESOURCE_TYPES,
} from "@/lib/security/audit-actions";
import type {
  AuditActor,
  RecordAuditEventArgs,
} from "@/lib/security/audit-log";

/** hasAdmin: an active Admin is there to take ownership. */
export type OwnedOrg = { id: string; name: string; hasAdmin: boolean };

/** An invitation cancelled because its organization's Owner is leaving. */
type CancelledInvitation = {
  id: string;
  organizationId: string;
  email: string;
  role: string | null;
};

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
    .select({
      id: member.organizationId,
      total: count(),
      admins:
        sql<number>`count(*) filter (where ${member.role} = 'admin')`.mapWith(
          Number
        ),
    })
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
  const shared = new Map(
    others.filter((row) => row.total > 0).map((row) => [row.id, row.admins])
  );
  return owned
    .filter((row) => shared.has(row.id))
    .map(({ id, name }) => ({
      id,
      name,
      hasAdmin: (shared.get(id) ?? 0) > 0,
    }));
}

/**
 * Cancels the open invitations of every organization the user owns that no
 * other active Owner keeps, so nobody joins one after its last Owner is
 * deactivated. Returns the ones it cancelled.
 */
export async function cancelOwnedOrgInvitations(
  tx: Tx,
  userId: string
): Promise<CancelledInvitation[]> {
  // Locked first, in id order, so an ownership accept landing meanwhile is
  // waited for and two deactivations take the rows the same way.
  const rows = await tx
    .select({ id: member.organizationId, role: member.role })
    .from(member)
    .where(eq(member.userId, userId))
    .orderBy(member.id)
    .for("update");
  const owned = rows
    .filter((row) => includesOwner(row.role))
    .map((row) => row.id);
  if (owned.length === 0) {
    return [];
  }
  const coOwners = await tx
    .select({ id: member.organizationId, role: member.role })
    .from(member)
    .innerJoin(users, eq(users.id, member.userId))
    .where(
      and(
        inArray(member.organizationId, owned),
        ne(member.userId, userId),
        like(member.role, "%owner%"),
        isNull(users.deactivatedAt)
      )
    );
  const kept = new Set(
    coOwners.filter((row) => includesOwner(row.role)).map((row) => row.id)
  );
  const orphaned = owned.filter((id) => !kept.has(id));
  if (orphaned.length === 0) {
    return [];
  }
  return await tx
    .update(invitation)
    .set({ status: "canceled" })
    .where(
      and(
        inArray(invitation.organizationId, orphaned),
        eq(invitation.status, "pending")
      )
    )
    .returning({
      id: invitation.id,
      organizationId: invitation.organizationId,
      email: invitation.email,
      role: invitation.role,
    });
}

/** One audit event per cancelled invitation, scoped to its organization. */
export function invitationCancelledEvents(
  cancelled: CancelledInvitation[],
  actor: AuditActor,
  correlationId: string
): RecordAuditEventArgs[] {
  return cancelled.map((invite) => ({
    actor: { ...actor, organizationId: invite.organizationId },
    action: AUDIT_ACTIONS.memberInvitationCancelled,
    resourceType: AUDIT_RESOURCE_TYPES.invitation,
    resourceId: invite.id,
    correlationId,
    before: { email: invite.email, role: invite.role },
    metadata: { reason: "owner_deactivated" },
  }));
}

/** "A", "A and B", "A, B and C". */
const namesOf = (orgs: OwnedOrg[]): string => {
  const names = orgs.map((org) => org.name);
  const last = names.pop();
  return names.length > 0 ? `${names.join(", ")} and ${last}` : (last ?? "");
};

/** How to hand over: ownership goes only to an Admin, so one may be needed first. */
function handOverOf(orgs: OwnedOrg[]): string {
  const withoutAdmin = orgs.filter((org) => !org.hasAdmin);
  if (orgs.length === 1) {
    const first =
      withoutAdmin.length > 0
        ? "Make someone there an Admin and transfer ownership to them"
        : "Transfer ownership to an Admin";
    return `${first} (they accept by email), or delete the organization (withdraw its funds first), then deactivate your account.`;
  }
  const steps =
    "Transfer ownership of each to an Admin (they accept by email), or delete it (withdraw its funds first), then deactivate your account.";
  if (withoutAdmin.length === 0) {
    return steps;
  }
  // The Admin step only matters for an organization being transferred.
  let lacking = `${namesOf(withoutAdmin)} have no Admin yet: to transfer one of them`;
  if (withoutAdmin.length === orgs.length) {
    lacking = `${orgs.length === 2 ? "Neither" : "None of them"} has an Admin yet: to transfer one of them`;
  } else if (withoutAdmin.length === 1) {
    lacking = `${namesOf(withoutAdmin)} has no Admin yet: to transfer it`;
  }
  return `${lacking}, make someone there an Admin first. ${steps}`;
}

/** Why the Owner cannot deactivate, naming the organizations. */
export function ownerMustTransferMessage(orgs: OwnedOrg[]): string {
  return `You are the Owner of ${namesOf(orgs)}. ${handOverOf(orgs)}`;
}

/**
 * Inside the deactivation transaction: cancels the open invitations of owned
 * organizations first, so a wallet accept either loses its claim here or is
 * counted below; then the locked Owner check, as an ownership accept may have
 * landed meanwhile. Returns both: the organizations that block, and the
 * invitations cancelled (rolled back with the transaction if it is refused).
 */
export async function ownedOrgsBlockingDeactivation(
  tx: Tx,
  userId: string
): Promise<{ blocking: OwnedOrg[]; cancelled: CancelledInvitation[] }> {
  const cancelled = await cancelOwnedOrgInvitations(tx, userId);
  const blocking = await ownedOrgsWithOthers(tx, userId, true);
  return { blocking, cancelled };
}
