import "server-only";

import { createHmac } from "node:crypto";
import { and, desc, eq, gt, inArray, isNull } from "drizzle-orm";
import { hashSessionToken } from "@/lib/auth-session-token-hash";
import { db } from "@/lib/db";
import { isUniqueViolation } from "@/lib/db/errors";
import {
  type AcceptedRest,
  member,
  organization,
  organizationDeleteRequest,
  ownershipTransferRequest,
  securityAuditLog,
  users,
} from "@/lib/db/schema";
import type { Tx } from "@/lib/db/tx";
import {
  HALTED_BY_DELETE,
  releaseAnyDeleteHalt,
  tripOrgCircuitBreaker,
} from "@/lib/execute/org-circuit-breaker";
import { deliverableAddress } from "@/lib/notifications/deliverable-address";
import type { DeletionState } from "@/lib/org/delete-request-types";
import { requestHours, waitMs } from "@/lib/org/delete-settings";
import { personLabel } from "@/lib/org/person-label";
import { OrgRoles } from "@/lib/organization/role-label";
import {
  AUDIT_ACTIONS,
  AUDIT_RESOURCE_TYPES,
} from "@/lib/security/audit-actions";
import { alertHighRiskAudit } from "@/lib/security/audit-alerts";
import { type AuditActor, recordAuditEvent } from "@/lib/security/audit-log";
import { generateId } from "@/lib/utils/id";

// An address that was replaced this recently is told as well.
const OLD_ADDRESS_HOURS = 7 * 24;
// After a transfer, the new Owner cannot start a delete for this long.
const AFTER_TRANSFER_HOURS = 7 * 24;
// Still trying this long after the first try, then it is given up.
const GIVE_UP_HOURS = 7 * 24;

export type DeleteRequest = typeof organizationDeleteRequest.$inferSelect;

const isOpen = (id: string) =>
  and(
    eq(organizationDeleteRequest.id, id),
    eq(organizationDeleteRequest.status, "open")
  );

/** When a request that keeps failing ends; null before its first try. */
export const givesUpAt = (request: DeleteRequest): Date | null =>
  request.firstTriedAt
    ? new Date(request.firstTriedAt.getTime() + requestHours(GIVE_UP_HOURS))
    : null;

export const deleteState = (open: DeleteRequest): DeletionState => ({
  deleteAfter: open.deleteAfter.toISOString(),
  isRunning: open.haltedAt !== null,
  triesUntil: givesUpAt(open)?.toISOString() ?? null,
});

/** The organization's open request, or null. */
export async function openDeleteRequest(
  organizationId: string,
  executor: typeof db | Tx = db
): Promise<DeleteRequest | null> {
  const [row] = await executor
    .select()
    .from(organizationDeleteRequest)
    .where(
      and(
        eq(organizationDeleteRequest.organizationId, organizationId),
        eq(organizationDeleteRequest.status, "open")
      )
    )
    .limit(1);
  return row ?? null;
}

/** Whether this person asked for a delete that is still open. */
export async function hasOpenDeleteRequest(
  userId: string,
  executor: typeof db | Tx = db
): Promise<boolean> {
  const [row] = await executor
    .select({ id: organizationDeleteRequest.id })
    .from(organizationDeleteRequest)
    .where(
      and(
        eq(organizationDeleteRequest.requestedBy, userId),
        eq(organizationDeleteRequest.status, "open")
      )
    )
    .limit(1);
  return row !== undefined;
}

/** From when on a new Owner may start a delete; null when they may now. */
export async function lockedByTransferUntil(
  organizationId: string
): Promise<Date | null> {
  const lockMs = requestHours(AFTER_TRANSFER_HOURS);
  const [row] = await db
    .select({ at: securityAuditLog.createdAt })
    .from(securityAuditLog)
    .where(
      and(
        eq(securityAuditLog.organizationId, organizationId),
        eq(securityAuditLog.action, AUDIT_ACTIONS.orgOwnershipTransferred),
        gt(securityAuditLog.createdAt, new Date(Date.now() - lockMs))
      )
    )
    .orderBy(desc(securityAuditLog.createdAt))
    .limit(1);
  return row ? new Date(row.at.getTime() + lockMs) : null;
}

/** Whether support has blocked deletes of this organization. */
export async function isDeleteBlocked(
  organizationId: string
): Promise<boolean> {
  const [row] = await db
    .select({ at: organization.deleteBlockedAt })
    .from(organization)
    .where(eq(organization.id, organizationId))
    .limit(1);
  return Boolean(row?.at);
}

