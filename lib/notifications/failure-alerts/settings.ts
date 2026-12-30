import "server-only";

import {
  and,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import {
  COUNT_SETTINGS,
  type CountSettings,
  givenCountSettings,
  mapCountSettings,
  pickCountSettings,
  sentCountSetting,
} from "@/lib/analytics/failure-kinds";
import { likePattern } from "@/lib/analytics/like-pattern";
import { getOrgPlan } from "@/lib/billing/plans-server";
import { db } from "@/lib/db";
import {
  failureAlertChannels,
  failureAlertDeliveries,
  failureAlertEmailUsage,
  integrations,
  orgFailureAlertSettings,
  workflowFailureAlertOverrides,
  workflowFailureAlertQueue,
  workflowFailureIncidents,
  workflows,
} from "@/lib/db/schema";
import type {
  FailureAlertChannelKind,
  FailureAlertChannelRole,
} from "@/lib/db/schema-failure-alerts";
import type { Tx } from "@/lib/db/tx";
import {
  loadOrgMembers,
  type OrgMember,
  stepUpMasker,
} from "@/lib/notifications/org-recipients";
import { toCsvCell } from "@/lib/security/csv";
import { isPagerDutyId } from "@/plugins/pagerduty/steps/pagerduty-core";
import { signInAccounts } from "./accounts";
import {
  CHANNEL_CHECK_CONCURRENCY,
  FREE_PLAN_MONTHLY_EMAILS,
  HISTORY_PAGE_SIZE,
  MAX_CHANNELS,
  MAX_THRESHOLD,
  MIN_THRESHOLD,
  settingsOf,
  TIME_LIMIT_OPTIONS_MINUTES,
} from "./constants";
import {
  encodeHistoryCursor,
  type HistoryCursor,
  toHistoryEntry,
} from "./history-entry";
import {
  historyCursorCondition,
  loadHistoryRows,
  recipientMatches,
} from "./history-rows";
import {
  hasReachableManager,
  loadOrgPolicy,
  recipientIdsFor,
  resolveRecipientEmails,
} from "./policy";
import { isFailureAlertsEnabledForOrg } from "./rollout";
import { checkChannelSilently, type DeliveryOutcome } from "./senders";
import { takeSlots } from "./slots";
import {
  type ChannelView,
  type ConnectionView,
  channelLabel,
  type HistoryEntry,
  isRefusedIncident,
  type MemberView,
  type OrgSettingsView,
  PERSON_KINDS,
  refusedReasonOf,
} from "./view-types";
import {
  actorOf,
  loadAlertsPausedWorkflows,
  queueRemovedNotice,
} from "./workflow-pause-notices";

export const CHANNEL_KINDS: readonly FailureAlertChannelKind[] = [
  "slack",
  "discord",
  "telegram",
  "pagerduty",
];

function iso(date: Date | null): string | null {
  return date ? date.toISOString() : null;
}

export function toMemberView(
  m: OrgMember,
  mask: (address: string) => string = (a) => a
): MemberView {
  const address = m.deliverable ?? m.email;
  return {
    userId: m.userId,
    role: m.role,
    email: address ? mask(address) : address,
    name: m.name,
    reachable: Boolean(m.deliverable),
  };
}

export async function loadChannelViews(
  organizationId: string,
  workflowId: string | null
): Promise<ChannelView[]> {
  const rows = await db
    .select({
      channel: failureAlertChannels,
      connectionName: integrations.name,
    })
    .from(failureAlertChannels)
    .leftJoin(
      integrations,
      eq(integrations.id, failureAlertChannels.integrationId)
    )
    .where(
      and(
        eq(failureAlertChannels.organizationId, organizationId),
        workflowId === null
          ? isNull(failureAlertChannels.workflowId)
          : eq(failureAlertChannels.workflowId, workflowId)
      )
    )
    .orderBy(failureAlertChannels.createdAt);
  const usable = new Set(
    (await loadUsableConnections(organizationId)).map((c) => c.id)
  );
  return rows.map(({ channel, connectionName }) => ({
    id: channel.id,
    kind: channel.kind,
    integrationId: channel.integrationId,
    connectionName,
    destination: channel.destination,
    role: channel.role,
    stoppedAt: iso(channel.stoppedAt),
    stoppedReason: channel.stoppedReason,
    lastDeliveredAt: iso(channel.lastDeliveredAt),
    lastFailedAt: iso(channel.lastFailedAt),
    lastError: channel.lastError,
    lastTestedAt: iso(channel.lastTestedAt),
    lastTestOk: channel.lastTestOk,
    lastHealthCheckAt: iso(channel.lastHealthCheckAt),
    connectionMissing: !usable.has(channel.integrationId),
  }));
}

/** Org-shared connections, or with `ownerId` that user's unshared ones (to explain them). */
export async function loadUsableConnections(
  organizationId: string,
  ownerId?: string
): Promise<ConnectionView[]> {
  const rows = await db
    .select({
      id: integrations.id,
      name: integrations.name,
      type: integrations.type,
    })
    .from(integrations)
    .where(
      and(
        eq(integrations.organizationId, organizationId),
        ownerId
          ? and(
              eq(integrations.createdBy, ownerId),
              sql`${integrations.visibility} <> 'organization'`
            )
          : eq(integrations.visibility, "organization"),
        inArray(integrations.type, [...CHANNEL_KINDS])
      )
    )
    .orderBy(integrations.name);
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    kind: row.type as FailureAlertChannelKind,
  }));
}

