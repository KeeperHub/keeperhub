import { and, eq, isNull } from "drizzle-orm";
import { db } from "@/lib/db";
import { member, organization, users } from "@/lib/db/schema";
import { isViewerRole, type OrgRole } from "@/lib/organization/role-label";

export type { OrgRole } from "@/lib/organization/role-label";

/**
 * The caller's role in an organization, or null if they are not a member or
 * their account or the organization is deactivated.
 */
export async function getOrgRole(
  userId: string,
  organizationId: string
): Promise<OrgRole | null> {
  const [row] = await db
    .select({ role: member.role })
    .from(member)
    .innerJoin(users, eq(member.userId, users.id))
    .innerJoin(organization, eq(member.organizationId, organization.id))
    .where(
      and(
        eq(member.userId, userId),
        eq(member.organizationId, organizationId),
        isNull(users.deactivatedAt),
        isNull(organization.deactivatedAt)
      )
    )
    .limit(1);
  if (!row) {
    return null;
  }
  return row.role as OrgRole;
}

/** True when the organization exists and has not been deactivated. */
export async function isOrgActive(organizationId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: organization.id })
    .from(organization)
    .where(
      and(
        eq(organization.id, organizationId),
        isNull(organization.deactivatedAt)
      )
    )
    .limit(1);
  return row !== undefined;
}

/** True when the user is a viewer in the organization (read-only there). */
export async function isOrgViewer(
  userId: string,
  organizationId: string | null | undefined
): Promise<boolean> {
  if (!organizationId) {
    return false;
  }
  return isViewerRole(await getOrgRole(userId, organizationId));
}

/** Owners and admins can see audit trails / history. Members cannot (yet). */
export async function isOrgAdmin(
  userId: string,
  organizationId: string
): Promise<boolean> {
  const role = await getOrgRole(userId, organizationId);
  return role === "owner" || role === "admin";
}