/** Addresses this person had until recently, as the audit log keeps them. */
async function recentAddresses(tx: Tx, userId: string): Promise<string[]> {
  const rows = await tx
    .select({ diff: securityAuditLog.diff })
    .from(securityAuditLog)
    .where(
      and(
        eq(securityAuditLog.resourceId, userId),
        eq(securityAuditLog.resourceType, AUDIT_RESOURCE_TYPES.user),
        inArray(securityAuditLog.action, [
          AUDIT_ACTIONS.emailChanged,
          AUDIT_ACTIONS.stepUpEmailAdded,
          AUDIT_ACTIONS.stepUpEmailRemoved,
        ]),
        gt(
          securityAuditLog.createdAt,
          new Date(Date.now() - requestHours(OLD_ADDRESS_HOURS))
        )
      )
    );
  // Each change is stored as "what it was" (lhs) and "what it became" (rhs).
  return rows.flatMap(({ diff }) =>
    (Array.isArray(diff) ? diff : []).flatMap(({ lhs }: { lhs?: unknown }) =>
      typeof lhs === "string" ? lhs : []
    )
  );
}

export type StartRefusal =
  | "NOT_OWNER"
  | "NO_ADDRESS"
  | "ALREADY_ASKED"
  | "BLOCKED_BY_SUPPORT";

/**
 * For the link in the emails that cancels this request, and nothing else. It
 * is made again for every email; only its hash is stored.
 */
export function cancelToken(id: string): string {
  const secret = process.env.BETTER_AUTH_SECRET;
  if (!secret) {
    throw new Error("BETTER_AUTH_SECRET is not set");
  }
  return createHmac("sha256", secret)
    .update(`organization-delete-cancel:${id}`)
    .digest("base64url");
}

/**
 * The token for the next email. The stored hash is renewed when the server's
 * secret has changed since, so the newest email always has a working link.
 */
export async function currentCancelToken({
  id,
  cancelTokenHash,
}: DeleteRequest): Promise<string> {
  const token = cancelToken(id);
  const hash = hashSessionToken(token);
  if (hash !== cancelTokenHash) {
    await db
      .update(organizationDeleteRequest)
      .set({ cancelTokenHash: hash })
      .where(eq(organizationDeleteRequest.id, id));
  }
  return token;
}

