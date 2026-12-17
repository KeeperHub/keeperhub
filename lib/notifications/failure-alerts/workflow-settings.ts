import "server-only";

import { and, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import {
  failureAlertChannels,
  failureAlertDeliveries,
  integrations,
  workflowFailureAlertOverrides,
  workflowFailureIncidents,
  workflows,
} from "@/lib/db/schema";
import type { Tx } from "@/lib/db/tx";
import { oneLine } from "@/lib/notifications/chat-text";
import {
  loadOrgMembers,
  stepUpMasker,
} from "@/lib/notifications/org-recipients";
import { DAY_MS, HOUR_MS } from "@/lib/utils/duration";
import type { TriggerNodeLike } from "@/lib/workflow/trigger-display-key";
import { signInAccounts } from "./accounts";
import {
  CLOCK_SKEW_MS,
  keptKind,
  MAX_PAUSE_DAYS,
  MAX_PAUSE_REASON,
  MIN_PAUSE_REASON,
  WORKFLOW_PAUSE_CHANGES_PER_HOUR,
} from "./constants";
import { parseEndTime } from "./end-time";
import { nameOf } from "./messages";
import { PAUSE_MAX, type PauseChange } from "./pause-copy";
import {
  effectiveRecipientIds,
  hasReachableManager,
  loadEffectivePolicy,
  loadOrgPolicy,
  loadOverride,
  recipientIdsFor,
  resolveRecipientEmails,
} from "./policy";
import {
  capReached,
  checkVersion,
  isReachable,
  loadChannelViews,
  loadOrgSettingsView,
  loadUsableConnections,
  lockOrgSettings,
  MANAGER_REQUIRED,
  parseChannels,
  parseKind,
  parseThreshold,
  parseTimeLimit,
  parseVersion,
  replaceChannels,
  SettingsError,
  toMemberView,
} from "./settings";
import { summarizeStreak } from "./streak";
import { loadStreakRuns } from "./streak-runs";
import {
  isRefusedIncident,
  methodText,
  refusedReasonOf,
  type WorkflowAlertView,
} from "./view-types";
import {
  actorOf,
  queueRemovedNotice,
  queueWorkflowNotice,
} from "./workflow-pause-notices";
import { runsOnItsOwn, workflowTriggerType } from "./workflow-trigger";

export async function loadWorkflowForAlerts(workflowId: string): Promise<{
  id: string;
  organizationId: string;
  enabled: boolean;
  nodes: TriggerNodeLike[];
} | null> {
  const [row] = await db
    .select({
      id: workflows.id,
      organizationId: workflows.organizationId,
      enabled: workflows.enabled,
      nodes: workflows.nodes,
    })
    .from(workflows)
    .where(and(eq(workflows.id, workflowId), isNull(workflows.deletedAt)))
    .limit(1);
  return row ?? null;
}

const STATUS_WINDOW = 80;

export async function loadWorkflowAlertView(
  workflow: {
    id: string;
    organizationId: string;
    enabled: boolean;
    nodes: TriggerNodeLike[];
  },
  viewerUserId: string
): Promise<WorkflowAlertView> {
  const [org, override, policy, members, connections, workflowChannels] =
    await Promise.all([
      loadOrgSettingsView(workflow.organizationId, viewerUserId),
      loadOverride(workflow.id),
      loadEffectivePolicy(workflow.organizationId, workflow.id),
      loadOrgMembers(workflow.organizationId),
      loadUsableConnections(workflow.organizationId),
      loadChannelViews(workflow.organizationId, workflow.id),
    ]);

  const runs = await loadStreakRuns(workflow.id, STATUS_WINDOW, policy.counted);
  const summary = summarizeStreak(
    runs,
    policy.countingSince,
    STATUS_WINDOW,
    policy.counted
  );

  const [incident] = await db
    .select()
    .from(workflowFailureIncidents)
    .where(
      and(
        eq(workflowFailureIncidents.workflowId, workflow.id),
        isNull(workflowFailureIncidents.resolvedAt)
      )
    )
    .limit(1);
  const deliveredTo = incident
    ? await db
        .selectDistinct({
          channel: failureAlertDeliveries.channel,
          recipient: failureAlertDeliveries.recipient,
          connectionName: integrations.name,
        })
        .from(failureAlertDeliveries)
        .leftJoin(
          failureAlertChannels,
          eq(failureAlertChannels.id, failureAlertDeliveries.channelId)
        )
        .leftJoin(
          integrations,
          eq(integrations.id, failureAlertChannels.integrationId)
        )
        .where(
          and(
            eq(failureAlertDeliveries.incidentId, incident.id),
            eq(failureAlertDeliveries.state, "delivered")
          )
        )
    : [];

  const mask = await stepUpMasker(
    [
      ...members.map((m) => m.deliverable),
      ...deliveredTo
        .filter((d) => d.channel === "email")
        .map((d) => d.recipient),
    ],
    viewerUserId
  );
  const pausedByAccount = override?.pausedByUserId
    ? (await signInAccounts([override.pausedByUserId])).get(
        override.pausedByUserId
      )
    : null;
  const pauseActive = Boolean(
    override?.pausedUntil && override.pausedUntil > new Date()
  );
  const trigger = workflowTriggerType(workflow.nodes);
  const channelViews = override?.customChannels
    ? workflowChannels
    : org.channels;
  const effectiveEmails = resolveRecipientEmails(
    policy.recipientUserIds,
    members
  );

  return {
    workflowId: workflow.id,
    organizationId: workflow.organizationId,
    applies: runsOnItsOwn(trigger),
    triggerType: trigger,
    enabled: workflow.enabled,
    org: {
      threshold: org.threshold,
      timeLimitMinutes: org.timeLimitMinutes,
      countExternal: org.countExternal,
      countSystem: org.countSystem,
      remindDaily: org.remindDaily,
      notifyRecovery: org.notifyRecovery,
      recipientUserIds: org.recipientUserIds,
      channels: org.channels,
      unreachable: org.unreachable,
      emailUsage: org.emailUsage,
      pause: org.pause,
    },
    version: override?.version ?? 0,
    override: {
      threshold: override?.threshold ?? null,
      timeLimitMinutes: override?.timeLimitMinutes ?? null,
      countExternal: override?.countExternal ?? null,
      countSystem: override?.countSystem ?? null,
      recipientUserIds: effectiveRecipientIds(
        override?.recipientUserIds ?? null,
        members
      ),
      customChannels: override?.customChannels ?? false,
      channels: workflowChannels,
      // An ended pause is not shown: saved back, it would re-pause.
      pausedUntil: pauseActive
        ? (override?.pausedUntil?.toISOString() ?? null)
        : null,
      pauseUntilSuccess: pauseActive && (override?.pauseUntilSuccess ?? false),
      pauseReason: pauseActive ? (override?.pauseReason ?? null) : null,
      pausedBy: pauseActive ? nameOf(override?.pausedByUserId, members) : null,
      pausedByAccount: pauseActive ? (pausedByAccount ?? null) : null,
      disableWorkflow: override?.disableWorkflow ?? false,
    },
    effective: {
      threshold: policy.threshold,
      timeLimitMinutes: policy.timeLimitMinutes,
      countExternal: policy.counted.external,
      countSystem: policy.counted.system,
      emails: effectiveEmails.map(mask),
      channels: channelViews,
      source: policy.source,
      unreachable: !isReachable(
        effectiveEmails,
        channelViews,
        capReached(org.emailUsage)
      ),
    },
    status: {
      failures: summary.failures,
      firstFailedAt: summary.firstFailedAt?.toISOString() ?? null,
      lastError: summary.lastError,
      incident: incident
        ? {
            openedAt: incident.openedAt.toISOString(),
            failureCount: incident.failureCount,
            threshold: incident.threshold,
            lastNotifiedAt: incident.lastNotifiedAt.toISOString(),
            deliveredTo: deliveredTo.map((d) =>
              d.channel === "email"
                ? mask(d.recipient)
                : methodText(
                    d.channel,
                    // A chat row records its kind when it has no destination.
                    d.recipient === d.channel ? "" : d.recipient,
                    d.connectionName
                  )
            ),
            openedBy: incident.openedBy,
            since: incident.firstFailedAt.toISOString(),
            workflowDisabledAt:
              incident.workflowDisabledAt?.toISOString() ?? null,
            workflowReenabledAt:
              incident.workflowReenabledAt?.toISOString() ?? null,
            refused: isRefusedIncident(incident),
            refusedReason: refusedReasonOf(incident),
            lastRefusedAt:
              incident.openedBy === "refused"
                ? incident.lastFailedAt.toISOString()
                : null,
          }
        : null,
    },
    members: members.map((m) => toMemberView(m, mask)),
    connections,
    unsharedConnections: org.unsharedConnections,
  };
}

/** Required for every pause or change to one. */
export const PAUSE_REASON_REQUIRED = `Say why you are pausing (${MIN_PAUSE_REASON} to ${MAX_PAUSE_REASON} characters).`;

const PAUSE_END_IN_FUTURE = "Pick a pause end in the future.";

/** The pause as sent; the end, cap and reason are checked only when it changes (nextPause). */
function parsePause(
  body: Record<string, unknown>,
  now: Date
): {
  pausedUntil: Date | null;
  pauseUntilSuccess: boolean;
  pauseReason: string;
} {
  const untilSuccess = body.pauseUntilSuccess === true;
  let pausedUntil: Date | null = null;
  if (typeof body.pausedUntil === "string" && body.pausedUntil) {
    pausedUntil = parseEndTime(body.pausedUntil);
    if (!pausedUntil) {
      throw new SettingsError(PAUSE_END_IN_FUTURE);
    }
  }
  // "Until it works" still ends after MAX_PAUSE_DAYS, so no pause is forever.
  if (untilSuccess && !pausedUntil) {
    pausedUntil = new Date(now.getTime() + MAX_PAUSE_DAYS * DAY_MS);
  }
  return {
    pausedUntil,
    pauseUntilSuccess: untilSuccess,
    // One line, no control or bidi characters, like an org pause reason.
    pauseReason:
      typeof body.pauseReason === "string" ? oneLine(body.pauseReason) : "",
  };
}

type StoredPause = {
  pausedUntil: Date | null;
  pauseUntilSuccess: boolean;
  pauseReason: string | null;
  pausedByUserId: string | null;
  pausedAt: Date | null;
};

/** Only the pause columns: the row also holds rules, which a save must not overwrite. */
function pauseFields(stored: StoredPause): StoredPause {
  return {
    pausedUntil: stored.pausedUntil,
    pauseUntilSuccess: stored.pauseUntilSuccess,
    pauseReason: stored.pauseReason,
    pausedByUserId: stored.pausedByUserId,
    pausedAt: stored.pausedAt,
  };
}

/** A stored pause still in force; every pause has an end. */
function activeWorkflowPause(
  stored: StoredPause | undefined,
  now: Date
): boolean {
  return Boolean(stored?.pausedUntil && stored.pausedUntil > now);
}

/** How a save changes the pause, and the pause fields to store. */
function nextPause(
  stored: StoredPause | undefined,
  sent: ReturnType<typeof parsePause>,
  userId: string,
  now: Date
): {
  change: PauseChange;
  fields: StoredPause;
} {
  const wasPaused = activeWorkflowPause(stored, now);
  const paused = Boolean(sent.pausedUntil || sent.pauseUntilSuccess);
  if (!paused) {
    // An ended pause not yet announced stays put: the cycle ends it and tells everyone.
    if (stored?.pausedUntil && !wasPaused) {
      return { change: null, fields: pauseFields(stored) };
    }
    return {
      change: wasPaused ? "resumed" : null,
      fields: {
        pausedUntil: null,
        pauseUntilSuccess: false,
        pauseReason: null,
        pausedByUserId: null,
        pausedAt: null,
      },
    };
  }
  // An unrelated edit sends the pause back as it was (even one that just ended): who paused and why stay.
  const same =
    stored?.pausedUntil &&
    stored.pauseUntilSuccess === sent.pauseUntilSuccess &&
    stored.pausedUntil.getTime() === sent.pausedUntil?.getTime() &&
    (!sent.pauseReason || sent.pauseReason === stored.pauseReason);
  if (same && stored) {
    return { change: null, fields: pauseFields(stored) };
  }
  if (sent.pausedUntil && sent.pausedUntil <= now) {
    throw new SettingsError(PAUSE_END_IN_FUTURE);
  }
  const cap = now.getTime() + MAX_PAUSE_DAYS * DAY_MS;
  if (sent.pausedUntil && sent.pausedUntil.getTime() > cap + CLOCK_SKEW_MS) {
    // Just past the cap is most likely a device clock running ahead of ours.
    const clockAhead = sent.pausedUntil.getTime() <= cap + HOUR_MS;
    throw new SettingsError(
      clockAhead
        ? `${PAUSE_MAX} Your device's clock looks ahead of ours. Pick a shorter time.`
        : PAUSE_MAX
    );
  }
  const reason = sent.pauseReason;
  if (reason.length < MIN_PAUSE_REASON || reason.length > MAX_PAUSE_REASON) {
    throw new SettingsError(PAUSE_REASON_REQUIRED);
  }
  return {
    change: wasPaused ? "changed" : "paused",
    fields: {
      pausedUntil:
        sent.pausedUntil && sent.pausedUntil.getTime() > cap
          ? new Date(cap)
          : sent.pausedUntil,
      pauseUntilSuccess: sent.pauseUntilSuccess,
      pauseReason: reason,
      pausedByUserId: userId,
      // A changed pause keeps its start, so the failures it hid are all counted.
      pausedAt: wasPaused ? (stored?.pausedAt ?? now) : now,
    },
  };
}

/** Too many pause notices for one workflow in an hour: refused, so nobody is flooded. */
async function refuseTooManyPauseChanges(
  tx: Tx,
  organizationId: string,
  workflowId: string,
  now: Date
): Promise<void> {
  const [row] = await tx
    .select({
      notices: sql<number>`count(DISTINCT ${failureAlertDeliveries.createdAt})`,
    })
    .from(failureAlertDeliveries)
    .where(
      and(
        eq(failureAlertDeliveries.organizationId, organizationId),
        inArray(failureAlertDeliveries.kind, [
          "workflow_alerts_paused",
          "workflow_alerts_resumed",
        ]),
        sql`${failureAlertDeliveries.context}->>'workflowId' = ${workflowId}`,
        gt(failureAlertDeliveries.createdAt, new Date(now.getTime() - HOUR_MS))
      )
    );
  if (Number(row?.notices ?? 0) >= WORKFLOW_PAUSE_CHANGES_PER_HOUR) {
    throw new SettingsError(
      `This workflow's alerts pause changed ${WORKFLOW_PAUSE_CHANGES_PER_HOUR} times in the last hour. Try again later.`,
      429
    );
  }
}

/** Save a workflow override; an empty one clears the row and removes its channels. */
export async function saveWorkflowOverride(params: {
  workflowId: string;
  organizationId: string;
  userId: string;
  body: Record<string, unknown>;
}): Promise<
  Record<string, unknown> & {
    rulesChanged: boolean;
    pauseChange: PauseChange;
    pauseBefore: StoredPause | null;
    pauseAfter: StoredPause;
  }
> {
  const { workflowId, organizationId, userId, body } = params;
  const now = new Date();
  const [members, beforePolicy, orgPolicy, [workflowRow]] = await Promise.all([
    loadOrgMembers(organizationId),
    loadEffectivePolicy(organizationId, workflowId),
    loadOrgPolicy(organizationId),
    db
      .select({ name: workflows.name })
      .from(workflows)
      .where(eq(workflows.id, workflowId))
      .limit(1),
  ]);
  const workflow = { id: workflowId, name: workflowRow?.name ?? "A workflow" };

  const threshold =
    body.threshold === null || body.threshold === undefined
      ? null
      : parseThreshold(body.threshold);
  let timeLimitMinutes: number | null = null;
  if (body.timeLimitMinutes === 0 || body.timeLimitMinutes === "off") {
    timeLimitMinutes = 0;
  } else if (
    body.timeLimitMinutes !== null &&
    body.timeLimitMinutes !== undefined
  ) {
    timeLimitMinutes = parseTimeLimit(body.timeLimitMinutes);
  }
  // Null follows the org; left out keeps the stored choice (resolved below), so older clients never erase it.
  const sentExternal =
    body.countExternal === undefined
      ? undefined
      : parseKind(body.countExternal, "countExternal");
  const sentSystem =
    body.countSystem === undefined
      ? undefined
      : parseKind(body.countSystem, "countSystem");
  let countExternal = null as boolean | null;
  let countSystem = null as boolean | null;

  let recipientUserIds: string[] | null = null;
  if (Array.isArray(body.recipientUserIds)) {
    const ids = new Set(members.map((m) => m.userId));
    recipientUserIds = [
      ...new Set(
        (body.recipientUserIds as unknown[]).filter(
          (id): id is string => typeof id === "string" && ids.has(id)
        )
      ),
    ];
    if (recipientUserIds.length === 0) {
      throw new SettingsError("Choose at least one person to email.");
    }
    if (!hasReachableManager(recipientUserIds, members)) {
      throw new SettingsError(MANAGER_REQUIRED);
    }
    if (
      members.some((m) => m.deliverable) &&
      !members.some(
        (m) => recipientUserIds?.includes(m.userId) && m.deliverable
      )
    ) {
      throw new SettingsError(
        "None of the people you chose can receive email yet. Choose someone with a verified email."
      );
    }
  }

  const expectedVersion = parseVersion(body.version);
  const currentVersion = async (tx: Tx | typeof db): Promise<number> => {
    const [row] = await tx
      .select({ version: workflowFailureAlertOverrides.version })
      .from(workflowFailureAlertOverrides)
      .where(eq(workflowFailureAlertOverrides.workflowId, workflowId));
    return row?.version ?? 0;
  };
  // A stale save is refused before its methods are checked, so a retry keeps its check slots.
  if (expectedVersion !== null) {
    checkVersion(expectedVersion, await currentVersion(db));
  }

  const customChannels = body.customChannels === true;
  // Own channels left out of the body stay as they are; only [] clears them.
  let channels: Awaited<ReturnType<typeof parseChannels>> | null = [];
  if (customChannels) {
    channels =
      body.channels === undefined
        ? null
        : await parseChannels(body.channels, organizationId, {
            verify: true,
            workflowId,
          });
  }
  const pause = parsePause(body, now);
  const disableWorkflow = body.disableWorkflow === true;

  // Set once the stored kinds are read: a left-out kind keeps the row's.
  let empty = false as boolean;
  const actor = await actorOf(userId, members);
  const orgList = orgPolicy.recipientUserIds;

  // Only what the evaluator reads needs a fresh evaluation; who is told does not.
  let rulesChanged = true;
  let pauseChange: PauseChange = null;
  let pauseBefore: StoredPause | null = null;
  let pauseAfter: StoredPause = {
    pausedUntil: null,
    pauseUntilSuccess: false,
    pauseReason: null,
    pausedByUserId: null,
    pausedAt: null,
  };
  await db.transaction(async (tx: Tx) => {
    await lockOrgSettings(tx, organizationId);
    const current = await currentVersion(tx);
    checkVersion(expectedVersion, current);
    const [stored] = await tx
      .select({
        threshold: workflowFailureAlertOverrides.threshold,
        timeLimitMinutes: workflowFailureAlertOverrides.timeLimitMinutes,
        countExternal: workflowFailureAlertOverrides.countExternal,
        countSystem: workflowFailureAlertOverrides.countSystem,
        recipientUserIds: workflowFailureAlertOverrides.recipientUserIds,
        pausedUntil: workflowFailureAlertOverrides.pausedUntil,
        pauseUntilSuccess: workflowFailureAlertOverrides.pauseUntilSuccess,
        pauseReason: workflowFailureAlertOverrides.pauseReason,
        pausedByUserId: workflowFailureAlertOverrides.pausedByUserId,
        pausedAt: workflowFailureAlertOverrides.pausedAt,
        disableWorkflow: workflowFailureAlertOverrides.disableWorkflow,
      })
      .from(workflowFailureAlertOverrides)
      .where(eq(workflowFailureAlertOverrides.workflowId, workflowId))
      // Waits for an ending pause, so a save never writes it back.
      .for("update");
    countExternal = keptKind(sentExternal, stored?.countExternal);
    countSystem = keptKind(sentSystem, stored?.countSystem);
    empty =
      threshold === null &&
      timeLimitMinutes === null &&
      countExternal === null &&
      countSystem === null &&
      recipientUserIds === null &&
      !customChannels &&
      !pause.pausedUntil &&
      !pause.pauseUntilSuccess &&
      !disableWorkflow;
    const decided = nextPause(stored, pause, userId, now);
    if (decided.change) {
      await refuseTooManyPauseChanges(tx, organizationId, workflowId, now);
    }
    pauseChange = decided.change;
    pauseBefore = stored && activeWorkflowPause(stored, now) ? stored : null;
    pauseAfter = decided.fields;

    if (empty) {
      // An all-empty row follows the org, and keeps its version so a stale tab is still refused.
      await tx
        .update(workflowFailureAlertOverrides)
        .set({
          threshold: null,
          timeLimitMinutes: null,
          countExternal: null,
          countSystem: null,
          recipientUserIds: null,
          customChannels: false,
          ...decided.fields,
          disableWorkflow: false,
          version: current + 1,
          updatedBy: userId,
          updatedAt: now,
        })
        .where(eq(workflowFailureAlertOverrides.workflowId, workflowId));
      await tx
        .delete(failureAlertChannels)
        .where(eq(failureAlertChannels.workflowId, workflowId));
    } else {
      const values = {
        threshold,
        timeLimitMinutes,
        countExternal,
        countSystem,
        recipientUserIds,
        customChannels,
        ...decided.fields,
        disableWorkflow,
        updatedBy: userId,
        updatedAt: now,
      };
      rulesChanged =
        !stored ||
        stored.threshold !== values.threshold ||
        stored.timeLimitMinutes !== values.timeLimitMinutes ||
        stored.countExternal !== values.countExternal ||
        stored.countSystem !== values.countSystem ||
        stored.pausedUntil?.getTime() !== values.pausedUntil?.getTime() ||
        stored.pauseUntilSuccess !== values.pauseUntilSuccess ||
        stored.disableWorkflow !== values.disableWorkflow;
      const next = { ...values, version: current + 1 };
      await tx
        .insert(workflowFailureAlertOverrides)
        .values({ workflowId, organizationId, ...next })
        .onConflictDoUpdate({
          target: workflowFailureAlertOverrides.workflowId,
          set: next,
        });
      if (channels) {
        await replaceChannels(tx, organizationId, workflowId, channels, userId);
      }
    }

    // Told in the same transaction as the change, to everyone it reached before.
    if (decided.change) {
      const fields = decided.fields;
      await queueWorkflowNotice({
        organizationId,
        workflow,
        kind:
          decided.change === "resumed"
            ? "workflow_alerts_resumed"
            : "workflow_alerts_paused",
        policy: beforePolicy,
        members,
        context:
          decided.change === "resumed"
            ? { ...actor }
            : {
                ...actor,
                reason: fields.pauseReason,
                until: fields.pausedUntil?.toISOString() ?? null,
                untilItWorks: fields.pauseUntilSuccess,
                changed: decided.change === "changed",
              },
        now,
        tx,
      });
    }
    // Who this workflow emailed before and after, the org's list when it follows it.
    {
      const before = new Set(
        recipientIdsFor(stored?.recipientUserIds ?? orgList, members)
      );
      const after = new Set(
        recipientIdsFor(recipientUserIds ?? orgList, members)
      );
      await queueRemovedNotice({
        organizationId,
        workflow,
        removed: members.filter(
          (m) => before.has(m.userId) && !after.has(m.userId)
        ),
        actor,
        members,
        now,
        tx,
      });
    }
  });

  if (empty) {
    return {
      reset: true,
      rulesChanged: true,
      pauseChange,
      pauseBefore,
      pauseAfter,
    };
  }
  return {
    threshold,
    timeLimitMinutes,
    countExternal,
    countSystem,
    recipientUserIds,
    customChannels,
    channels: channels?.map((c) => ({
      kind: c.kind,
      integrationId: c.integrationId,
      destination: c.destination,
      role: c.role,
    })),
    pausedUntil: pauseAfter.pausedUntil?.toISOString() ?? null,
    pauseUntilSuccess: pauseAfter.pauseUntilSuccess,
    pauseReason: pauseAfter.pauseReason,
    disableWorkflow,
    rulesChanged,
    pauseChange,
    pauseBefore,
    pauseAfter,
  };
}