async function loadFailingNow(
  organizationId: string
): Promise<OrgSettingsView["failingNow"]> {
  const rows = await db
    .select({
      workflowId: workflowFailureIncidents.workflowId,
      name: workflows.name,
      failureCount: workflowFailureIncidents.failureCount,
      openedAt: workflowFailureIncidents.openedAt,
      openedBy: workflowFailureIncidents.openedBy,
      dueAt: workflowFailureIncidents.firstFailedAt,
      lastError: workflowFailureIncidents.lastError,
      lastFailedExecutionId: workflowFailureIncidents.lastFailedExecutionId,
    })
    .from(workflowFailureIncidents)
    .innerJoin(workflows, eq(workflows.id, workflowFailureIncidents.workflowId))
    .where(
      and(
        eq(workflowFailureIncidents.organizationId, organizationId),
        isNull(workflowFailureIncidents.resolvedAt)
      )
    )
    .orderBy(desc(workflowFailureIncidents.openedAt))
    .limit(50);
  return rows.map(({ lastError, lastFailedExecutionId, ...row }) => {
    const incident = {
      openedBy: row.openedBy,
      lastFailedExecutionId,
      lastError,
    };
    return {
      ...row,
      openedAt: row.openedAt.toISOString(),
      dueAt: row.dueAt.toISOString(),
      refused: isRefusedIncident(incident),
      refusedReason: refusedReasonOf(incident),
    };
  });
}

async function lastAlertDelivered(
  organizationId: string
): Promise<string | null> {
  const [row] = await db
    .select({
      at: sql`max(${failureAlertDeliveries.deliveredAt})`.mapWith(
        failureAlertDeliveries.deliveredAt
      ),
    })
    .from(failureAlertDeliveries)
    .where(
      and(
        eq(failureAlertDeliveries.organizationId, organizationId),
        eq(failureAlertDeliveries.state, "delivered"),
        inArray(failureAlertDeliveries.kind, ["alert", "reminder", "recovery"])
      )
    );
  return row?.at ? row.at.toISOString() : null;
}

async function loadEmailUsage(
  organizationId: string
): Promise<{ used: number; limit: number } | null> {
  if ((await getOrgPlan(organizationId)) !== "free") {
    return null;
  }
  const rows = await db.execute<{ sent: number }>(sql`
    SELECT sent FROM ${failureAlertEmailUsage}
    WHERE organization_id = ${organizationId}
      AND period_start = date_trunc('month', now() AT TIME ZONE 'UTC')
  `);
  return { used: [...rows][0]?.sent ?? 0, limit: FREE_PLAN_MONTHLY_EMAILS };
}

/** Someone can be told: an email that is not capped, or a method that works. */
export function isReachable(
  emails: string[],
  channels: { stoppedAt: string | Date | null; connectionMissing?: boolean }[],
  emailCapped = false
): boolean {
  return (
    (emails.length > 0 && !emailCapped) ||
    channels.some((c) => !(c.stoppedAt || c.connectionMissing))
  );
}

export function capReached(
  usage: { used: number; limit: number } | null
): boolean {
  return usage !== null && usage.used >= usage.limit;
}

export async function loadOrgSettingsView(
  organizationId: string,
  viewerUserId: string
): Promise<OrgSettingsView> {
  const [
    policy,
    members,
    channels,
    connections,
    unsharedConnections,
    emailUsage,
    failingNow,
    custom,
    workflowMethods,
  ] = await Promise.all([
    loadOrgPolicy(organizationId),
    loadOrgMembers(organizationId),
    loadChannelViews(organizationId, null),
    loadUsableConnections(organizationId),
    loadUsableConnections(organizationId, viewerUserId),
    loadEmailUsage(organizationId),
    loadFailingNow(organizationId),
    db
      .select({
        id: workflows.id,
        name: workflows.name,
        pausedUntil: workflowFailureAlertOverrides.pausedUntil,
        pauseUntilSuccess: workflowFailureAlertOverrides.pauseUntilSuccess,
        threshold: workflowFailureAlertOverrides.threshold,
        timeLimitMinutes: workflowFailureAlertOverrides.timeLimitMinutes,
        ...pickCountSettings(workflowFailureAlertOverrides),
        recipientUserIds: workflowFailureAlertOverrides.recipientUserIds,
        customChannels: workflowFailureAlertOverrides.customChannels,
        disableWorkflow: workflowFailureAlertOverrides.disableWorkflow,
      })
      .from(workflowFailureAlertOverrides)
      .innerJoin(
        workflows,
        eq(workflows.id, workflowFailureAlertOverrides.workflowId)
      )
      .where(
        and(
          eq(workflowFailureAlertOverrides.organizationId, organizationId),
          isNull(workflows.deletedAt),
          or(
            isNotNull(workflowFailureAlertOverrides.threshold),
            isNotNull(workflowFailureAlertOverrides.timeLimitMinutes),
            ...COUNT_SETTINGS.map((setting) =>
              isNotNull(workflowFailureAlertOverrides[setting])
            ),
            isNotNull(workflowFailureAlertOverrides.recipientUserIds),
            eq(workflowFailureAlertOverrides.customChannels, true),
            isNotNull(workflowFailureAlertOverrides.pausedUntil),
            eq(workflowFailureAlertOverrides.pauseUntilSuccess, true),
            eq(workflowFailureAlertOverrides.disableWorkflow, true)
          )
        )
      )
      .orderBy(workflows.name),
    // Workflows' own methods, to flag the ones that stopped working.
    db
      .select({
        workflowId: failureAlertChannels.workflowId,
        stoppedAt: failureAlertChannels.stoppedAt,
        integrationId: failureAlertChannels.integrationId,
      })
      .from(failureAlertChannels)
      .where(
        and(
          eq(failureAlertChannels.organizationId, organizationId),
          isNotNull(failureAlertChannels.workflowId)
        )
      ),
  ]);
  const mask = await stepUpMasker(
    members.map((m) => m.deliverable),
    viewerUserId
  );
  const usableIds = new Set(connections.map((c) => c.id));
  const brokenByWorkflow = new Map<string, number>();
  for (const m of workflowMethods) {
    if (m.workflowId && (m.stoppedAt || !usableIds.has(m.integrationId))) {
      brokenByWorkflow.set(
        m.workflowId,
        (brokenByWorkflow.get(m.workflowId) ?? 0) + 1
      );
    }
  }

  // Who delivery emails: people who left dropped, the owners back when needed.
  const recipientUserIds = recipientIdsFor(policy.recipientUserIds, members);
  const defaults = recipientIdsFor(null, members);
  const recipientsAreDefault =
    recipientUserIds.length === defaults.length &&
    defaults.every((id) => recipientUserIds.includes(id));

  return {
    enabled: isFailureAlertsEnabledForOrg(organizationId),
    isDefault: policy.isDefault,
    threshold: policy.threshold,
    timeLimitMinutes: policy.timeLimitMinutes,
    ...settingsOf(policy.counted),
    remindDaily: policy.remindDaily,
    notifyRecovery: policy.notifyRecovery,
    recipientUserIds,
    recipientsAreDefault,
    members: members.map((m) => toMemberView(m, mask)),
    channels,
    connections,
    unsharedConnections,
    emailUsage,
    customWorkflows: custom.map((row) => ({
      id: row.id,
      name: row.name,
      pausedUntil:
        row.pausedUntil && row.pausedUntil > new Date()
          ? row.pausedUntil.toISOString()
          : null,
      pauseUntilSuccess: row.pauseUntilSuccess,
      threshold: row.threshold,
      timeLimitMinutes: row.timeLimitMinutes,
      ...pickCountSettings(row),
      customRecipients: row.recipientUserIds !== null,
      customChannels: row.customChannels,
      disableWorkflow: row.disableWorkflow,
      // Only methods it uses: ones left from before "own methods" was turned off do not count.
      brokenMethods: row.customChannels
        ? (brokenByWorkflow.get(row.id) ?? 0)
        : 0,
    })),
    lastAlertDeliveredAt: await lastAlertDelivered(organizationId),
    version: policy.version,
    pause:
      policy.pausedUntil && policy.pausedUntil > new Date()
        ? {
            until: policy.pausedUntil.toISOString(),
            reason: policy.pauseReason,
            by: policy.pausedBy,
            byAccount: policy.pausedByUserId
              ? ((await signInAccounts([policy.pausedByUserId])).get(
                  policy.pausedByUserId
                ) ?? null)
              : null,
          }
        : null,
    alertsPausedWorkflows: await loadAlertsPausedWorkflows(
      organizationId,
      members
    ),
    failingNow,
    unreachable: !isReachable(
      resolveRecipientEmails(policy.recipientUserIds, members),
      channels,
      capReached(emailUsage)
    ),
  };
}

