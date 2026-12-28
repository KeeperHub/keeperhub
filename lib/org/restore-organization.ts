import "server-only";

import { and, desc, eq, inArray, isNull, ne } from "drizzle-orm";
import { db } from "@/lib/db";
import {
  member,
  organization,
  securityAuditLog,
  users,
  workflows,
} from "@/lib/db/schema";
import { HALTED_BY_DELETE } from "@/lib/execute/org-circuit-breaker";
import { sendRestoredNotice } from "@/lib/org/delete-notices";
import { type DeletedMember, restorableUntil } from "@/lib/org/deleted-record";
import { OrgRoles } from "@/lib/organization/role-label";
import {
  AUDIT_ACTIONS,
  AUDIT_RESOURCE_TYPES,
} from "@/lib/security/audit-actions";
import { alertHighRiskAudit } from "@/lib/security/audit-alerts";
import { recordAuditEvent } from "@/lib/security/audit-log";
import { generateId } from "@/lib/utils/id";

export type RestoreRefusal =
  | "not_found"
  | "not_deleted"
  | "too_late"
  | "no_record"
  | "owner_closed";

type NamedWorkflow = { id: string; name: string };

export type RestoreResult =
  | { ok: false; refusal: RestoreRefusal }
  | {
      ok: true;
      slug: string;
      members: number;
      membersMissing: number;
      /** What was on before the delete, for the Owner to switch on again. */
      workflowsOn: NamedWorkflow[];
      workflowsListed: NamedWorkflow[];
    };

/**
 * Brings a deleted organization back with its members and roles. Its workflows
 * stay off and it stays halted until the Owner changes that; API keys and
 * agent connections do not come back.
 */
export async function restoreOrganization(
  organizationId: string,
  metadata: Record<string, unknown>
): Promise<RestoreResult> {
  let owners: string[] = [];
  const result = await db.transaction(async (tx): Promise<RestoreResult> => {
    const [org] = await tx
      .select({
        name: organization.name,
        deletedAt: organization.deletedAt,
        erasedAt: organization.erasedAt,
        haltedBy: organization.haltedBy,
      })
      .from(organization)
      .where(eq(organization.id, organizationId))
      .for("update");
    if (!org) {
      return { ok: false, refusal: "not_found" };
    }
    if (!org.deletedAt) {
      return { ok: false, refusal: "not_deleted" };
    }
    // Erasing starts at this time, so the two never overlap.
    if (org.erasedAt || new Date() >= restorableUntil(org.deletedAt)) {
      return { ok: false, refusal: "too_late" };
    }
    const [entry] = await tx
      .select({ metadata: securityAuditLog.metadata })
      .from(securityAuditLog)
      .where(
        and(
          eq(securityAuditLog.organizationId, organizationId),
          eq(securityAuditLog.action, AUDIT_ACTIONS.orgDeleted)
        )
      )
      .orderBy(desc(securityAuditLog.createdAt))
      .limit(1);
    const record = entry?.metadata as
      | {
          slug?: string;
          members?: DeletedMember[];
          workflowsOn?: string[];
          workflowsListed?: string[];
        }
      | undefined;
    if (!(record?.slug && record.members?.length)) {
      return { ok: false, refusal: "no_record" };
    }

    const active = await tx
      .select({ id: users.id })
      .from(users)
      .where(
        and(
          inArray(
            users.id,
            record.members.map(({ userId }) => userId)
          ),
          isNull(users.deactivatedAt)
        )
      )
      .for("key share");
    const activeIds = new Set(active.map(({ id }) => id));
    const back = record.members.filter(({ userId }) => activeIds.has(userId));
    if (!back.some(({ role }) => role === OrgRoles.OWNER)) {
      return { ok: false, refusal: "owner_closed" };
    }
    owners = back
      .filter(({ role }) => role === OrgRoles.OWNER)
      .map(({ userId }) => userId);
    const now = new Date();
    await tx.insert(member).values(
      back.map((one) => ({
        id: generateId(),
        organizationId,
        userId: one.userId,
        role: one.role,
        mcpMaxScope: one.mcpMaxScope,
        createdAt: now,
      }))
    );

    const [taken] = await tx
      .select({ id: organization.id })
      .from(organization)
      .where(
        and(
          eq(organization.slug, record.slug),
          ne(organization.id, organizationId)
        )
      )
      .limit(1);
    const slug = taken ? `${record.slug}-${generateId()}` : record.slug;
    await tx
      .update(organization)
      .set({
        deletedAt: null,
        deactivatedAt: null,
        slug,
        // The stop is no longer the delete's, so a later one leaves it on.
        // One that somebody else set keeps its reason.
        ...(org.haltedBy === HALTED_BY_DELETE
          ? { haltedBy: null, haltedReason: "Restored by KeeperHub" }
          : {}),
      })
      .where(eq(organization.id, organizationId));
    await recordAuditEvent({
      actor: {
        userId: null,
        organizationId,
        authMethod: "kh-admin",
        actorLabel: "KeeperHub admin",
        organizationLabel: org.name,
      },
      action: AUDIT_ACTIONS.orgRestored,
      resourceType: AUDIT_RESOURCE_TYPES.organization,
      resourceId: organizationId,
      metadata: { ...metadata, slug, members: back.length },
      executor: tx,
    });
    const { workflowsOn = [], workflowsListed = [] } = record;
    const named = await tx
      .select({ id: workflows.id, name: workflows.name })
      .from(workflows)
      .where(inArray(workflows.id, [...workflowsOn, ...workflowsListed]));
    return {
      ok: true,
      slug,
      members: back.length,
      membersMissing: record.members.length - back.length,
      workflowsOn: named.filter(({ id }) => workflowsOn.includes(id)),
      workflowsListed: named.filter(({ id }) => workflowsListed.includes(id)),
    };
  });
  if (result.ok) {
    alertHighRiskAudit({
      action: AUDIT_ACTIONS.orgRestored,
      actorUserId: null,
      actorLabel: "KeeperHub admin",
      organizationId,
      resourceType: AUDIT_RESOURCE_TYPES.organization,
      resourceId: organizationId,
    });
    await sendRestoredNotice(organizationId, owners);
  }
  return result;
}
