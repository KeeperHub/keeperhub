import "server-only";

import { and, eq, isNull, or } from "drizzle-orm";
import { ENDED_SUBSCRIPTION_STATUSES } from "@/lib/billing/constants";
import { isBillingEnabled } from "@/lib/billing/feature-flag";
import type { OpenUnit } from "@/lib/billing/payg/refund";
import { db } from "@/lib/db";
import { isDeadlock } from "@/lib/db/errors";
import {
  type AcceptedRest,
  invitation,
  mcpOauthAuthCodes,
  mcpOauthRefreshTokens,
  member,
  organization,
  organizationApiKeys,
  organizationSubscriptions,
  ownershipTransferRequest,
  sessions,
  workflows,
} from "@/lib/db/schema";
import type { Tx } from "@/lib/db/tx";
import { releaseDeleteHalt } from "@/lib/execute/org-circuit-breaker";
import { bumpScopeEpoch, forgetScopePolicies } from "@/lib/mcp/scope-policy";
import {
  cancelQueuedRuns,
  cancelRunningRuns,
  hasActiveRuns,
} from "@/lib/org/cancel-runs";
import { type DeleteBlocker, deleteBlockers } from "@/lib/org/delete-blockers";
import { readContents } from "@/lib/org/delete-contents";
import type {
  DeleteContents,
  MoneyItem,
} from "@/lib/org/delete-contents-types";
import { sendDeletedNotices } from "@/lib/org/delete-notices";
import { lockAsOwner } from "@/lib/org/delete-organization";
import { completeDeleteRequest, stopForDelete } from "@/lib/org/delete-request";
import type { DeletedMember } from "@/lib/org/deleted-record";
import {
  AUDIT_ACTIONS,
  AUDIT_RESOURCE_TYPES,
} from "@/lib/security/audit-actions";
import { alertHighRiskAudit } from "@/lib/security/audit-alerts";
import { recordAuditEvent } from "@/lib/security/audit-log";
import { MINUTE_MS } from "@/lib/utils/duration";
import { generateId } from "@/lib/utils/id";
import { clearShareExecutionStatus } from "@/lib/workflow/share-execution-status";

/**
 * Deletes an organization that is in use, in short steps that can be
 * continued: stop it, look again, finish. The job in delete-job.ts calls it.
 */

// Runs and transactions on their way get this long to end by themselves.
const MAX_WAIT_MS = 10 * MINUTE_MS;

export type DeleteParams = {
  organizationId: string;
  user: { id: string; email: string | null; name?: string | null };
  /** Request context for the audit entry. */
  metadata: Record<string, unknown>;
  /** The request it runs for: only while that is open. */
  requestId?: string;
  /** What the Owner accepted to leave behind. */
  accepted?: AcceptedRest[];
  /** Where the Owner is told as well. */
  alsoTell?: string[];
};

/** Kept by the caller between two steps. */
export type DeleteStop = { haltedAt: Date; startedAt: Date };

export type StepResult =
  | { state: "waiting"; stop: DeleteStop }
  | {
      state: "blocked";
      blockers: DeleteBlocker[];
      contents: DeleteContents;
      /** Whether this try had stopped the organization's runs. */
      stoppedRuns: boolean;
    }
  /** The Owner, the plan, the halt or the request changed meanwhile. */
  | { state: "changed" }
  | { state: "deleted" };

type Subscription = {
  id: string | null;
  status: string;
  cancelAtPeriodEnd: boolean;
} | null;

async function readSubscription(
  executor: typeof db | Tx,
  organizationId: string
): Promise<Subscription> {
  const query = executor
    .select({
      id: organizationSubscriptions.providerSubscriptionId,
      status: organizationSubscriptions.status,
      cancelAtPeriodEnd: organizationSubscriptions.cancelAtPeriodEnd,
    })
    .from(organizationSubscriptions)
    .where(eq(organizationSubscriptions.organizationId, organizationId));
  const [row] = await (executor === db ? query : query.for("update"));
  return row ?? null;
}

const hasEnded = (subscription: Subscription): boolean =>
  !subscription?.id || ENDED_SUBSCRIPTION_STATUSES.has(subscription.status);

/** The same plan as when the provider was asked, or one that ended since. */
function samePlan(before: Subscription, now: Subscription): boolean {
  return (
    (before?.id ?? null) === (now?.id ?? null) &&
    (hasEnded(now) ||
      (before?.status === now?.status &&
        before?.cancelAtPeriodEnd === now?.cancelAtPeriodEnd))
  );
}

async function isStillHalted(
  organizationId: string,
  { haltedAt }: DeleteStop
): Promise<boolean> {
  const [row] = await db
    .select({ haltedAt: organization.haltedAt })
    .from(organization)
    .where(eq(organization.id, organizationId))
    .limit(1);
  return row?.haltedAt?.getTime() === haltedAt.getTime();
}

