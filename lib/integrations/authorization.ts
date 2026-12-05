import "server-only";

import { and, eq, inArray, isNotNull } from "drizzle-orm";
import { db } from "@/lib/db";
import {
  type IntegrationVisibility,
  integrationGrants,
  integrations,
  users,
} from "@/lib/db/schema";

/**
 * The identity whose grants gate credential use for a given execution.
 *
 * The ORG principal (`organizationId` set) is the workflow's owning
 * organization itself. The org owns workflows, so every execution gate and
 * the runtime credential fetch authorize as the org - a workflow uses its
 * org's organization-visibility integrations regardless of who created it or
 * who triggered the run. Private integrations and per-user specific_members
 * grants do NOT resolve for the org principal.
 */
export type IntegrationPrincipal = {
  organizationId: string | null;
};

/** Minimal integration shape needed to make an authorization decision. */
export type IntegrationAuthRow = {
  id: string;
  createdBy: string;
  organizationId: string | null;
  visibility: IntegrationVisibility;
};

type AuthContext = {
  /** Owner of the integration is deactivated - credentials are frozen. */
  isOwnerDeactivated: boolean;
};

/**
 * Whether an integration's creator has been deactivated, which freezes the
 * credentials they added for everyone.
 *
 * The runtime gets this through `filterUnauthorizedIntegrationIds`, which
 * authorizes as the owning organization. Editor-facing routes cannot use that
 * principal - it deliberately refuses a private or specific_members
 * integration, which is exactly what a person configuring their own
 * connection has - but they must still honour the freeze, because a
 * deactivation is an offboarding or a compromise and it has to stop the
 * credential being used from anywhere, not only from a run.
 */
export async function isIntegrationCreatorDeactivated(
  createdBy: string
): Promise<boolean> {
  if (!createdBy) {
    return false;
  }
  const rows = await db
    .select({ id: users.id })
    .from(users)
    .where(and(inArray(users.id, [createdBy]), isNotNull(users.deactivatedAt)));
  return rows.length > 0;
}

function belongsToOrg(
  integration: IntegrationAuthRow,
  organizationId: string | null
): boolean {
  return (
    integration.organizationId !== null &&
    integration.organizationId === organizationId
  );
}

/**
 * Pure authorization decision for a single (integration, principal) pair.
 * No I/O - the caller resolves the AuthContext via batched queries. Kept pure
 * so the rule table is unit-testable without a database.
 */
export function isIntegrationUsable(
  integration: IntegrationAuthRow,
  principal: IntegrationPrincipal,
  ctx: AuthContext
): boolean {
  // A deactivated creator's credentials are frozen for everyone. Deactivation
  // (compromise/offboard) must freeze them even though the org owns the
  // workflows that reference them.
  if (ctx.isOwnerDeactivated) {
    return false;
  }

  switch (integration.visibility) {
    case "organization":
      return belongsToOrg(integration, principal.organizationId);
    case "specific_members":
      // Per-user grants do not resolve for the org principal.
      return false;
    default:
      // "private" - personal credentials never resolve for the org principal.
      return false;
  }
}

type IntegrationDecision = { id: string; usable: boolean };

// One decision per integration that exists; ids with no row are not listed.
async function decideIntegrations(
  integrationIds: string[],
  principal: IntegrationPrincipal
): Promise<IntegrationDecision[]> {
  if (integrationIds.length === 0) {
    return [];
  }

  const rows = await db
    .select({
      id: integrations.id,
      createdBy: integrations.createdBy,
      organizationId: integrations.organizationId,
      visibility: integrations.visibility,
    })
    .from(integrations)
    .where(inArray(integrations.id, integrationIds));

  if (rows.length === 0) {
    return [];
  }

  const creatorIds = [...new Set(rows.map((row) => row.createdBy))];
  const deactivatedOwners = new Set<string>();
  const deactivatedRows = await db
    .select({ id: users.id })
    .from(users)
    .where(and(inArray(users.id, creatorIds), isNotNull(users.deactivatedAt)));
  for (const user of deactivatedRows) {
    deactivatedOwners.add(user.id);
  }

  return rows.map((row) => ({
    id: row.id,
    usable: isIntegrationUsable(row, principal, {
      isOwnerDeactivated: deactivatedOwners.has(row.createdBy),
    }),
  }));
}