/** Stable codes on a 409, so a client can tell the two conflicts apart without reading the message. */
export const SETTINGS_CONFLICT_CODES = {
  versionConflict: "VERSION_CONFLICT",
  duplicateChannel: "DUPLICATE_CHANNEL",
} as const;

export type SettingsConflictCode =
  (typeof SETTINGS_CONFLICT_CODES)[keyof typeof SETTINGS_CONFLICT_CODES];

export class SettingsError extends Error {
  readonly status: number;
  readonly code: SettingsConflictCode | undefined;
  constructor(message: string, status = 400, code?: SettingsConflictCode) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

type ChannelInput = {
  id?: string;
  kind: FailureAlertChannelKind;
  integrationId: string;
  destination: string;
  role: FailureAlertChannelRole;
  /** Undo of a deleted channel restores it stopped; can stop, never restart. */
  stoppedReason?: string;
  /** The saved row it names, so a copy keeps that row's health. */
  source?: ChannelHealth;
};

type ChannelHealth = Pick<
  typeof failureAlertChannels.$inferSelect,
  | "stoppedAt"
  | "stoppedReason"
  | "lastDeliveredAt"
  | "lastFailedAt"
  | "lastError"
  | "lastTestOk"
  | "lastTestedAt"
  | "lastHealthCheckAt"
>;

const TELEGRAM_CHAT_ID = /^(-?\d{5,20}|@[A-Za-z][A-Za-z0-9_]{4,31})$/;
// A Slack channel name (up to 80 characters, no spaces) or ID, with an optional #.
const SLACK_CHANNEL = /^#?[^\s#<>@&|,]{1,80}$/u;
// Undo brings a stopped method back stopped; the browser's reason text is not kept.
const RESTORED_STOPPED_REASON = "It had stopped working before it was put back";
const TRAILING_PERIOD = /\.+$/;

/** A failed-run kind: true, false, or null (no change on the org, follow the org on a workflow). */
export function parseKind(raw: unknown, field: string): boolean | null {
  if (raw === undefined || raw === null) {
    return null;
  }
  if (typeof raw !== "boolean") {
    throw new SettingsError(`${field} must be true, false or null.`);
  }
  return raw;
}

export function parseThreshold(raw: unknown): number {
  const value = typeof raw === "number" ? raw : Number(raw);
  if (
    !Number.isInteger(value) ||
    value < MIN_THRESHOLD ||
    value > MAX_THRESHOLD
  ) {
    throw new SettingsError(
      `Failed runs in a row must be a whole number from ${MIN_THRESHOLD} to ${MAX_THRESHOLD}.`
    );
  }
  return value;
}

export function parseTimeLimit(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === 0) {
    return null;
  }
  const value = Number(raw);
  if (!(TIME_LIMIT_OPTIONS_MINUTES as readonly number[]).includes(value)) {
    throw new SettingsError("Pick a time limit of 1, 6 or 24 hours, or off.");
  }
  return value;
}

