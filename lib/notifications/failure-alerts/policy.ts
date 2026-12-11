import "server-only";

import { and, eq, inArray, isNull } from "drizzle-orm";
import { db } from "@/lib/db";
import {
  failureAlertChannels,
  orgFailureAlertSettings,
  workflowFailureAlertOverrides,
} from "@/lib/db/schema";
import type {
  FailureAlertChannelKind,
  FailureAlertChannelRole,
} from "@/lib/db/schema-failure-alerts";
import {
  type OrgMember,
  reachableEmails,
} from "@/lib/notifications/org-recipients";
import {
  COUNT_ALL_FAILURES,
  type CountedFailures,
  DEFAULT_THRESHOLD,
  DEFAULT_TIME_LIMIT_MINUTES,
  isManagerRole,
  requiredManagers,
} from "./constants";

/** The org-wide rule, as stored or as the default when no row exists. */
type OrgPolicy = {
  threshold: number;
  timeLimitMinutes: number | null;
  counted: CountedFailures;
  remindDaily: boolean;
  notifyRecovery: boolean;
  /** Null: the organization's owners. */
  recipientUserIds: string[] | null;
  countingSince: Date | null;
  /** Org-wide pause (maintenance); alerts stay off until then. */
  pausedUntil: Date | null;
  pauseReason: string | null;
  pausedBy: string | null;
  pausedByUserId: string | null;
  version: number;
  isDefault: boolean;
};

export const DEFAULT_ORG_POLICY: OrgPolicy = {
  threshold: DEFAULT_THRESHOLD,
  timeLimitMinutes: DEFAULT_TIME_LIMIT_MINUTES,
  counted: COUNT_ALL_FAILURES,
  remindDaily: true,
  notifyRecovery: true,
  recipientUserIds: null,
  countingSince: null,
  pausedUntil: null,
  pauseReason: null,
  pausedBy: null,
  pausedByUserId: null,
  version: 0,
  isDefault: true,
};

export type ChannelConfig = {
  id: string;
  kind: FailureAlertChannelKind;
  integrationId: string;
  destination: string;
  role: FailureAlertChannelRole;
  stoppedAt: Date | null;
};

type WorkflowOverride = typeof workflowFailureAlertOverrides.$inferSelect;

/** What applies to one workflow once its override is laid over the org rule. */
export type EffectivePolicy = {
  threshold: number;
  timeLimitMinutes: number | null;
  counted: CountedFailures;
  remindDaily: boolean;
  notifyRecovery: boolean;
  recipientUserIds: string[] | null;
  channels: ChannelConfig[];
  workflowPausedUntil: Date | null;
  workflowPauseUntilSuccess: boolean;
  /** Turn the workflow off when its alert goes out. Never set org-wide. */
  disableWorkflow: boolean;
  /** Its own people or methods: it cannot share a grouped org message. */
  customRouting: boolean;
  /** The org-wide pause, if one is set (it may have run out). */
  orgPausedUntil: Date | null;
  countingSince: Date | null;
  source: "default" | "org" | "custom";
};

export async function loadOrgPolicy(
  organizationId: string
): Promise<OrgPolicy> {
  const [row] = await db
    .select()
    .from(orgFailureAlertSettings)
    .where(eq(orgFailureAlertSettings.organizationId, organizationId))
    .limit(1);
  if (!row) {
    // No row yet: the evaluator stamps one as ensureOrgSettings does, so nothing older counts for the new kinds.
    return {
      ...DEFAULT_ORG_POLICY,
      counted: {
        ...DEFAULT_ORG_POLICY.counted,
        newKindsSince: new Date(Date.now() - COUNTING_SLACK_MS),
      },
    };
  }
  return {
    threshold: row.threshold,
    timeLimitMinutes: row.timeLimitMinutes,
    counted: {
      external: row.countExternal,
      system: row.countSystem,
      newKindsSince: row.kindsCountedSince,
    },
    remindDaily: row.remindDaily,
    notifyRecovery: row.notifyRecovery,
    recipientUserIds: row.recipientUserIds ?? null,
    countingSince: row.countingSince,
    pausedUntil: row.pausedUntil,
    pauseReason: row.pauseReason,
    pausedBy: row.pausedBy,
    pausedByUserId: row.pausedByUserId,
    version: row.version,
    isDefault: false,
  };
}