/**
 * Given a set of integration ids and the executing principal, return the
 * subset the principal is NOT authorized to use.
 *
 * Non-existent ids (e.g. deleted integrations) are treated as authorized -
 * stale references must stay savable and must not leak existence. Owner
 * deactivation is batched into a single query to avoid N+1.
 */
export async function filterUnauthorizedIntegrationIds(
  integrationIds: string[],
  principal: IntegrationPrincipal
): Promise<string[]> {
  const decisions = await decideIntegrations(integrationIds, principal);
  return decisions.filter((d) => !d.usable).map((d) => d.id);
}

/**
 * The subset of the ids that exist and the principal may use. Unlike the
 * filter above, an id with no row is left out: an import keeps a connection
 * only when it is really the organization's.
 */
export async function filterUsableIntegrationIds(
  integrationIds: string[],
  principal: IntegrationPrincipal
): Promise<Set<string>> {
  const decisions = await decideIntegrations(integrationIds, principal);
  return new Set(decisions.filter((d) => d.usable).map((d) => d.id));
}

/** Who is calling a user-facing integration route. */
export type IntegrationCaller = {
  userId?: string | null;
  organizationId?: string | null;
};

/**
 * Pure visibility decision for a caller. A user sees what they created, a
 * specific_members integration they hold a grant for, and any organization
 * integration of their org. A caller without a user acts as the org principal.
 */
export function isIntegrationVisibleToCaller(
  integration: IntegrationAuthRow,
  caller: IntegrationCaller,
  hasGrant: boolean
): boolean {
  const userId = caller.userId || null;
  if (userId && integration.createdBy === userId) {
    return true;
  }
  const sameOrg = belongsToOrg(integration, caller.organizationId ?? null);
  switch (integration.visibility) {
    case "organization":
      return sameOrg;
    case "specific_members":
      return Boolean(userId) && sameOrg && hasGrant;
    default:
      return false;
  }
}

/**
 * Returns the subset of the given integration ids the caller may see. Ids that
 * do not exist are omitted.
 */
export async function filterVisibleIntegrationIds(
  integrationIds: string[],
  caller: IntegrationCaller
): Promise<Set<string>> {
  if (integrationIds.length === 0) {
    return new Set();
  }
  const rows = await db
    .select({
      id: integrations.id,
      createdBy: integrations.createdBy,
      organizationId: integrations.organizationId,
      visibility: integrations.visibility,
    })
    .from(integrations)
    .where(inArray(integrations.id, integrationIds));

  const userId = caller.userId || null;
  const granted = new Set<string>();
  const needsGrantCheck = rows
    .filter((row) => row.visibility === "specific_members")
    .map((row) => row.id);
  if (userId && needsGrantCheck.length > 0) {
    const grants = await db
      .select({ integrationId: integrationGrants.integrationId })
      .from(integrationGrants)
      .where(
        and(
          eq(integrationGrants.userId, userId),
          inArray(integrationGrants.integrationId, needsGrantCheck)
        )
      );
    for (const grant of grants) {
      granted.add(grant.integrationId);
    }
  }

  const visible = new Set<string>();
  for (const row of rows) {
    if (isIntegrationVisibleToCaller(row, caller, granted.has(row.id))) {
      visible.add(row.id);
    }
  }
  return visible;
}

/** Whether the caller may see a single integration. */
export async function canCallerSeeIntegration(
  integrationId: string,
  caller: IntegrationCaller
): Promise<boolean> {
  const visible = await filterVisibleIntegrationIds([integrationId], caller);
  return visible.has(integrationId);
}