/** Validate channels; with verify, new or retargeted ones must pass a silent check. */
export async function parseChannels(
  raw: unknown,
  organizationId: string,
  /** workflowId: the list being saved (null for the org's); rows elsewhere count as new. */
  options: { verify?: boolean; workflowId?: string | null } = {}
): Promise<ChannelInput[]> {
  if (!Array.isArray(raw)) {
    throw new SettingsError("channels must be a list.");
  }
  if (raw.length > MAX_CHANNELS) {
    throw new SettingsError(
      `You can have up to ${MAX_CHANNELS} chat or PagerDuty methods. Remove one to save.`
    );
  }
  const items = raw as Record<string, unknown>[];
  const connections = new Map(
    (await loadUsableConnections(organizationId)).map((c) => [c.id, c])
  );
  const savedIds = items.flatMap((item) =>
    typeof item?.id === "string" ? [item.id] : []
  );
  const saved =
    savedIds.length > 0
      ? await db
          .select({
            id: failureAlertChannels.id,
            kind: failureAlertChannels.kind,
            integrationId: failureAlertChannels.integrationId,
            destination: failureAlertChannels.destination,
            stoppedAt: failureAlertChannels.stoppedAt,
            stoppedReason: failureAlertChannels.stoppedReason,
            lastDeliveredAt: failureAlertChannels.lastDeliveredAt,
            lastFailedAt: failureAlertChannels.lastFailedAt,
            lastError: failureAlertChannels.lastError,
            lastTestOk: failureAlertChannels.lastTestOk,
            lastTestedAt: failureAlertChannels.lastTestedAt,
            lastHealthCheckAt: failureAlertChannels.lastHealthCheckAt,
          })
          .from(failureAlertChannels)
          .where(
            and(
              eq(failureAlertChannels.organizationId, organizationId),
              inArray(failureAlertChannels.id, savedIds),
              typeof options.workflowId === "string"
                ? or(
                    isNull(failureAlertChannels.workflowId),
                    eq(failureAlertChannels.workflowId, options.workflowId)
                  )
                : isNull(failureAlertChannels.workflowId)
            )
          )
      : [];
  const parsed: ChannelInput[] = [];
  for (const item of items) {
    const integrationId = String(item?.integrationId ?? "");
    const connection = connections.get(integrationId);
    // Keep a channel whose connection vanished, so it does not block other
    // changes; the sender stops it.
    const unchanged = connection
      ? undefined
      : saved.find(
          (row) =>
            row.id === item?.id &&
            row.integrationId === integrationId &&
            row.destination === String(item?.destination ?? "").trim()
        );
    if (unchanged) {
      parsed.push({
        id: unchanged.id,
        kind: unchanged.kind,
        integrationId,
        destination: unchanged.destination,
        role: item?.role === "backup" ? "backup" : "always",
        source: unchanged,
      });
      continue;
    }
    if (!connection) {
      throw new SettingsError(
        "Pick a connection that is shared with the whole organization."
      );
    }
    const destination = String(item?.destination ?? "").trim();
    if (connection.kind === "slack" && !destination) {
      throw new SettingsError(
        "A Slack channel needs a channel, for example #alerts."
      );
    }
    if (connection.kind === "slack" && !SLACK_CHANNEL.test(destination)) {
      throw new SettingsError(
        "That is not a Slack channel: use its name, like #alerts (no spaces, up to 80 characters), or its ID."
      );
    }
    if (connection.kind === "telegram" && !TELEGRAM_CHAT_ID.test(destination)) {
      throw new SettingsError(
        "That is not a Telegram chat ID: use a number like -1001234567890, or @name for a public channel."
      );
    }
    if (connection.kind === "pagerduty" && !isPagerDutyId(destination)) {
      throw new SettingsError("Pick the PagerDuty service to page.");
    }
    const target = connection.kind === "discord" ? "" : destination;
    // The same connection and destination twice would send every alert twice.
    if (
      parsed.some(
        (p) => p.integrationId === integrationId && p.destination === target
      )
    ) {
      throw new SettingsError(
        `${connection.name} is already in the list${target ? ` for ${target}` : ""}.`
      );
    }
    // An id that is not a saved method of this org or workflow counts as none.
    const sameId = saved.find((row) => row.id === item?.id);
    const source =
      sameId?.integrationId === integrationId && sameId.destination === target
        ? sameId
        : undefined;
    const retargeted = sameId !== undefined && source === undefined;
    parsed.push({
      id: sameId?.id,
      kind: connection.kind,
      integrationId,
      destination: target,
      role: item?.role === "backup" ? "backup" : "always",
      // A saved method sent somewhere else is checked as new, so it starts live.
      stoppedReason:
        typeof item?.stoppedReason === "string" &&
        item.stoppedReason.trim() &&
        !retargeted
          ? RESTORED_STOPPED_REASON
          : undefined,
      source,
    });
  }
  if (options.verify) {
    await verifyNewTargets(parsed, saved, connections, organizationId);
  }
  return parsed;
}