/** Start a little early so the run that brought the org here counts. */
const COUNTING_SLACK_MS = 10 * 60 * 1000;

/** Make sure the org has a settings row and a start for the count. */
export async function ensureOrgSettings(
  organizationId: string,
  now: Date
): Promise<void> {
  const countingSince = new Date(now.getTime() - COUNTING_SLACK_MS);
  const inserted = await db
    .insert(orgFailureAlertSettings)
    .values({ organizationId, countingSince, kindsCountedSince: countingSince })
    .onConflictDoNothing()
    .returning({ organizationId: orgFailureAlertSettings.organizationId });
  if (inserted.length > 0) {
    return;
  }
  // A row saved from settings before the evaluator ever ran has no start yet.
  await db
    .update(orgFailureAlertSettings)
    .set({ countingSince })
    .where(
      and(
        eq(orgFailureAlertSettings.organizationId, organizationId),
        isNull(orgFailureAlertSettings.countingSince)
      )
    );
}

export async function loadChannels(
  organizationId: string,
  workflowId: string | null
): Promise<ChannelConfig[]> {
  const rows = await db
    .select({
      id: failureAlertChannels.id,
      kind: failureAlertChannels.kind,
      integrationId: failureAlertChannels.integrationId,
      destination: failureAlertChannels.destination,
      role: failureAlertChannels.role,
      stoppedAt: failureAlertChannels.stoppedAt,
    })
    .from(failureAlertChannels)
    .where(
      and(
        eq(failureAlertChannels.organizationId, organizationId),
        workflowId === null
          ? isNull(failureAlertChannels.workflowId)
          : eq(failureAlertChannels.workflowId, workflowId)
      )
    );
  return rows;
}

export async function loadOverride(
  workflowId: string
): Promise<WorkflowOverride | null> {
  const [row] = await db
    .select()
    .from(workflowFailureAlertOverrides)
    .where(eq(workflowFailureAlertOverrides.workflowId, workflowId))
    .limit(1);
  return row ?? null;
}

/** Lay a workflow override over the org rule. Pure, so it is testable. */
/** A workflow's kinds over the org's: null follows the org. */
export function mergeCounted(
  org: CountedFailures,
  override: Pick<WorkflowOverride, "countExternal" | "countSystem"> | null
): CountedFailures {
  return {
    external: override?.countExternal ?? org.external,
    system: override?.countSystem ?? org.system,
    newKindsSince: org.newKindsSince,
  };
}

export function mergePolicy(
  org: OrgPolicy,
  orgChannels: ChannelConfig[],
  override: WorkflowOverride | null,
  workflowChannels: ChannelConfig[]
): EffectivePolicy {
  const customised =
    override !== null &&
    (override.threshold !== null ||
      override.timeLimitMinutes !== null ||
      override.countExternal !== null ||
      override.countSystem !== null ||
      override.recipientUserIds !== null ||
      override.customChannels ||
      override.disableWorkflow);

  let timeLimitMinutes = org.timeLimitMinutes;
  if (
    override?.timeLimitMinutes !== null &&
    override?.timeLimitMinutes !== undefined
  ) {
    timeLimitMinutes =
      override.timeLimitMinutes === 0 ? null : override.timeLimitMinutes;
  }

  let source: EffectivePolicy["source"] = org.isDefault ? "default" : "org";
  if (customised) {
    source = "custom";
  }

  return {
    threshold: override?.threshold ?? org.threshold,
    timeLimitMinutes,
    counted: mergeCounted(org.counted, override),
    remindDaily: org.remindDaily,
    notifyRecovery: org.notifyRecovery,
    recipientUserIds: override?.recipientUserIds ?? org.recipientUserIds,
    channels: override?.customChannels ? workflowChannels : orgChannels,
    workflowPausedUntil: override?.pausedUntil ?? null,
    workflowPauseUntilSuccess: override?.pauseUntilSuccess ?? false,
    disableWorkflow: override?.disableWorkflow ?? false,
    customRouting:
      override !== null &&
      (override.recipientUserIds !== null || override.customChannels),
    orgPausedUntil: org.pausedUntil,
    countingSince: org.countingSince,
    source,
  };
}