const isTimeUp = ({ startedAt }: DeleteStop): boolean =>
  Date.now() - startedAt.getTime() >= MAX_WAIT_MS;

type Look =
  | Exclude<StepResult, { state: "deleted" }>
  | { state: "clear"; subscription: Subscription; contents: DeleteContents };

async function lookAgain(
  { organizationId, accepted }: DeleteParams,
  stop: DeleteStop
): Promise<Look> {
  if (!(await isStillHalted(organizationId, stop))) {
    return { state: "changed" };
  }
  const timeIsUp = isTimeUp(stop);
  // Queued runs do not start while it is stopped, so only the others count.
  if (!timeIsUp && (await hasActiveRuns(db, organizationId, ["running"]))) {
    return { state: "waiting", stop };
  }
  // Read before the provider is asked, to see a change after that.
  const subscription = await readSubscription(db, organizationId);
  const contents = await readContents(organizationId);
  const blockers = deleteBlockers(contents, { accepted });
  if (blockers.length === 0) {
    return { state: "clear", subscription, contents };
  }
  const settling = deleteBlockers(contents, {
    accepted,
    sentSince: new Date(stop.startedAt.getTime() - MAX_WAIT_MS),
  });
  return settling.length === 0 && !timeIsUp
    ? { state: "waiting", stop }
    : { state: "blocked", blockers, contents, stoppedRuns: true };
}

/** Everything that gives access or starts something, switched off. */
async function closeDoors(
  tx: Tx,
  organizationId: string,
  now: Date
): Promise<DeletedMember[]> {
  // Schedules stay as they are: nothing would switch them on again later.
  await tx
    .update(workflows)
    .set({
      ...clearShareExecutionStatus(),
      enabled: false,
      isListed: false,
    })
    .where(eq(workflows.organizationId, organizationId));
  await tx
    .update(organizationApiKeys)
    .set({ revokedAt: now })
    .where(
      and(
        eq(organizationApiKeys.organizationId, organizationId),
        isNull(organizationApiKeys.revokedAt)
      )
    );
  await tx
    .delete(mcpOauthRefreshTokens)
    .where(eq(mcpOauthRefreshTokens.organizationId, organizationId));
  await tx
    .delete(mcpOauthAuthCodes)
    .where(eq(mcpOauthAuthCodes.organizationId, organizationId));
  await tx
    .update(invitation)
    .set({ status: "canceled" })
    .where(
      and(
        eq(invitation.organizationId, organizationId),
        eq(invitation.status, "pending")
      )
    );
  await tx
    .delete(ownershipTransferRequest)
    .where(eq(ownershipTransferRequest.organizationId, organizationId));
  const members = await tx
    .delete(member)
    .where(eq(member.organizationId, organizationId))
    .returning({
      userId: member.userId,
      role: member.role,
      mcpMaxScope: member.mcpMaxScope,
    });
  // An agent's access token would be good again after a restore.
  await bumpScopeEpoch(
    members.map(({ userId }) => userId),
    organizationId,
    tx
  );
  // After the members, in the order leaving takes them.
  await tx
    .update(sessions)
    .set({ activeOrganizationId: null })
    .where(eq(sessions.activeOrganizationId, organizationId));
  return members;
}

type Finished = { name: string; members: DeletedMember[]; deletedAt: Date };
/** "waiting" while a run is active; null when something changed meanwhile. */
type FinishResult = Finished | "waiting" | null;

/** Thrown to undo the last step, cancelled runs included. */
class StillRunning extends Error {}

/** Ends every run of an organization about to be marked deleted. */
async function endRuns(
  unit: OpenUnit,
  organizationId: string,
  stop: DeleteStop
): Promise<void> {
  await cancelQueuedRuns(unit, organizationId);
  if (isTimeUp(stop)) {
    await cancelRunningRuns(unit, organizationId);
  }
  if (await hasActiveRuns(unit.tx, organizationId)) {
    throw new StillRunning();
  }
}

