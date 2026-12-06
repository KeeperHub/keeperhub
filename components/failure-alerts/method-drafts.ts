import type {
  FailureAlertChannelKind,
  FailureAlertChannelRole,
} from "@/lib/db/schema-failure-alerts";
import { MAX_CHANNELS } from "@/lib/notifications/failure-alerts/constants";
import type { ChannelView } from "@/lib/notifications/failure-alerts/view-types";

/** Shown when the list is full, by Add a method and a refused Undo. */
export const METHODS_FULL = `Up to ${MAX_CHANNELS} chat or PagerDuty methods. Remove one to add another.`;

/** A chat or PagerDuty method as a card holds it: saved (with an id) or new. */
export type DraftChannel = {
  key: string;
  id?: string;
  kind: FailureAlertChannelKind;
  integrationId: string;
  destination: string;
  role: FailureAlertChannelRole;
  /** The outcome of a test of the current target in this session. */
  testedOk?: boolean;
  /** A stopped channel put back by Undo: it is saved stopped, not live. */
  stoppedReason?: string;
  /** Opened by "Add a method": its method can still be picked. */
  fresh?: boolean;
};

export type ChannelPayload = {
  id?: string;
  kind: FailureAlertChannelKind;
  integrationId: string;
  destination: string;
  role: FailureAlertChannelRole;
  stoppedReason?: string;
};

/** A method's state as its badge shows it. */
export type MethodStatus =
  | "working"
  | "untested"
  | "failed"
  | "delivery"
  | "stopped"
  | "missing"
  | "unsaved"
  | "refused"
  | "unreachable";

/** States a method row opens itself for, so the problem is in view. */
export const BROKEN_STATUSES: readonly MethodStatus[] = [
  "failed",
  "delivery",
  "stopped",
  "missing",
  "refused",
  "unreachable",
];

const TELEGRAM_CHAT_ID = /^-?\d+$|^@[A-Za-z]\w{4,}$/;

export const CHANNEL_KINDS: FailureAlertChannelKind[] = [
  "telegram",
  "discord",
  "slack",
  "pagerduty",
];

let draftCounter = 0;
export function nextKey(): string {
  draftCounter += 1;
  return `draft-${draftCounter}`;
}

/** The card "Add a method" opens, on the first method that has a connection. */
export function newMethodDraft(
  connections: { id: string; kind: FailureAlertChannelKind }[]
): DraftChannel {
  const kind =
    CHANNEL_KINDS.find((k) => connections.some((c) => c.kind === k)) ??
    "telegram";
  return {
    key: nextKey(),
    kind,
    integrationId: connections.find((c) => c.kind === kind)?.id ?? "",
    destination: "",
    role: "always",
    fresh: true,
  };
}

export function draftFromView(view: ChannelView): DraftChannel {
  return {
    key: view.id,
    id: view.id,
    kind: view.kind,
    integrationId: view.integrationId,
    destination: view.destination,
    role: view.role,
  };
}

export function draftsFromViews(views: ChannelView[]): DraftChannel[] {
  return views.map(draftFromView);
}

export function channelPayload(channel: DraftChannel): ChannelPayload {
  const { id, kind, integrationId, destination, role, stoppedReason } = channel;
  return { id, kind, integrationId, destination, role, stoppedReason };
}

export function channelsPayload(channels: DraftChannel[]): ChannelPayload[] {
  return channels.map(channelPayload);
}

/** Discord's webhook lives in the connection, so it has no destination. */
export function needsDestination(kind: FailureAlertChannelKind): boolean {
  return kind !== "discord";
}

/** What makes two methods the same: where they send. */
export type MethodTarget = Pick<
  DraftChannel,
  "kind" | "integrationId" | "destination"
>;

/** Same place to send to: a test of one counts for the other. */
export function sameTarget(a: MethodTarget, b: MethodTarget): boolean {
  return (
    a.kind === b.kind &&
    a.integrationId === b.integrationId &&
    a.destination === b.destination
  );
}

/**
 * The list with a removed method back at its place; null if it is back already,
 * "full" at the cap. `unsaved` cards on the page count toward the cap too.
 */
export function restoreMethod<T extends MethodTarget>(
  current: T[],
  restored: T,
  index: number,
  unsaved = 0
): T[] | "full" | null {
  if (current.some((c) => sameTarget(c, restored))) {
    return null;
  }
  if (current.length + unsaved >= MAX_CHANNELS) {
    return "full";
  }
  const next = [...current];
  next.splice(Math.min(index, next.length), 0, restored);
  return next;
}

/** Differs from what was saved, or was never saved. */
export function isChannelDirty(
  draft: DraftChannel,
  saved: ChannelView | undefined
): boolean {
  if (!saved) {
    return true;
  }
  return !sameTarget(draft, saved) || draft.role !== saved.role;
}