export async function loadEffectivePolicy(
  organizationId: string,
  workflowId: string
): Promise<EffectivePolicy> {
  const [org, override] = await Promise.all([
    loadOrgPolicy(organizationId),
    loadOverride(workflowId),
  ]);
  const [orgChannels, workflowChannels] = await Promise.all([
    loadChannels(organizationId, null),
    override?.customChannels
      ? loadChannels(organizationId, workflowId)
      : Promise.resolve([]),
  ]);
  return mergePolicy(org, orgChannels, override, workflowChannels);
}

/** Every pause has an end (at most MAX_PAUSE_DAYS); "until it works" ends sooner if it works. */
export function isWorkflowAlertsPaused(
  policy: EffectivePolicy,
  now: Date
): boolean {
  return (
    policy.workflowPausedUntil !== null && policy.workflowPausedUntil > now
  );
}

/** Who alerts fall back to: owners who can get email, else admins who can, else the owners. */
export function fallbackManagers(members: OrgMember[]): OrgMember[] {
  for (const role of ["owner", "admin"]) {
    const reachable = members.filter((m) => m.role === role && m.deliverable);
    if (reachable.length > 0) {
      return reachable;
    }
  }
  const owners = members.filter((m) => m.role === "owner");
  return owners.length > 0 ? owners : members.filter((m) => m.role === "admin");
}

/** Whether the chosen people include an owner or admin who can get email (or any, if none can). */
export function hasReachableManager(
  recipientUserIds: string[],
  members: OrgMember[]
): boolean {
  const chosen = new Set(recipientUserIds);
  const needed = requiredManagers(members, (m) => Boolean(m.deliverable));
  return needed.length === 0 || needed.some((m) => chosen.has(m.userId));
}

/**
 * The chosen people still in the org, plus the owners (else admins) when no
 * chosen owner or admin can get email; a list everyone left becomes the owners.
 */
export function effectiveRecipientIds(
  recipientUserIds: string[] | null,
  members: OrgMember[]
): string[] | null {
  if (recipientUserIds === null) {
    return null;
  }
  const chosen = new Set(recipientUserIds);
  const kept = members.filter((m) => chosen.has(m.userId));
  const ids = kept.map((m) => m.userId);
  if (
    hasReachableManager(ids, members) &&
    kept.some((m) => isManagerRole(m.role))
  ) {
    return ids;
  }
  return [
    ...new Set([...ids, ...fallbackManagers(members).map((m) => m.userId)]),
  ];
}

/** The people a list (or the default, null) emails, by id: what delivery uses. */
export function recipientIdsFor(
  recipientUserIds: string[] | null,
  members: OrgMember[]
): string[] {
  return (
    effectiveRecipientIds(recipientUserIds, members) ??
    fallbackManagers(members).map((m) => m.userId)
  );
}

/** Reachable effective recipients, else the fallback owners or admins; empty means chat only. */
export function resolveRecipientEmails(
  recipientUserIds: string[] | null,
  members: OrgMember[]
): string[] {
  const chosen = new Set(recipientIdsFor(recipientUserIds, members));
  const emails = reachableEmails(members.filter((m) => chosen.has(m.userId)));
  return emails.length > 0
    ? emails
    : reachableEmails(fallbackManagers(members));
}

export async function loadChannelsByIds(
  ids: string[]
): Promise<Map<string, ChannelConfig>> {
  if (ids.length === 0) {
    return new Map();
  }
  const rows = await db
    .select({
      id: failureAlertChannels.id,
      kind: failureAlertChannels.kind,
      integrationId: failureAlertChannels.integrationId,
      destination: failureAlertChannels.destination,
      role: failureAlertChannels.role,
      stoppedAt: failureAlertChannels.stoppedAt,
    })
    .from(failureAlertChannels)
    .where(inArray(failureAlertChannels.id, ids));
  return new Map(rows.map((row) => [row.id, row]));
}