/** Refuse a new or changed target that cannot receive notifications. */
async function verifyNewTargets(
  parsed: ChannelInput[],
  saved: { id: string; integrationId: string; destination: string }[],
  connections: Map<string, ConnectionView>,
  organizationId: string
): Promise<void> {
  // A stopped channel put back by Undo is restored as it was, stopped.
  const fresh = parsed.filter(
    (p) =>
      !(
        (p.stoppedReason && !p.id) ||
        saved.some(
          (row) =>
            row.id === p.id &&
            row.integrationId === p.integrationId &&
            row.destination === p.destination
        )
      )
  );
  if (fresh.length > 0) {
    const slots = await takeSlots("verify", organizationId, fresh.length);
    if (!slots.ok) {
      throw new SettingsError(
        "Too many methods were checked in the last minute. Wait a minute, then save again.",
        429
      );
    }
  }
  let failed: { channel: ChannelInput; outcome: DeliveryOutcome } | undefined;
  // A few at a time, stopping at the first failure.
  for (
    let start = 0;
    start < fresh.length && !failed;
    start += CHANNEL_CHECK_CONCURRENCY
  ) {
    const results = await Promise.all(
      fresh
        .slice(start, start + CHANNEL_CHECK_CONCURRENCY)
        .map(async (channel) => ({
          channel,
          outcome: await checkChannelSilently(
            { ...channel, id: channel.id ?? "new", stoppedAt: null },
            organizationId
          ),
        }))
    );
    failed = results.find((r) => !r.outcome.ok);
  }
  if (!failed) {
    return;
  }
  const { channel, outcome } = failed;
  const label = channelLabel(
    channel.kind,
    channel.destination,
    connections.get(channel.integrationId)?.name
  );
  const reason = outcome.message.replace(TRAILING_PERIOD, "");
  throw new SettingsError(
    outcome.retryable
      ? `${label} could not be checked right now (${reason}). Try saving again in a minute.`
      : `${label} cannot receive notifications: ${reason}. Fix it, then save.`
  );
}

/** A workflow's copy of an org method keeps its health, stopped included; a new one was just checked. */
function newChannelHealth(channel: ChannelInput): Partial<ChannelHealth> {
  const source = channel.source;
  if (!source) {
    return channel.stoppedReason
      ? { stoppedAt: new Date(), stoppedReason: channel.stoppedReason }
      : { lastHealthCheckAt: new Date() };
  }
  // The saved row says whether it is stopped, not the browser's copy of it.
  const stopped = source.stoppedAt !== null;
  const stop = {
    stoppedAt: stopped ? source.stoppedAt : null,
    stoppedReason: stopped
      ? (source.stoppedReason ?? RESTORED_STOPPED_REASON)
      : null,
  };
  // Fields named one by one: the saved row also carries its id.
  return {
    ...stop,
    lastDeliveredAt: source.lastDeliveredAt,
    lastFailedAt: source.lastFailedAt,
    lastError: source.lastError,
    lastTestOk: source.lastTestOk,
    lastTestedAt: source.lastTestedAt,
    lastHealthCheckAt: source.lastHealthCheckAt,
  };
}

/** Replace a channel list; kept rows keep their id, health and history. */
export async function replaceChannels(
  tx: Tx,
  organizationId: string,
  workflowId: string | null,
  channels: ChannelInput[],
  userId: string
): Promise<void> {
  const scope = and(
    eq(failureAlertChannels.organizationId, organizationId),
    workflowId === null
      ? isNull(failureAlertChannels.workflowId)
      : eq(failureAlertChannels.workflowId, workflowId)
  );
  const existing = await tx
    .select({
      id: failureAlertChannels.id,
      integrationId: failureAlertChannels.integrationId,
      destination: failureAlertChannels.destination,
    })
    .from(failureAlertChannels)
    .where(scope);
  const existingIds = new Set(existing.map((row) => row.id));
  // Ids the list names are spoken for: adoption below must not take them.
  const named = new Set(
    channels.flatMap((channel) =>
      channel.id && existingIds.has(channel.id) ? [channel.id] : []
    )
  );
  const keep = new Set<string>();
  const matched = channels.map((channel) => {
    // Matched by id, or by connection and destination: a second save that
    // raced the first one's new row adopts it instead of adding a twin.
    const current =
      (channel.id && named.has(channel.id)
        ? existing.find((row) => row.id === channel.id)
        : undefined) ??
      existing.find(
        (row) =>
          !(keep.has(row.id) || named.has(row.id)) &&
          row.integrationId === channel.integrationId &&
          row.destination === channel.destination
      );
    if (current) {
      keep.add(current.id);
    }
    return { channel, current };
  });

  // Removals first, so a kept row may move onto a destination a removed row
  // held without tripping the unique index.
  const removed = [...existingIds].filter((id) => !keep.has(id));
  if (removed.length > 0) {
    await tx
      .delete(failureAlertChannels)
      .where(and(scope, inArray(failureAlertChannels.id, removed)));
  }

  for (const { channel, current } of matched) {
    if (current) {
      const retargeted =
        current.integrationId !== channel.integrationId ||
        current.destination !== channel.destination;
      await tx
        .update(failureAlertChannels)
        .set({
          kind: channel.kind,
          integrationId: channel.integrationId,
          destination: channel.destination,
          role: channel.role,
          // A new destination starts with a clean bill of health.
          ...(retargeted
            ? {
                stoppedAt: null,
                stoppedReason: null,
                lastError: null,
                lastFailedAt: null,
                lastTestOk: null,
                lastTestedAt: null,
              }
            : {}),
        })
        .where(eq(failureAlertChannels.id, current.id));
      continue;
    }
    await tx.insert(failureAlertChannels).values({
      organizationId,
      workflowId,
      kind: channel.kind,
      integrationId: channel.integrationId,
      destination: channel.destination,
      role: channel.role,
      createdBy: userId,
      ...newChannelHealth(channel),
    });
  }
}

type OrgSettingsInput = {
  threshold: number;
  timeLimitMinutes: number | null;
  /** Null when the body left it out: it stays as it is. User errors always count. */
  counted: CountSettings<boolean | null>;
  /** Null when the body left it out: it stays as it is, like channels. */
  remindDaily: boolean | null;
  notifyRecovery: boolean | null;
  recipientUserIds: string[];
  /** Null when the body left channels out: they stay as they are. */
  channels: ChannelInput[] | null;
  /** The version the editor loaded; absent (API callers) skips the check. */
  version: number | null;
};

const STALE_SAVE =
  "These settings were changed by someone else. Reload to see the latest, then save again.";