async function finish(
  params: DeleteParams,
  stop: DeleteStop,
  subscription: Subscription
): Promise<FinishResult> {
  const { organizationId, user, metadata, requestId } = params;
  const afterCommit: OpenUnit["afterCommit"] = [];
  const work = db.transaction(async (tx): Promise<FinishResult> => {
    // All of them first and in this order, as leaving and a transfer lock them.
    await tx
      .select({ id: member.id })
      .from(member)
      .where(eq(member.organizationId, organizationId))
      .orderBy(member.id)
      .for("update");
    const org = await lockAsOwner(tx, params);
    if (org?.haltedAt?.getTime() !== stop.haltedAt.getTime()) {
      return null;
    }
    const plan = await readSubscription(tx, organizationId);
    if (isBillingEnabled() && !samePlan(subscription, plan)) {
      return null;
    }
    if (
      !isTimeUp(stop) &&
      (await hasActiveRuns(tx, organizationId, ["running"]))
    ) {
      return "waiting";
    }
    // Nothing refuses after it: a cancel wins or loses completely.
    if (requestId && !(await completeDeleteRequest(tx, requestId))) {
      return null;
    }
    // Only now, so a delete that stops earlier cancels no run and owes nothing
    // back. A run that is still active undoes all of this step.
    await endRuns({ tx, afterCommit }, organizationId, stop);
    const deletedAt = new Date();
    const flows = await tx
      .select({
        id: workflows.id,
        enabled: workflows.enabled,
        isListed: workflows.isListed,
      })
      .from(workflows)
      .where(
        and(
          eq(workflows.organizationId, organizationId),
          isNull(workflows.deletedAt),
          or(workflows.enabled, workflows.isListed)
        )
      );
    const members = await closeDoors(tx, organizationId, deletedAt);
    await tx
      .update(organization)
      .set({
        deletedAt,
        deactivatedAt: deletedAt,
        // Free for others again; the entry below keeps the old one.
        slug: `deleted-${generateId()}`,
      })
      .where(eq(organization.id, organizationId));
    await recordAuditEvent({
      actor: {
        userId: user.id,
        organizationId,
        authMethod: "session",
        actorLabel: user.email ?? user.name ?? null,
        organizationLabel: org.name,
      },
      action: AUDIT_ACTIONS.orgDeleted,
      resourceType: AUDIT_RESOURCE_TYPES.organization,
      resourceId: organizationId,
      // A restore reads all of these back.
      metadata: {
        ...metadata,
        slug: org.slug,
        members,
        workflowsOn: flows.filter((w) => w.enabled).map((w) => w.id),
        workflowsListed: flows.filter((w) => w.isListed).map((w) => w.id),
      },
      executor: tx,
    });
    return { name: org.name, members, deletedAt };
  });
  let result: FinishResult;
  try {
    result = await work;
  } catch (error) {
    // Both undid the whole step, so the next look tries it again.
    if (error instanceof StillRunning || isDeadlock(error)) {
      return "waiting";
    }
    throw error;
  }
  for (const report of afterCommit) {
    await report();
  }
  return result;
}

/**
 * Takes the next step. While it answers "waiting", call it again with the stop
 * it returned. Every other answer, and an error, takes the stop off again
 * unless the organization is deleted or somebody else halted it.
 */
export async function continueDelete(
  params: DeleteParams,
  stopped: DeleteStop | null
): Promise<StepResult> {
  const { organizationId } = params;
  let stop = stopped;
  if (!stop) {
    // Only reads, so an organization that cannot be deleted keeps running.
    const contents = await readContents(organizationId);
    const blockers = deleteBlockers(contents, {
      accepted: params.accepted,
      sentSince: new Date(Date.now() - MAX_WAIT_MS),
    });
    if (blockers.length > 0) {
      return { state: "blocked", blockers, contents, stoppedRuns: false };
    }
    stop = await stopForDelete(organizationId, params.requestId);
    if (!stop) {
      return { state: "changed" };
    }
  }

  let result: StepResult = { state: "changed" };
  let finished: Finished | null = null;
  let unpriced: MoneyItem[] = [];
  try {
    const look = await lookAgain(params, stop);
    if (look.state !== "clear") {
      result = look;
      return look;
    }
    unpriced = look.contents.money.filter(
      ({ verdict }) => verdict === "confirm"
    );
    const end = await finish(params, stop, look.subscription);
    if (end === "waiting") {
      result = { state: "waiting", stop };
    } else if (end) {
      finished = end;
      result = { state: "deleted" };
    }
  } finally {
    if (result.state !== "waiting" && result.state !== "deleted") {
      await releaseDeleteHalt(organizationId, stop.haltedAt);
    }
  }
  if (finished) {
    // An entry written inside a transaction does not alert by itself.
    alertHighRiskAudit({
      action: AUDIT_ACTIONS.orgDeleted,
      actorUserId: params.user.id,
      actorLabel: params.user.email ?? null,
      organizationId,
      resourceType: AUDIT_RESOURCE_TYPES.organization,
      resourceId: organizationId,
    });
    forgetScopePolicies(
      organizationId,
      finished.members.map(({ userId }) => userId)
    );
    await sendDeletedNotices({
      organizationId,
      ...finished,
      ownerEmails: params.alsoTell ?? [],
      unpriced,
    });
  }
  return result;
}
