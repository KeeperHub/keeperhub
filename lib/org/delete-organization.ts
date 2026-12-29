import "server-only";

import { and, eq, isNotNull, isNull } from "drizzle-orm";
import { ENDED_SUBSCRIPTION_STATUSES } from "@/lib/billing/constants";
import { isBillingEnabled } from "@/lib/billing/feature-flag";
import { getBillingProvider } from "@/lib/billing/providers";
import { db } from "@/lib/db";
import { isForeignKeyViolation } from "@/lib/db/errors";
import {
  directExecutions,
  executionDebt,
  gasSponsorshipDelegations,
  invitation,
  mcpOauthAuthCodes,
  mcpOauthRefreshTokens,
  member,
  organization,
  organizationSpendCaps,
  organizationSubscriptions,
  organizationWallets,
  overageBillingRecords,
  paygPayments,
  safeWallets,
  securityAuditLog,
  sessions,
  tempoHeldPayments,
  users,
  workflowExecutions,
  workflows,
} from "@/lib/db/schema";
import {
  idempotencyRecords,
  orgValueReservations,
} from "@/lib/db/schema-extensions";
import type { Tx } from "@/lib/db/tx";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import { OrgRoles } from "@/lib/organization/role-label";
import {
  AUDIT_ACTIONS,
  AUDIT_RESOURCE_TYPES,
} from "@/lib/security/audit-actions";
import { recordAuditEvent } from "@/lib/security/audit-log";

export type DeleteRefusal =
  | "NOT_OWNER"
  | "HAS_MEMBERS"
  | "HAS_RECORDS"
  | "HAS_WALLET"
  | "HAS_PLAN"
  | "PLAN_UNREADABLE"
  | "PLAN_CHANGED";

// Rows that must outlive the organization; any one of them refuses.
const RECORD_TABLES = [
  securityAuditLog,
  workflowExecutions,
  directExecutions,
  idempotencyRecords,
  organizationSpendCaps,
  orgValueReservations,
  paygPayments,
  executionDebt,
  overageBillingRecords,
  tempoHeldPayments,
  gasSponsorshipDelegations,
] as const;

// Deleting the organization would delete the wallet's addresses with it.
const WALLET_TABLES = [organizationWallets, safeWallets] as const;

type Tables = readonly (
  | (typeof RECORD_TABLES)[number]
  | (typeof WALLET_TABLES)[number]
)[];

async function anyRow(
  executor: typeof db | Tx,
  tables: Tables,
  organizationId: string
): Promise<boolean> {
  for (const table of tables) {
    const rows = await executor
      .select({ organizationId: table.organizationId })
      .from(table)
      .where(eq(table.organizationId, organizationId))
      .limit(1);
    if (rows.length > 0) {
      return true;
    }
  }
  return false;
}

// Older runs name their organization only through the workflow.
async function hasOlderRun(
  executor: typeof db | Tx,
  organizationId: string
): Promise<boolean> {
  const rows = await executor
    .select({ id: workflowExecutions.id })
    .from(workflowExecutions)
    .innerJoin(workflows, eq(workflows.id, workflowExecutions.workflowId))
    .where(eq(workflows.organizationId, organizationId))
    .limit(1);
  return rows.length > 0;
}

// A payment customer without a subscription: a plan may be being bought.
async function hasOpenCheckout(
  executor: typeof db | Tx,
  organizationId: string
): Promise<boolean> {
  const rows = await executor
    .select({ id: organizationSubscriptions.id })
    .from(organizationSubscriptions)
    .where(
      and(
        eq(organizationSubscriptions.organizationId, organizationId),
        isNotNull(organizationSubscriptions.providerCustomerId),
        isNull(organizationSubscriptions.providerSubscriptionId)
      )
    )
    .limit(1);
  return rows.length > 0;
}