/** Refuse a save made from an older copy, so it cannot undo someone else's change. */
export function checkVersion(expected: number | null, current: number): void {
  if (expected !== null && expected !== current) {
    throw new SettingsError(
      STALE_SAVE,
      409,
      SETTINGS_CONFLICT_CODES.versionConflict
    );
  }
}

export function parseVersion(raw: unknown): number | null {
  return typeof raw === "number" && Number.isInteger(raw) ? raw : null;
}

/** Someone who can fix alerts must always hear about them. */
export const MANAGER_REQUIRED =
  "Keep at least one owner or admin who can receive email on the list: someone who can fix alerts must always get them.";

export async function parseOrgSettings(
  body: Record<string, unknown>,
  organizationId: string
): Promise<OrgSettingsInput> {
  const members = await loadOrgMembers(organizationId);
  const memberIds = new Set(members.map((m) => m.userId));
  const requested = Array.isArray(body.recipientUserIds)
    ? (body.recipientUserIds as unknown[]).filter(
        (id): id is string => typeof id === "string" && memberIds.has(id)
      )
    : [];
  if (requested.length === 0) {
    throw new SettingsError("Choose at least one person to email.");
  }
  if (!hasReachableManager(requested, members)) {
    throw new SettingsError(MANAGER_REQUIRED);
  }
  const anyoneReachable = members.some((m) => m.deliverable);
  const chosenReachable = members.some(
    (m) => requested.includes(m.userId) && m.deliverable
  );
  if (anyoneReachable && !chosenReachable) {
    throw new SettingsError(
      "None of the people you chose can receive email yet. Choose someone with a verified email."
    );
  }
  return {
    threshold: parseThreshold(body.threshold),
    timeLimitMinutes: parseTimeLimit(body.timeLimitMinutes),
    counted: mapCountSettings((setting, kind) =>
      parseKind(sentCountSetting(body, kind), setting)
    ),
    remindDaily:
      typeof body.remindDaily === "boolean" ? body.remindDaily : null,
    notifyRecovery:
      typeof body.notifyRecovery === "boolean" ? body.notifyRecovery : null,
    recipientUserIds: [...new Set(requested)],
    channels:
      body.channels === undefined
        ? null
        : await parseChannels(body.channels, organizationId, { verify: true }),
    version: parseVersion(body.version),
  };
}

export async function saveOrgSettings(
  organizationId: string,
  input: OrgSettingsInput,
  userId: string
): Promise<{ rulesChanged: boolean }> {
  const members = await loadOrgMembers(organizationId);
  const actor = await actorOf(userId, members);
  const owners = members
    .filter((m) => m.role === "owner")
    .map((m) => m.userId)
    .sort();
  // Storing exactly the owners as "the owners" keeps following a transfer.
  const chosen = [...input.recipientUserIds].sort();
  const recipientUserIds =
    chosen.length === owners.length && chosen.every((id, i) => id === owners[i])
      ? null
      : input.recipientUserIds;

  const now = new Date();
  const values = {
    threshold: input.threshold,
    timeLimitMinutes: input.timeLimitMinutes,
    ...givenCountSettings(input.counted),
    ...(input.remindDaily === null ? {} : { remindDaily: input.remindDaily }),
    ...(input.notifyRecovery === null
      ? {}
      : { notifyRecovery: input.notifyRecovery }),
    recipientUserIds,
    updatedBy: userId,
    updatedAt: now,
  };
  return await db.transaction(async (tx: Tx) => {
    await lockOrgSettings(tx, organizationId);
    const [current] = await tx
      .select({
        version: orgFailureAlertSettings.version,
        threshold: orgFailureAlertSettings.threshold,
        timeLimitMinutes: orgFailureAlertSettings.timeLimitMinutes,
        ...pickCountSettings(orgFailureAlertSettings),
        recipientUserIds: orgFailureAlertSettings.recipientUserIds,
      })
      .from(orgFailureAlertSettings)
      .where(eq(orgFailureAlertSettings.organizationId, organizationId));
    checkVersion(input.version, current?.version ?? 0);
    const next = { ...values, version: (current?.version ?? 0) + 1 };
    await tx
      .insert(orgFailureAlertSettings)
      .values({ organizationId, ...next })
      .onConflictDoUpdate({
        target: orgFailureAlertSettings.organizationId,
        set: next,
      });
    if (input.channels) {
      await replaceChannels(tx, organizationId, null, input.channels, userId);
    }
    // Who was emailed before and after, the default (owners) included.
    {
      const before = new Set(
        recipientIdsFor(current?.recipientUserIds ?? null, members)
      );
      const after = new Set(recipientIdsFor(recipientUserIds, members));
      await queueRemovedNotice({
        organizationId,
        workflow: null,
        removed: members.filter(
          (m) => before.has(m.userId) && !after.has(m.userId)
        ),
        actor,
        members,
        now,
        tx,
      });
    }
    // Only the rules change a streak decision; methods and recipients do not.
    return {
      rulesChanged:
        !current ||
        current.threshold !== input.threshold ||
        current.timeLimitMinutes !== input.timeLimitMinutes ||
        COUNT_SETTINGS.some(
          (setting) =>
            current[setting] !== (input.counted[setting] ?? current[setting])
        ),
    };
  });
}