/** A target the server would refuse anyway, caught before asking it. */
export function destinationProblem(draft: DraftChannel): string | null {
  const value = draft.destination.trim();
  if (draft.kind === "telegram" && value && !TELEGRAM_CHAT_ID.test(value)) {
    return "That is not a chat ID. Use a number such as -1001234567890, or @name for a public channel.";
  }
  return null;
}

/** The last delivery failed and nothing has been delivered since. */
function lastDeliveryFailed(view: ChannelView): boolean {
  return Boolean(
    view.lastFailedAt &&
      (!view.lastDeliveredAt || view.lastFailedAt > view.lastDeliveredAt)
  );
}

/** Could reach people right now, as far as KeeperHub knows. */
export function channelWorks(view: ChannelView): boolean {
  return !(
    view.stoppedAt ||
    view.connectionMissing ||
    lastDeliveryFailed(view)
  );
}

/** Health of the saved target, else this session's test; `connectionKnown` false = connection not listed. */
export function channelStatus(
  draft: DraftChannel,
  saved: ChannelView | undefined,
  connectionKnown: boolean
): MethodStatus {
  const missing = Boolean(draft.integrationId) && !connectionKnown;
  if (!(saved && sameTarget(draft, saved))) {
    if (missing) {
      return "missing";
    }
    // Put back stopped: it is saved stopped.
    if (draft.stoppedReason) {
      return "stopped";
    }
    return draft.testedOk === false ? "failed" : "unsaved";
  }
  if (missing || saved.connectionMissing) {
    return "missing";
  }
  if (draft.testedOk === true) {
    return "working";
  }
  if (saved.stoppedAt) {
    return "stopped";
  }
  if (draft.testedOk === false) {
    return "failed";
  }
  if (lastDeliveryFailed(saved)) {
    return "delivery";
  }
  const testedLater =
    saved.lastTestedAt &&
    (!saved.lastDeliveredAt || saved.lastTestedAt > saved.lastDeliveredAt);
  if (saved.lastTestOk === false && testedLater) {
    return "failed";
  }
  if (saved.lastDeliveredAt || saved.lastTestOk || saved.lastHealthCheckAt) {
    return "working";
  }
  return "untested";
}

/** Marks a saved stopped method so its copy or restore is saved stopped too. */
export function restoredStop(view: ChannelView): string | undefined {
  return view.stoppedAt
    ? (view.stoppedReason ?? "It stopped working.")
    : undefined;
}

/** The org's methods as a workflow's own drafts; a stopped one is copied stopped. */
export function orgMethodDrafts(channels: ChannelView[]): DraftChannel[] {
  return channels.map((c) => ({
    ...draftFromView(c),
    stoppedReason: restoredStop(c),
  }));
}

function restoredReason(
  draft: DraftChannel,
  saved: ChannelView | undefined
): string | undefined {
  if (!saved) {
    return draft.stoppedReason;
  }
  return sameTarget(draft, saved)
    ? (restoredStop(saved) ?? draft.stoppedReason)
    : undefined;
}

/** A removed method put back as a new row; stopped if its saved row was, unless it now sends elsewhere. */
export function asRestored(
  draft: DraftChannel,
  saved: ChannelView | undefined
): DraftChannel {
  return {
    ...draft,
    id: undefined,
    key: nextKey(),
    stoppedReason: restoredReason(draft, saved),
  };
}

/**
 * Methods put back by Undo. One whose own saved row is gone since (`before` held it,
 * `stored` does not) comes back new, and stopped if it was.
 */
export function restoredMethods(
  methods: DraftChannel[],
  before: ChannelView[],
  stored: ChannelView[]
): DraftChannel[] {
  return methods.map((method) => {
    const was = before.find((v) => v.id === method.id);
    return !was || stored.some((v) => v.id === method.id)
      ? method
      : asRestored(method, was);
  });
}

/** Where the methods send, as one comparable value. */
function methodKeys(channels: DraftChannel[]): string {
  return JSON.stringify(
    channels
      .map((c) =>
        JSON.stringify([c.integrationId, c.destination.trim(), c.role])
      )
      .sort()
  );
}

/** An edit of people that still follow the org: back to null (follow) when it matches the org's again. */
export function peopleDraft(
  next: string[],
  orgPeople: string[],
  storedFollows: boolean
): string[] | null {
  return storedFollows && sameIds(next, orgPeople) ? null : next;
}

/** Like peopleDraft, for methods; a saved own list stays its own until "Use the org's" is pressed. */
export function methodsDraft(
  next: DraftChannel[],
  orgChannels: ChannelView[],
  storedFollows: boolean
): DraftChannel[] | null {
  return storedFollows &&
    methodKeys(next) === methodKeys(orgMethodDrafts(orgChannels))
    ? null
    : next;
}

function sameIds(a: string[], b: string[]): boolean {
  return a.length === b.length && b.every((id) => a.includes(id));
}