async function contentRefusal(
  executor: typeof db | Tx,
  organizationId: string
): Promise<DeleteRefusal | null> {
  if (
    (await anyRow(executor, RECORD_TABLES, organizationId)) ||
    (await hasOlderRun(executor, organizationId)) ||
    (await hasOpenCheckout(executor, organizationId))
  ) {
    return "HAS_RECORDS";
  }
  if (await anyRow(executor, WALLET_TABLES, organizationId)) {
    return "HAS_WALLET";
  }
  return null;
}

type PlanCheck =
  | { refusal: DeleteRefusal }
  // The ended subscription asked about; null when there never was one.
  | { refusal: null; subscriptionId: string | null };

/**
 * A subscription has ended only when our record and the payment provider both
 * say so. The plan's name says nothing: it can read Free while one is open.
 */
async function checkPlan(organizationId: string): Promise<PlanCheck> {
  if (!isBillingEnabled()) {
    return { refusal: null, subscriptionId: null };
  }
  const [stored] = await db
    .select({
      id: organizationSubscriptions.providerSubscriptionId,
      status: organizationSubscriptions.status,
    })
    .from(organizationSubscriptions)
    .where(eq(organizationSubscriptions.organizationId, organizationId))
    .limit(1);
  if (!stored?.id) {
    return { refusal: null, subscriptionId: null };
  }
  if (!ENDED_SUBSCRIPTION_STATUSES.has(stored.status)) {
    return { refusal: "HAS_PLAN" };
  }
  try {
    const { status } = await getBillingProvider().getSubscriptionDetails(
      stored.id
    );
    return ENDED_SUBSCRIPTION_STATUSES.has(status)
      ? { refusal: null, subscriptionId: stored.id }
      : { refusal: "HAS_PLAN" };
  } catch (error) {
    logSystemError(
      ErrorCategory.EXTERNAL_SERVICE,
      "[Delete organization] Could not read the subscription",
      error,
      { organization_id: organizationId }
    );
    return { refusal: "PLAN_UNREADABLE" };
  }
}

/** What refuses a delete now, read only. The caller has checked the role. */
export async function findDeleteRefusal(
  organizationId: string
): Promise<DeleteRefusal | null> {
  return (
    (await contentRefusal(db, organizationId)) ??
    (await checkPlan(organizationId)).refusal
  );
}

/**
 * Never used, empty and with nobody else in it: such an organization is
 * deleted at once. Every other one waits first.
 */
export async function canDeleteAtOnce(
  organizationId: string
): Promise<boolean> {
  return (
    !(await hasOtherMembers(db, organizationId)) &&
    (await findDeleteRefusal(organizationId)) === null
  );
}

// More than the Owner, who is always one of them.
async function hasOtherMembers(
  executor: typeof db | Tx,
  organizationId: string
): Promise<boolean> {
  const members = await executor
    .select({ id: member.id })
    .from(member)
    .where(eq(member.organizationId, organizationId))
    .limit(2);
  return members.length > 1;
}

type DeleteParams = {
  organizationId: string;
  user: { id: string };
};

// The Owner's row and the organization, locked: nothing that refers to the
// organization can be added until the end, so the checks after this hold. For
// a wallet only this lock does it: its row would go with the organization.
export async function lockAsOwner(
  tx: Tx,
  { organizationId, user }: Pick<DeleteParams, "organizationId" | "user">
): Promise<{ name: string; slug: string; haltedAt: Date | null } | null> {
  const [owner] = await tx
    .select({ role: member.role })
    .from(member)
    .innerJoin(users, eq(users.id, member.userId))
    .where(
      and(
        eq(member.organizationId, organizationId),
        eq(member.userId, user.id),
        isNull(users.deactivatedAt)
      )
    )
    .for("update", { of: member });
  if (owner?.role !== OrgRoles.OWNER) {
    return null;
  }
  const [org] = await tx
    .select({
      name: organization.name,
      slug: organization.slug,
      haltedAt: organization.haltedAt,
    })
    .from(organization)
    .where(
      and(
        eq(organization.id, organizationId),
        isNull(organization.deactivatedAt)
      )
    )
    .for("update");
  return org ?? null;
}