/** Serialise one org's saves so overlapping ones never interleave channel changes. */
export async function lockOrgSettings(
  tx: Tx,
  organizationId: string
): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext(${`failure-alerts:${organizationId}`}))`
  );
}

/** A Result filter as the states it covers. */
export const HISTORY_RESULT_STATES = {
  delivered: ["delivered"],
  failed: ["failed", "capped"],
  waiting: ["pending", "sending", "retrying"],
  withdrawn: ["skipped"],
} as const;
export type HistoryResult = keyof typeof HISTORY_RESULT_STATES;

/** A When filter as how far back it reaches. */
export const HISTORY_SINCE_MS = {
  "24h": 24 * 60 * 60 * 1000,
  "7d": 7 * 24 * 60 * 60 * 1000,
  "30d": 30 * 24 * 60 * 60 * 1000,
} as const;
export type HistorySince = keyof typeof HISTORY_SINCE_MS;

/** What people did: pauses (workflow and org), removals and tests. */
export const HISTORY_PEOPLE_KINDS = [
  "workflow_alerts_paused",
  "workflow_alerts_resumed",
  "alerts_paused",
  "alerts_resumed",
  "recipients_removed",
  "test",
] as const;

export const HISTORY_SCOPES = ["alerts", "people"] as const;
export type HistoryScope = (typeof HISTORY_SCOPES)[number];

/** The default view of the log: real alerts and problems, not org-wide pause notices or tests. */
export const HISTORY_ALERT_KINDS = [
  "alert",
  "reminder",
  "recovery",
  "channel_stopped",
  "cap_warning",
  "workflow_alerts_paused",
  "workflow_alerts_resumed",
  "workflow_alerts_pause_ended",
  "recipients_removed",
] as const;

/** "Who caused it" as KeeperHub shows it: the person's name or role, else KeeperHub. */
export const HISTORY_BY_KEEPERHUB = "KeeperHub";

type HistoryFilter = {
  channel?: string;
  workflowId?: string;
  /** A workflow's exact id, or part of its current name. */
  workflow?: string;
  /** Resume after this row; (created, id) so rows sharing a time are not skipped. */
  cursor?: HistoryCursor;
  /** 1-based page; takes over from the cursor and adds the totals. */
  page?: number;
  limit?: number;
  kind?: string;
  result?: HistoryResult;
  by?: string;
  /** Part of the address or channel it went to. */
  to?: string;
  since?: HistorySince;
  /** "alerts": HISTORY_ALERT_KINDS; "people": HISTORY_PEOPLE_KINDS; unless a kind is picked. */
  scope?: HistoryScope;
};

function personBy(): SQL {
  return sql`(${failureAlertDeliveries.kind} IN (${sql.join(
    PERSON_KINDS.map((k) => sql`${k}`),
    sql`, `
  )}) AND coalesce(${failureAlertDeliveries.context}->>'by', '') <> '')`;
}

/** Messages about a workflow `match` picks (alias w): its own, grouped ones that listed it, and its pause notices. */
function aboutWorkflow(organizationId: string, match: SQL): SQL {
  return sql`EXISTS (
    SELECT 1 FROM ${workflows} w
    WHERE w.organization_id = ${organizationId}
      AND ${match}
      AND (
        ${failureAlertDeliveries.context}->>'workflowId' = w.id
        OR EXISTS (
          SELECT 1 FROM ${workflowFailureIncidents} i
          WHERE i.workflow_id = w.id
            AND i.organization_id = ${organizationId}
            AND (${failureAlertDeliveries.incidentId} = i.id
              OR ${failureAlertDeliveries.context} @> jsonb_build_object('incidentIds', jsonb_build_array(i.id)))
        )
      )
  )`;
}

/** Everything sent, newest first: a page of it with the totals, or the next cursor. */
export async function loadHistory(
  organizationId: string,
  filter: HistoryFilter
): Promise<{
  entries: HistoryEntry[];
  nextCursor: string | null;
  page: number;
  pages: number;
  total: number;
  /** Everyone who caused a message, for the By filter. */
  byOptions: string[];
  /** Of the matching messages, how many were not delivered. */
  notDelivered: number;
}> {
  const limit = Math.min(Math.max(filter.limit ?? HISTORY_PAGE_SIZE, 1), 500);
  const conditions: SQL[] = [];
  if (filter.kind) {
    conditions.push(
      eq(
        failureAlertDeliveries.kind,
        filter.kind as typeof failureAlertDeliveries.$inferSelect.kind
      )
    );
  } else if (filter.scope) {
    const kinds =
      filter.scope === "people" ? HISTORY_PEOPLE_KINDS : HISTORY_ALERT_KINDS;
    conditions.push(inArray(failureAlertDeliveries.kind, [...kinds]));
  }
  if (filter.result) {
    conditions.push(
      inArray(failureAlertDeliveries.state, [
        ...HISTORY_RESULT_STATES[filter.result],
      ])
    );
  }
  if (filter.by === HISTORY_BY_KEEPERHUB) {
    conditions.push(sql`NOT ${personBy()}`);
  } else if (filter.by) {
    conditions.push(
      sql`${personBy()} AND ${failureAlertDeliveries.context}->>'by' = ${filter.by}`
    );
  }
  if (filter.to) {
    // Match what the log shows, so a hidden step-up inbox cannot be probed.
    conditions.push(await recipientMatches(organizationId, filter.to));
  }
  if (filter.since) {
    conditions.push(
      sql`${failureAlertDeliveries.createdAt} >= ${new Date(Date.now() - HISTORY_SINCE_MS[filter.since]).toISOString()}::timestamptz AT TIME ZONE 'UTC'`
    );
  }
  if (filter.channel) {
    conditions.push(
      eq(
        failureAlertDeliveries.channel,
        filter.channel as typeof failureAlertDeliveries.$inferSelect.channel
      )
    );
  }
  if (filter.cursor) {
    conditions.push(historyCursorCondition(filter.cursor));
  }
  if (filter.workflowId) {
    conditions.push(
      aboutWorkflow(organizationId, sql`w.id = ${filter.workflowId}`)
    );
  }
  if (filter.workflow) {
    conditions.push(
      aboutWorkflow(
        organizationId,
        sql`(w.id = ${filter.workflow} OR w.name ILIKE ${likePattern(filter.workflow)} ESCAPE '\\')`
      )
    );
  }

  // A page asks for totals; the cursor (CSV, API callers) does not need them.
  const paged = filter.page !== undefined && !filter.cursor;
  const page = paged ? Math.max(1, Math.floor(filter.page ?? 1)) : 1;
  const [{ rows, groupedNames }, total, byOptions, notDelivered] =
    await Promise.all([
      loadHistoryRows(
        organizationId,
        conditions,
        limit,
        paged ? (page - 1) * limit : 0
      ),
      paged ? countHistory(organizationId, conditions) : Promise.resolve(0),
      paged ? historyPeople(organizationId) : Promise.resolve([]),
      paged
        ? countHistory(organizationId, [
            ...conditions,
            inArray(failureAlertDeliveries.state, [
              ...HISTORY_RESULT_STATES.failed,
            ]),
          ])
        : Promise.resolve(0),
    ]);
  const accounts = await signInAccounts(
    rows.flatMap((row) =>
      typeof row.context?.byUserId === "string" ? [row.context.byUserId] : []
    )
  );
  const last = rows.at(-1);
  return {
    entries: rows.map((row) => {
      const entry = toHistoryEntry(row, groupedNames);
      const userId = row.context?.byUserId;
      return typeof userId === "string" && entry.by !== HISTORY_BY_KEEPERHUB
        ? { ...entry, byAccount: accounts.get(userId) ?? null }
        : entry;
    }),
    nextCursor:
      last && rows.length === limit
        ? encodeHistoryCursor({ at: last.at, id: last.id })
        : null,
    page,
    pages: Math.max(1, Math.ceil(total / limit)),
    total,
    byOptions,
    notDelivered,
  };
}

async function countHistory(
  organizationId: string,
  conditions: SQL[]
): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(failureAlertDeliveries)
    .where(
      and(
        eq(failureAlertDeliveries.organizationId, organizationId),
        ...conditions
      )
    );
  return row?.n ?? 0;
}

/** People who paused, resumed or tested, plus KeeperHub, for the By filter. */
async function historyPeople(organizationId: string): Promise<string[]> {
  const rows = await db
    .selectDistinct({
      by: sql<string>`${failureAlertDeliveries.context}->>'by'`,
    })
    .from(failureAlertDeliveries)
    .where(
      and(eq(failureAlertDeliveries.organizationId, organizationId), personBy())
    );
  return [
    HISTORY_BY_KEEPERHUB,
    ...rows
      .map((r) => r.by)
      .filter(Boolean)
      .sort((a, b) => a.localeCompare(b)),
  ];
}

const CSV_HEADER = [
  "time_utc",
  "type",
  "by",
  "by_account",
  "channel",
  "recipient",
  "backup",
  "result",
  "attempts",
  "http_status",
  "error",
  "note",
  "workflows",
];

export function historyToCsv(entries: HistoryEntry[]): string {
  const lines = [CSV_HEADER.join(",")];
  for (const e of entries) {
    lines.push(
      [
        e.createdAt,
        e.kind,
        e.by,
        e.byAccount,
        e.channel,
        e.recipient,
        e.isBackup,
        e.state,
        e.attempts,
        e.lastStatus,
        e.lastError,
        e.note,
        e.workflows.map((w) => w.name).join("; "),
      ]
        .map(toCsvCell)
        .join(",")
    );
  }
  return `${lines.join("\n")}\n`;
}

/** Re-evaluate after a settings change so it applies now, not on the next run. */
export async function requeueForEvaluation(
  organizationId: string,
  workflowId?: string
): Promise<void> {
  await db.execute(sql`
    INSERT INTO ${workflowFailureAlertQueue} (workflow_id, due_at)
    SELECT id, now() FROM ${workflows}
    WHERE organization_id = ${organizationId}
      AND enabled = true
      AND deleted_at IS NULL
      ${workflowId ? sql`AND id = ${workflowId}` : sql``}
    ON CONFLICT (workflow_id) DO UPDATE SET due_at = now()
  `);
}

type InAppAlertState = {
  /** Workflows with an open failure incident. */
  failingWorkflows: number;
  /** Nobody can be emailed and no working chat or PagerDuty channel exists. */
  unreachable: boolean;
  /** When the org-wide pause ends (ISO), or null when alerts are not paused. */
  pausedUntil: string | null;
};

/** What the bell and the top banner show about failure notifications. */
export async function loadInAppAlertState(
  organizationId: string
): Promise<InAppAlertState> {
  if (!isFailureAlertsEnabledForOrg(organizationId)) {
    return { failingWorkflows: 0, unreachable: false, pausedUntil: null };
  }
  const [policy, members, rows, open, usable, usage] = await Promise.all([
    loadOrgPolicy(organizationId),
    loadOrgMembers(organizationId),
    db
      .select({
        stoppedAt: failureAlertChannels.stoppedAt,
        integrationId: failureAlertChannels.integrationId,
      })
      .from(failureAlertChannels)
      .where(
        and(
          eq(failureAlertChannels.organizationId, organizationId),
          isNull(failureAlertChannels.workflowId)
        )
      ),
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(workflowFailureIncidents)
      .where(
        and(
          eq(workflowFailureIncidents.organizationId, organizationId),
          isNull(workflowFailureIncidents.resolvedAt)
        )
      ),
    loadUsableConnections(organizationId),
    loadEmailUsage(organizationId),
  ]);
  const usableIds = new Set(usable.map((c) => c.id));
  const channels = rows.map((row) => ({
    stoppedAt: row.stoppedAt,
    connectionMissing: !usableIds.has(row.integrationId),
  }));
  return {
    failingWorkflows: open[0]?.count ?? 0,
    unreachable: !isReachable(
      resolveRecipientEmails(policy.recipientUserIds, members),
      channels,
      capReached(usage)
    ),
    pausedUntil:
      policy.pausedUntil && policy.pausedUntil > new Date()
        ? policy.pausedUntil.toISOString()
        : null,
  };
}