/** Writes the request down. It counts only once the first email went out. */
export async function saveDeleteRequest(params: {
  organizationId: string;
  user: { id: string; email: string | null };
  accepted: AcceptedRest[];
  metadata: Record<string, unknown>;
}): Promise<DeleteRequest | StartRefusal> {
  const { organizationId, user, accepted, metadata } = params;
  const id = generateId();
  try {
    return await db.transaction(async (tx) => {
      // Locked, so a transfer or a new email address comes before or after.
      const [owner] = await tx
        .select({
          role: member.role,
          email: users.email,
          emailVerified: users.emailVerified,
          stepUpEmail: users.stepUpEmail,
          name: users.name,
        })
        .from(member)
        .innerJoin(users, eq(users.id, member.userId))
        .where(
          and(
            eq(member.organizationId, organizationId),
            eq(member.userId, user.id),
            isNull(users.deactivatedAt)
          )
        )
        .for("no key update", { of: [member, users] });
      if (owner?.role !== OrgRoles.OWNER) {
        return "NOT_OWNER";
      }
      const [org] = await tx
        .select({
          name: organization.name,
          blockedAt: organization.deleteBlockedAt,
        })
        .from(organization)
        .where(
          and(
            eq(organization.id, organizationId),
            isNull(organization.deactivatedAt)
          )
        )
        .for("no key update");
      if (!org) {
        return "NOT_OWNER";
      }
      if (org.blockedAt) {
        return "BLOCKED_BY_SUPPORT";
      }
      const address = deliverableAddress(owner);
      if (!address) {
        return "NO_ADDRESS";
      }
      // An offer to somebody else could not be accepted any more.
      await tx
        .delete(ownershipTransferRequest)
        .where(eq(ownershipTransferRequest.organizationId, organizationId));
      const [request] = await tx
        .insert(organizationDeleteRequest)
        .values({
          id,
          organizationId,
          requestedBy: user.id,
          requesterName: personLabel(owner),
          emails: [
            ...new Set([address, ...(await recentAddresses(tx, user.id))]),
          ],
          accepted,
          cancelTokenHash: hashSessionToken(cancelToken(id)),
          deleteAfter: new Date(Date.now() + waitMs()),
        })
        .returning();
      await recordAuditEvent({
        actor: {
          userId: user.id,
          organizationId,
          authMethod: "session",
          actorLabel: user.email,
          organizationLabel: org.name,
        },
        action: AUDIT_ACTIONS.orgDeleteRequested,
        resourceType: AUDIT_RESOURCE_TYPES.organization,
        resourceId: organizationId,
        metadata: {
          ...metadata,
          deleteAfter: request.deleteAfter.toISOString(),
        },
        executor: tx,
      });
      return request;
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      return "ALREADY_ASKED";
    }
    throw error;
  }
}

/**
 * Stops the organization for a try and stores that with the request, together
 * and only while it is open: a crash or a cancel leaves no stop behind.
 */
export async function stopForDelete(
  organizationId: string,
  requestId: string | undefined
): Promise<{ haltedAt: Date; startedAt: Date } | null> {
  return await db.transaction(async (tx) => {
    // The organization first, as every other path locks the two.
    await lockOrganization(tx, organizationId);
    if (requestId) {
      const [open] = await tx
        .select({ id: organizationDeleteRequest.id })
        .from(organizationDeleteRequest)
        .where(isOpen(requestId))
        .for("update");
      if (!open) {
        return null;
      }
    }
    const { haltedAt } = await tripOrgCircuitBreaker({
      organizationId,
      reason: "The organization is being deleted",
      byWorkflowId: HALTED_BY_DELETE,
      tx,
    });
    const startedAt = new Date();
    if (requestId) {
      await tx
        .update(organizationDeleteRequest)
        .set({ haltedAt, haltStartedAt: startedAt })
        .where(isOpen(requestId));
    }
    return { haltedAt, startedAt };
  });
}

const lockOrganization = async (tx: Tx, id: string): Promise<void> => {
  await tx
    .select({ id: organization.id })
    .from(organization)
    .where(eq(organization.id, id))
    .for("update");
};

/** The first email went out: from now on the wait counts. */
export async function startWait(id: string): Promise<DeleteRequest | null> {
  const now = new Date();
  const [row] = await db
    .update(organizationDeleteRequest)
    .set({ toldAt: now, deleteAfter: new Date(now.getTime() + waitMs()) })
    .where(isOpen(id))
    .returning();
  return row ?? null;
}

type End = {
  status: "cancelled" | "given_up" | "ended";
  actor: Omit<AuditActor, "organizationId">;
  metadata?: Record<string, unknown>;
};

const END_ACTIONS = {
  cancelled: AUDIT_ACTIONS.orgDeleteCancelled,
  given_up: AUDIT_ACTIONS.orgDeleteGivenUp,
  ended: AUDIT_ACTIONS.orgDeleteEnded,
} as const;

/**
 * Ends an open request without a delete, and takes off the stop a try had set.
 * Null when it was not open any more: a delete that is finishing holds the
 * same row, so one of the two wins.
 */
export async function endDeleteRequest(
  id: string,
  { status, actor, metadata }: End
): Promise<DeleteRequest | null> {
  const ended = await db.transaction(async (tx) => {
    const [found] = await tx
      .select({ organizationId: organizationDeleteRequest.organizationId })
      .from(organizationDeleteRequest)
      .where(eq(organizationDeleteRequest.id, id));
    if (!found) {
      return null;
    }
    // The organization first, as every other path locks the two.
    await lockOrganization(tx, found.organizationId);
    const [row] = await tx
      .update(organizationDeleteRequest)
      .set({ status, endedAt: new Date() })
      .where(isOpen(id))
      .returning();
    if (!row) {
      return null;
    }
    const { organizationId } = row;
    await recordAuditEvent({
      actor: { ...actor, organizationId },
      action: END_ACTIONS[status],
      resourceType: AUDIT_RESOURCE_TYPES.organization,
      resourceId: organizationId,
      metadata,
      executor: tx,
    });
    return row;
  });
  if (ended) {
    await releaseAnyDeleteHalt(ended.organizationId);
  }
  return ended;
}

/** The request a link in an email belongs to, whatever became of it. */
export async function deleteRequestByToken(token: string): Promise<{
  request: DeleteRequest;
  organizationName: string;
  isDeleted: boolean;
} | null> {
  const [row] = await db
    .select({
      request: organizationDeleteRequest,
      organizationName: organization.name,
      deletedAt: organization.deletedAt,
    })
    .from(organizationDeleteRequest)
    .innerJoin(
      organization,
      eq(organization.id, organizationDeleteRequest.organizationId)
    )
    .where(
      eq(organizationDeleteRequest.cancelTokenHash, hashSessionToken(token))
    )
    .limit(1);
  return row ? { ...row, isDeleted: row.deletedAt !== null } : null;
}

/** Tells the people who watch over such things, after the commit. */
export function alertDeleteRequested(
  organizationId: string,
  user: { id: string; email: string | null }
): void {
  alertHighRiskAudit({
    action: AUDIT_ACTIONS.orgDeleteRequested,
    actorUserId: user.id,
    actorLabel: user.email,
    organizationId,
    resourceType: AUDIT_RESOURCE_TYPES.organization,
    resourceId: organizationId,
  });
}

/** Support sets or lifts the block; false when there is no such organization. */
export async function setDeleteBlock(
  organizationId: string,
  blocked: boolean
): Promise<boolean> {
  const rows = await db
    .update(organization)
    .set({ deleteBlockedAt: blocked ? new Date() : null })
    .where(eq(organization.id, organizationId))
    .returning({ id: organization.id });
  return rows.length > 0;
}

/**
 * In the delete's last transaction: takes the request, or says no when it was
 * cancelled meanwhile. After this the two triggers let the members go.
 */
export async function completeDeleteRequest(
  tx: Tx,
  id: string
): Promise<boolean> {
  const rows = await tx
    .update(organizationDeleteRequest)
    .set({ status: "deleted", endedAt: new Date() })
    .where(isOpen(id))
    .returning({ id: organizationDeleteRequest.id });
  return rows.length > 0;
}