async function deleteLocked(
  tx: Tx,
  params: DeleteParams,
  subscriptionId: string | null
): Promise<DeleteRefusal | null> {
  const { organizationId, user } = params;
  const org = await lockAsOwner(tx, params);
  if (!org) {
    return "NOT_OWNER";
  }
  // Counted again: somebody may have joined since the first look.
  if (await hasOtherMembers(tx, organizationId)) {
    return "HAS_MEMBERS";
  }
  // Locked before the checks, as a checkout changes only this row.
  const [stored] = await tx
    .select({
      id: organizationSubscriptions.providerSubscriptionId,
      status: organizationSubscriptions.status,
    })
    .from(organizationSubscriptions)
    .where(eq(organizationSubscriptions.organizationId, organizationId))
    .for("update");
  const refusal = await contentRefusal(tx, organizationId);
  if (refusal) {
    return refusal;
  }
  // The provider was asked before the lock: a plan bought since refuses.
  const changed =
    (stored?.id ?? null) !== subscriptionId ||
    (subscriptionId !== null &&
      !ENDED_SUBSCRIPTION_STATUSES.has(stored?.status ?? ""));
  if (isBillingEnabled() && changed) {
    return "PLAN_CHANGED";
  }

  // Not linked to the organization's row, so they are removed here.
  await tx
    .delete(mcpOauthRefreshTokens)
    .where(eq(mcpOauthRefreshTokens.organizationId, organizationId));
  await tx
    .delete(mcpOauthAuthCodes)
    .where(eq(mcpOauthAuthCodes.organizationId, organizationId));
  await tx
    .delete(invitation)
    .where(eq(invitation.organizationId, organizationId));
  await tx.delete(member).where(eq(member.organizationId, organizationId));
  // After the members, in the order leaving takes them.
  await tx
    .update(sessions)
    .set({ activeOrganizationId: null })
    .where(eq(sessions.activeOrganizationId, organizationId));
  await tx.delete(organization).where(eq(organization.id, organizationId));
  // IDs only: this row is never purged, so it holds no personal data. The
  // organization's own column stays empty, as that row is gone.
  await recordAuditEvent({
    actor: { userId: user.id, organizationId: null, authMethod: "session" },
    action: AUDIT_ACTIONS.orgDeleted,
    resourceType: AUDIT_RESOURCE_TYPES.organization,
    resourceId: organizationId,
    executor: tx,
  });
  return null;
}

// Carries a refusal out of the transaction, so everything is undone.
class Refused extends Error {
  readonly refusal: DeleteRefusal;

  constructor(refusal: DeleteRefusal) {
    super(refusal);
    this.refusal = refusal;
  }
}

/**
 * Deletes an organization the user owns, or changes nothing and says why.
 * Call only after the Owner's codes were accepted.
 */
export async function deleteOrganization(
  params: DeleteParams
): Promise<DeleteRefusal | null> {
  // The provider is asked again, before the transaction: it is a network call.
  const plan = await checkPlan(params.organizationId);
  if (plan.refusal) {
    return plan.refusal;
  }
  try {
    await db.transaction(async (tx) => {
      const refusal = await deleteLocked(tx, params, plan.subscriptionId);
      if (refusal) {
        throw new Refused(refusal);
      }
    });
    return null;
  } catch (error) {
    if (error instanceof Refused) {
      return error.refusal;
    }
    // A record in a table not listed above still refers to it.
    if (isForeignKeyViolation(error)) {
      logSystemError(
        ErrorCategory.DATABASE,
        "[Delete organization] Refused by a record no check lists",
        error,
        { organization_id: params.organizationId }
      );
      return "HAS_RECORDS";
    }
    throw error;
  }
}
