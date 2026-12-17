"use client";

import { atom, useAtomValue, useSetAtom } from "jotai";
import { BellOff, Check, Loader2 } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { timeAgo } from "@/components/settings/hub/relative-time";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { IntegrationIcon } from "@/components/ui/integration-icon";
import { Label } from "@/components/ui/label";
import { Notice, WARNING_TEXT } from "@/components/ui/notice";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  invalidateNotificationStatus,
  useAlertsEnabled,
} from "@/lib/hooks/use-notifications";
import { useOrganization } from "@/lib/hooks/use-organization";
import {
  MAX_PAUSE_DAYS,
  MAX_PAUSE_REASON,
  MAX_REMINDERS,
  MAX_THRESHOLD,
  MIN_PAUSE_REASON,
  MIN_THRESHOLD,
  REFUSALS_STOPPED_MS,
  TIME_LIMIT_OPTIONS_MINUTES,
} from "@/lib/notifications/failure-alerts/constants";
import {
  ALERTS_PAUSED,
  ORG_ALERTS_PAUSED,
  PAUSE_FOR,
  PAUSE_MAX,
  PAUSE_SUBMIT,
  PAUSE_UNTIL,
  type PauseChange,
  pauseEffect,
  pauseToast,
  reasonSentence,
} from "@/lib/notifications/failure-alerts/pause-copy";
import {
  methodText,
  refusalFixHref,
  refusalFixLink,
  type WorkflowAlertView,
} from "@/lib/notifications/failure-alerts/view-types";
import { cn } from "@/lib/utils";
import { HOUR_MS } from "@/lib/utils/duration";
import { isBundleMode, resolveSendMode } from "@/lib/web3/send-mode";
import {
  extraUnsavedAtom,
  registerExtraSave,
} from "@/lib/workflow/extra-saves";
import {
  isWorkflowEnabled,
  nodesAtom,
  propertiesPanelActiveTabAtom,
  workflowEnableToggleAtom,
} from "@/lib/workflow/store";
import { fetchView } from "./api";
import { ChannelListEditor } from "./channel-list-editor";
import { EmailText, TextWithEmails } from "./email-text";
import { FailureKindsField, failureKindsText } from "./failure-kinds";
import { focusInPlace } from "./focus-in-place";
import {
  FUNDS_RULE,
  failedRuns,
  formatWhen,
  incidentTitle,
  TOUCH_TARGET,
  timeLimitLabel,
  toLocalInput,
} from "./format";
import { memberLabel, pauseSentence } from "./member-label";
import { EmailMethodCard } from "./method-card";
import {
  channelsPayload,
  type DraftChannel,
  draftsFromViews,
  methodsDraft,
  needsDestination,
  orgMethodDrafts,
  peopleDraft,
  restoredMethods,
} from "./method-drafts";
import { NotificationHistory } from "./notification-history";
import { AlertsSwitch, ChangePauseLink } from "./pause-alerts";
import {
  NETWORK_REFUSAL,
  refusalFrom,
  SaveError,
  type SaveRefusal,
} from "./save-state";

// Whether the workflow has a step sent as a bundle; re-renders only when that flips.
const hasBundleStepAtom = atom((get) =>
  get(nodesAtom).some(
    (node) =>
      node.data?.config !== undefined &&
      isBundleMode(resolveSendMode(node.data.config))
  )
);

type Loaded = WorkflowAlertView & { canManage: boolean };
/** The workflow's own people and methods as they were when "Use the org's" was pressed. */
type OwnLists = {
  people: string[] | null;
  methods: DraftChannel[] | null;
  ownBefore: WorkflowAlertView["override"]["channels"];
};
type Panel = null | "pause";
const NOT_UNDONE_CLOSED =
  "Not undone: the Alerts section was closed. Open it again to change who gets alerts.";
const NOT_UNDONE_CHANGED = "Not undone: the alert rules changed since.";
/** How long a failed Undo stays offered again. */
const UNDO_RETRY_MS = 30_000;
/** A method can be saved once it has a connection (and a chat, channel or service). */
const methodReady = (c: DraftChannel): boolean =>
  Boolean(
    c.integrationId && (!needsDestination(c.kind) || c.destination.trim())
  );
/** Focus left with a toast (or went nowhere), not into a field in use. */
const focusLost = (): boolean => {
  const active = document.activeElement;
  return (
    !active ||
    active === document.body ||
    active.closest("[data-sonner-toaster]") !== null
  );
};
/** Custom rules save this long after the last edit. */
const AUTOSAVE_MS = 1500;

// One id for every save toast, so "paused" then "resumed" replace each other
// instead of stacking over the panel's buttons.
const SAVE_TOAST = "workflow-failure-alerts-save";

/** The first thing to focus when a panel opens. */
const FOCUSABLE = "button:not([disabled]), input:not([disabled])";

/** Footer links stay at least 44px tall below sm, for a thumb. */
const FOOTER_LINK =
  "inline-flex min-h-11 items-center text-foreground underline underline-offset-4 sm:min-h-0";
const REFRESH_TOAST = "failure-alerts-refresh";
const STATUS_NOT_REFRESHED =
  "The methods' status could not be refreshed. Reload to see it.";

/** Panel buttons wrap their label instead of overflowing a narrow panel; 44px tall on touch. */
const WRAP_BUTTON =
  "h-auto min-h-8 min-w-0 max-w-full whitespace-normal pointer-coarse:min-h-11";
const PAUSE_CHOICES: { id: string; label: string; ms: number | "success" }[] = [
  { id: "1h", label: "1 hour", ms: HOUR_MS },
  { id: "24h", label: "24 hours", ms: 24 * HOUR_MS },
  { id: "7d", label: "7 days", ms: 7 * 24 * HOUR_MS },
  {
    id: "success",
    label: `Until it works again (up to ${MAX_PAUSE_DAYS} days)`,
    ms: "success",
  },
];

function describeTimeLimit(minutes: number | null): string {
  return minutes ? ` or ${timeLimitLabel(minutes)} of failing` : "";
}

/** The org rules alone, as the Org rules tab shows them even while this workflow has its own. */
/** The org's alert people, as the org rules show them. */
function orgEmails(view: Loaded): string[] {
  return view.members
    .filter((m) => m.reachable && view.org.recipientUserIds.includes(m.userId))
    .map(memberLabel);
}

/** The org's reminder and recovery settings, shown with the labels Settings > Alerts uses. */
function OrgToggles({
  remindDaily,
  notifyRecovery,
  note,
}: {
  remindDaily: boolean;
  notifyRecovery: boolean;
  note?: string;
}): React.ReactElement {
  const rows = [
    {
      id: "remind",
      on: remindDaily,
      label: `Remind once a day while it keeps failing (up to ${MAX_REMINDERS} days)`,
    },
    {
      id: "recovery",
      on: notifyRecovery,
      label: "Tell people when it works again",
    },
  ];
  return (
    <div className="space-y-1.5">
      {rows.map((row) => (
        <div className="flex items-center gap-2" key={row.id}>
          <Checkbox
            aria-readonly="true"
            checked={row.on}
            disabled
            id={`wf-org-${row.id}`}
          />
          <Label
            className="font-normal text-xs peer-disabled:opacity-100"
            htmlFor={`wf-org-${row.id}`}
          >
            {row.label}
          </Label>
        </div>
      ))}
      {note && <p className="text-muted-foreground text-xs">{note}</p>}
    </div>
  );
}

/** Who gets alerts and When to alert, read-only, as Settings > Alerts lays them out. */
function RulesView({
  threshold,
  timeLimitMinutes,
  countExternal,
  countSystem,
  disableWorkflow,
  remindDaily,
  notifyRecovery,
  emails,
  channels,
  hasBundleStep,
}: {
  // The workflow has a step sent as a bundle, so Not landed runs can happen.
  hasBundleStep: boolean;
  threshold: number;
  timeLimitMinutes: number | null;
  countExternal: boolean;
  countSystem: boolean;
  disableWorkflow: boolean;
  remindDaily: boolean;
  notifyRecovery: boolean;
  emails: string[];
  channels: Loaded["org"]["channels"];
}): React.ReactElement {
  return (
    <div className="space-y-4" data-testid="failure-alerts-rules-view">
      <section className="space-y-2.5">
        <h3 className="font-semibold text-sm">Who gets alerts</h3>
        <div className="space-y-1">
          <h4 className="font-medium text-xs">Email</h4>
          {emails.length > 0 ? (
            // One per line, as in Setup, so no address is split mid-way.
            <ul className="space-y-0.5 text-xs">
              {emails.map((email) => (
                <li key={email}>
                  <EmailText email={email} />
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-xs">Nobody can be emailed.</p>
          )}
        </div>
        <div className="space-y-1">
          <h4 className="font-medium text-xs">Methods</h4>
          {channels.length > 0 ? (
            <ul className="space-y-1">
              {channels.map((c) => (
                <li
                  className="flex min-w-0 items-center gap-1.5 text-xs"
                  key={c.id}
                >
                  <IntegrationIcon
                    className="size-4 shrink-0"
                    integration={c.kind}
                  />
                  <span className="min-w-0 break-words">
                    {methodText(c.kind, c.destination, c.connectionName)}
                    {c.role === "backup" ? ", backup" : ""}
                    {c.stoppedAt ? ", stopped working" : ""}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-muted-foreground text-xs">Email only.</p>
          )}
        </div>
      </section>
      <section className="space-y-1.5 border-t pt-3">
        <h3 className="font-semibold text-sm">When to alert</h3>
        <p>
          Alert after <span className="font-semibold">{threshold}</span> failed
          run{threshold === 1 ? "" : "s"} in a row
        </p>
        {hasBundleStep && (
          <p
            className="text-muted-foreground text-xs"
            data-testid="failure-alerts-not-landed-rule"
          >
            or warn after {threshold} Not landed run
            {threshold === 1 ? "" : "s"} in a row (bundles not included)
          </p>
        )}
        <p>
          {timeLimitMinutes ? (
            <>
              or when it has been failing for{" "}
              <span className="font-semibold">
                {timeLimitLabel(timeLimitMinutes)}
              </span>
            </>
          ) : (
            <span className="text-muted-foreground">No time limit</span>
          )}
        </p>
        <p className="text-xs" data-testid="failure-alerts-kinds-view">
          Counts{" "}
          <span className="font-semibold">
            {failureKindsText({ countExternal, countSystem })}
          </span>{" "}
          failed runs
        </p>
        {disableWorkflow && (
          <p className="text-xs">
            Disables this workflow when it reaches the limit.
          </p>
        )}
        <OrgToggles notifyRecovery={notifyRecovery} remindDaily={remindDaily} />
      </section>
    </div>
  );
}

/** The same last line on both tabs: in use, or a button that makes it so. */
function TabFooter({
  inUse,
  children,
}: {
  inUse: boolean;
  children?: React.ReactNode;
}): React.ReactElement {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3">
      {inUse ? (
        <span
          className="flex items-center gap-1.5 font-medium text-keeperhub-green-dark text-xs"
          data-testid="failure-alerts-in-use"
        >
          <Check aria-hidden="true" className="size-3.5" />
          Used by this workflow
        </span>
      ) : (
        <span className="text-muted-foreground text-xs">
          Not used by this workflow
        </span>
      )}
      {children}
    </div>
  );
}

/** "1 more failed run" before the alert, for a workflow that turns itself off. */
function runsLeft(view: Loaded): string {
  const left = Math.max(view.effective.threshold - view.status.failures, 1);
  return `${left} more failed run${left === 1 ? "" : "s"}`;
}

type PanelIncident = NonNullable<Loaded["status"]["incident"]>;

/** What happens next for a workflow failing below its limit. */
function failingNext(view: Loaded, paused: boolean): string {
  // A pause never hides the turn-off, so that comes first.
  if (view.override.disableWorkflow) {
    return `${runsLeft(view)} and KeeperHub alerts your team and turns this workflow off${paused ? ", even while its alerts are paused" : ""}.`;
  }
  if (paused) {
    return `${pauseEffect("workflow")} while its alerts are paused. Failures since the pause are reported when it ends.`;
  }
  return `The alert goes out at ${failedRuns(view.effective.threshold)}${describeTimeLimit(view.effective.timeLimitMinutes)}.`;
}

/** Who heard about it. */
function alertLine(incident: PanelIncident): React.ReactNode {
  if (incident.deliveredTo.length === 0) {
    return `Alert queued ${timeAgo(incident.openedAt)}, not delivered yet.`;
  }
  // Each address breaks only before its "@", never mid-word.
  return (
    <>
      Alert sent {timeAgo(incident.openedAt)} to{" "}
      {incident.deliveredTo.map((to, i) => (
        // Two methods can share a label (Discord has no destination).
        // biome-ignore lint/suspicious/noArrayIndexKey: labels can repeat; the list is fixed per render
        <span key={`${i}:${to}`}>
          {i > 0 && ", "}
          <EmailText email={to} />
        </span>
      ))}
      .
    </>
  );
}

/** Nothing has tried to run for a day: reminders stopped, and nothing will recover it on its own. */
function refusalsStopped(lastRefusedAt: string | null): boolean {
  return (
    lastRefusedAt !== null &&
    Date.now() - new Date(lastRefusedAt).getTime() >= REFUSALS_STOPPED_MS
  );
}

function isPausedView(view: Loaded): boolean {
  return Boolean(view.override.pausedUntil || view.override.pauseUntilSuccess);
}

const ALERTS_NOT_SAVED =
  "The alert rule change was not saved. Open Alerts for this workflow to try again.";
// After the panel closes nothing is kept, so these say what the workflow still uses.
const ALERTS_DROPPED =
  "Your unfinished alert rule change was dropped. This workflow keeps its saved rules.";
const ALERTS_LOST =
  "Your alert rule change could not be saved. This workflow keeps its saved rules.";

/** "Alerts" in a workflow's Properties: the rule, what is failing, pause and change. */
export function WorkflowFailureAlerts({
  workflowId,
  triggerType,
}: {
  workflowId: string;
  /** The trigger as edited, so switching to Manual updates without a save. */
  triggerType: string | undefined;
}): React.ReactElement | null {
  const [view, setView] = useState<Loaded | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [panel, setPanel] = useState<Panel>(null);
  const [saving, setSaving] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [saveError, setSaveError] = useState<SaveRefusal | null>(null);
  const { organization } = useOrganization();
  const alertsEnabled = useAlertsEnabled(organization?.id);
  const setActiveTab = useSetAtom(propertiesPanelActiveTabAtom);
  const enableToggle = useAtomValue(workflowEnableToggleAtom);
  const enabled = useAtomValue(isWorkflowEnabled);
  const hasBundleStep = useAtomValue(hasBundleStepAtom);

  const [threshold, setThreshold] = useState("");
  const [timeLimit, setTimeLimit] = useState("org");
  // Null while they follow the org; the editors then show the org's.
  const [customRecipients, setCustomRecipients] = useState<string[] | null>(
    null
  );
  const [customChannels, setCustomChannels] = useState<DraftChannel[] | null>(
    null
  );
  // "Use the org's people and methods" was pressed and not saved yet: edits compare with the org's.
  const [followChosen, setFollowChosen] = useState(false);
  // Goes up on each press, so only a save sent after the latest one clears followChosen.
  const followGenRef = useRef(0);
  const [pauseDate, setPauseDate] = useState("");
  const [pauseChoice, setPauseChoice] = useState<string | null>(null);
  const [pauseReason, setPauseReason] = useState("");
  const [disableWorkflow, setDisableWorkflow] = useState(false);
  // Null follows the org's choice.
  const [countExternal, setCountExternal] = useState<boolean | null>(null);
  const [countSystem, setCountSystem] = useState<boolean | null>(null);
  // The tab on screen; the rules in use are marked on their tab.
  const [tab, setTab] = useState<"org" | "custom">("org");
  const panelRef = useRef<HTMLDivElement>(null);
  const followLinesRef = useRef<HTMLDivElement>(null);
  const orgTabRef = useRef<HTMLButtonElement>(null);
  // For an Undo toast that outlives this workflow or a newer edit; stamp goes up on each rules switch and link click.
  const undoGuardRef = useRef({ url: "", following: false, stamp: 0 });
  // False once the panel is gone, so a late Undo says it did nothing.
  const mountedRef = useRef(true);
  const saveErrorRef = useRef<SaveRefusal | null>(null);
  // Sets the ref with the state, so code right after a save reads it without a render.
  const showSaveError = useCallback((refusal: SaveRefusal | null): void => {
    saveErrorRef.current = refusal;
    setSaveError(refusal);
  }, []);
  const pauseButtonRef = useRef<HTMLButtonElement>(null);
  // Which button opened the panel, to give focus back to when it closes.
  const openerRef = useRef<Panel>(null);
  // The custom rules as edited, kept current each render for the autosave.
  const autosaveRef = useRef<{
    key: string;
    dirty: boolean;
    ready: boolean;
    save: () => Promise<boolean>;
    /** Its last save failed: not sent again until it changes. */
    failed: boolean;
    /** Sends the draft at once, outside the queue, for a page that is going away. */
    sendNow: () => void;
  } | null>(null);
  const setWorkflowUnsaved = useSetAtom(extraUnsavedAtom);
  // Saves go out one after another, each on the version the last one returned.
  const viewRef = useRef<Loaded | null>(null);
  const queueRef = useRef<Promise<unknown>>(Promise.resolve());
  const inFlightRef = useRef(0);
  const timerRef = useRef<number | null>(null);
  // The draft key last saved, so a page going away does not send it twice.
  const savedKeyRef = useRef<string | null>(null);
  const draftSaveRef = useRef<{
    key: string;
    done: Promise<boolean>;
    /** Its request has gone out (it may still wait behind another save). */
    started: boolean;
  } | null>(null);
  // The draft "Use org rules" is dropping; nothing may send it after that.
  const droppedKeyRef = useRef<string | null>(null);
  const sourceRef = useRef<string | null>(null);
  // The custom rules as last refused, so the panel offers a retry, not a wait.
  const [failedKey, setFailedKey] = useState<string | null>(null);
  // A failed switch to the org rules is retried by pressing it again, not here.
  const [failedReset, setFailedReset] = useState(false);

  const url = `/api/workflows/${encodeURIComponent(workflowId)}/failure-alerts`;

  const showView = useCallback((next: Loaded) => {
    viewRef.current = next;
    setView(next);
  }, []);

  const apply = useCallback(
    (next: Loaded) => {
      showView(next);
      // The stored rules were replaced: no earlier save stands for the drafts any more.
      savedKeyRef.current = null;
      setFailedKey(null);
      // The tab follows the rules in use only when they change, not on every save.
      if (sourceRef.current !== next.effective.source) {
        sourceRef.current = next.effective.source;
        setTab(next.effective.source === "custom" ? "custom" : "org");
      }
      setThreshold(
        next.override.threshold ? String(next.override.threshold) : ""
      );
      let limit = "org";
      if (next.override.timeLimitMinutes === 0) {
        limit = "off";
      } else if (next.override.timeLimitMinutes) {
        limit = String(next.override.timeLimitMinutes);
      }
      setTimeLimit(limit);
      setCountExternal(next.override.countExternal);
      setCountSystem(next.override.countSystem);
      setCustomRecipients(next.override.recipientUserIds);
      setFollowChosen(false);
      setDisableWorkflow(next.override.disableWorkflow);
      setCustomChannels(
        next.override.customChannels
          ? draftsFromViews(next.override.channels)
          : null
      );
    },
    [showView]
  );

  const load = useCallback(
    async (isActive: () => boolean = () => true): Promise<void> => {
      setLoadFailed(false);
      try {
        const body = await fetchView<Loaded>(url);
        if (isActive()) {
          apply(body);
        }
      } catch {
        if (isActive()) {
          setLoadFailed(true);
        }
      }
    },
    [apply, url]
  );

  useEffect(() => {
    // No loads until alerts are known to be on for the org.
    if (alertsEnabled !== true) {
      return;
    }
    let active = true;
    load(() => active).catch(() => undefined);
    return () => {
      active = false;
    };
  }, [load, alertsEnabled]);

  useEffect(() => {
    if (panel) {
      focusInPlace(panelRef.current?.querySelector<HTMLElement>(FOCUSABLE));
      return;
    }
    const opener = openerRef.current;
    openerRef.current = null;
    if (opener === "pause") {
      focusInPlace(pauseButtonRef.current);
    }
  }, [panel]);

  // Escape closes the pause panel like Cancel; a native listener, so a portalled
  // select's Escape closes only that list.
  useEffect(() => {
    const element = panelRef.current;
    if (!(panel && element && view)) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") {
        return;
      }
      event.preventDefault();
      showSaveError(null);
      setPanel(null);
    };
    element.addEventListener("keydown", onKeyDown);
    return () => element.removeEventListener("keydown", onKeyDown);
  }, [panel, view, showSaveError]);

  // Custom rules save themselves a moment after the last edit, like the rest
  // of the workflow; the toolbar's Save sends them at once.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the drafts are the trigger; the ref holds what to save
  useEffect(() => {
    const pending = autosaveRef.current;
    setWorkflowUnsaved(pending?.dirty === true);
    if (!pending?.dirty) {
      return;
    }
    if (!pending.ready) {
      return;
    }
    const timer = window.setTimeout(() => {
      timerRef.current = null;
      autosaveRef.current
        ?.save()
        .then((ok) => {
          // The status line can sit below the fold; a failure must be seen.
          if (!ok) {
            toast.error("Alert rules not saved", {
              id: SAVE_TOAST,
              description: "The Alerts section says why, with Try again.",
            });
          }
        })
        .catch(() => undefined);
    }, AUTOSAVE_MS);
    timerRef.current = timer;
    return () => {
      window.clearTimeout(timer);
      if (timerRef.current === timer) {
        timerRef.current = null;
      }
    };
  }, [
    threshold,
    timeLimit,
    countExternal,
    countSystem,
    customRecipients,
    customChannels,
    disableWorkflow,
  ]);

  // Resolves true once the custom rules are saved; an unfinished draft stays
  // unsaved here, and a failed save says so wherever the user is.
  useEffect(
    () =>
      registerExtraSave(async () => {
        const pending = autosaveRef.current;
        if (!pending?.dirty) {
          return true;
        }
        if (!pending.ready) {
          return false;
        }
        const ok = await pending.save();
        if (!ok) {
          toast.error(ALERTS_NOT_SAVED, { id: SAVE_TOAST });
        }
        return ok;
      }),
    []
  );

  // A reload or closed tab inside the autosave delay asks first, as Settings does, and tries
  // to send the edit; a request from a page going away is not guaranteed to leave.
  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent): void => {
      const pending = autosaveRef.current;
      if (!pending?.dirty) {
        return;
      }
      // Send it while the page is alive: a request started as the page goes is not sure to leave.
      // Behind a save still running it goes at once (a stale version is refused, never overwrites).
      if (pending.ready && !pending.failed) {
        if (inFlightRef.current > 0) {
          pending.sendNow();
        } else {
          pending.save().catch(() => undefined);
        }
      }
      event.preventDefault();
    };
    const onPageHide = (): void => {
      const pending = autosaveRef.current;
      if (pending?.dirty && pending.ready) {
        pending.sendNow();
      }
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      window.removeEventListener("beforeunload", onBeforeUnload);
      window.removeEventListener("pagehide", onPageHide);
    };
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // What a late Undo checks, kept current after each render.
  useEffect(() => {
    undoGuardRef.current.url = url;
    undoGuardRef.current.following =
      customRecipients === null && customChannels === null;
  });

  // Leaving the panel (another node picked) sends a pending edit at once.
  useEffect(
    () => () => {
      const pending = autosaveRef.current;
      if (!pending?.dirty) {
        return;
      }
      if (!pending.ready) {
        // The panel is gone, so an unfinished edit cannot be kept; say so.
        setWorkflowUnsaved(false);
        toast.error(ALERTS_DROPPED, { id: SAVE_TOAST });
        return;
      }
      pending
        .save()
        .then((ok) => {
          if (!ok) {
            toast.error(ALERTS_LOST, { id: SAVE_TOAST });
          }
        })
        .catch(() => undefined)
        .finally(() => setWorkflowUnsaved(false));
    },
    // A Jotai setter never changes, so this still runs only on unmount.
    [setWorkflowUnsaved]
  );

  const openPanel = (next: Exclude<Panel, null>): void => {
    openerRef.current = next;
    setPanel(next);
  };

  // Connections, and stored methods' health; drafts and the version stay.
  // A failed refresh says so once, for a Test and a new connection alike.
  const refreshConnections = useCallback(async (): Promise<void> => {
    let body: Loaded;
    try {
      body = await fetchView<Loaded>(url);
    } catch {
      toast.error(STATUS_NOT_REFRESHED, { id: REFRESH_TOAST });
      return;
    }
    const prev = viewRef.current;
    if (prev) {
      // Methods' health only from the same version: an older reply must not undo a save.
      const sameVersion = body.version === prev.version;
      showView({
        ...prev,
        connections: body.connections,
        unsharedConnections: body.unsharedConnections,
        // The org's people and methods are shown while this workflow follows them.
        org: {
          ...prev.org,
          recipientUserIds: body.org.recipientUserIds,
          channels: body.org.channels,
          unreachable: body.org.unreachable,
        },
        effective: sameVersion ? body.effective : prev.effective,
        override: sameVersion
          ? {
              ...prev.override,
              channels: prev.override.channels.map(
                (c) => body.override.channels.find((n) => n.id === c.id) ?? c
              ),
            }
          : prev.override,
      });
    }
  }, [showView, url]);

  // Hidden where alerts are not switched on, and until that is known.
  if (alertsEnabled !== true) {
    return null;
  }

  if (!view) {
    return (
      <div className="space-y-2">
        <Label className="ml-1">Alerts</Label>
        {loadFailed ? (
          <Notice role="alert" tone="danger">
            <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
              Could not load alert settings.
              <Button
                className="h-auto px-0 text-xs"
                onClick={() => load()}
                type="button"
                variant="link"
              >
                Try again
              </Button>
            </span>
          </Notice>
        ) : (
          <div className="flex items-center gap-2 text-muted-foreground text-xs">
            <Loader2 className="size-3.5 animate-spin" />
            Loading
          </div>
        )}
      </div>
    );
  }

  const applies = Boolean(triggerType && triggerType !== "Manual");
  const canManage = view.canManage;
  const paused = isPausedView(view);
  const custom = view.effective.source === "custom";
  // Off because its alert turned it off, and not turned back on since.
  const disabledAt = view.status.incident?.workflowDisabledAt ?? null;
  const reenabledAt = view.status.incident?.workflowReenabledAt ?? null;
  const disabledByAlert =
    disabledAt !== null &&
    (reenabledAt === null || reenabledAt < disabledAt) &&
    !enabled;
  // The fix link the alert carries; none when the workflow cannot run.
  const fix = view.status.incident?.refused
    ? refusalFixLink(view.status.incident.refusedReason)
    : null;
  const thresholdInvalid =
    threshold.trim() !== "" &&
    !(
      Number.isInteger(Number(threshold)) &&
      Number(threshold) >= MIN_THRESHOLD &&
      Number(threshold) <= MAX_THRESHOLD
    );

  /** The pause exactly as stored: the server sees it unchanged, so it is never re-announced. */
  const keptPause = (latest: Loaded): Record<string, unknown> => ({
    pausedUntil: latest.override.pausedUntil,
    pauseUntilSuccess: latest.override.pauseUntilSuccess,
    pauseReason: latest.override.pauseReason,
  });
  /** The override as stored, so a pause change keeps the custom fields. */
  const storedOverride = (latest: Loaded): Record<string, unknown> => ({
    threshold: latest.override.threshold,
    timeLimitMinutes: latest.override.timeLimitMinutes,
    countExternal: latest.override.countExternal,
    countSystem: latest.override.countSystem,
    recipientUserIds: latest.override.recipientUserIds,
    customChannels: latest.override.customChannels,
    channels: channelsPayload(draftsFromViews(latest.override.channels)),
    disableWorkflow: latest.override.disableWorkflow,
  });
  const orgPause =
    view.org.pause && new Date(view.org.pause.until).getTime() > Date.now()
      ? view.org.pause
      : null;

  /** Resolves once no save is queued or running. */
  const savesSettled = async (): Promise<void> => {
    const pending = queueRef.current;
    await pending.catch(() => undefined);
    if (queueRef.current !== pending) {
      await savesSettled();
    }
  };

  const cancelAutosave = (): void => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  /** Queues a save; the body is built from the view as the last save left it. */
  const put = (
    body: (latest: Loaded) => Record<string, unknown>,
    /** The success toast, or one picked from what the server says changed. */
    done: string | null | ((pauseChange: PauseChange) => string),
    options: {
      /** The draft sent; its answer resets the drafts only if still current. */
      sentKey?: string;
      /** Reset the drafts to the answer (switching which rules are in use). */
      reset?: boolean;
      /** Called when its request goes out, after any save queued ahead of it. */
      onStart?: () => void;
      /** Called with the refusal when the save fails. */
      onRefused?: (refusal: SaveRefusal) => void;
    } = {}
  ): Promise<boolean> => {
    inFlightRef.current += 1;
    setSaving(true);
    showSaveError(null);
    const run = async (): Promise<boolean> => {
      const latest = viewRef.current ?? view;
      options.onStart?.();
      try {
        const res = await fetch(url, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...body(latest), version: latest.version }),
          // Outlives the page, for a save started as it is being left.
          keepalive: true,
        });
        const data = (await res.json().catch(() => ({}))) as Loaded & {
          error?: string;
          pauseChange?: PauseChange;
        };
        if (!res.ok) {
          const refusal = refusalFrom(res.status, data.error);
          showSaveError(refusal);
          options.onRefused?.(refusal);
          return false;
        }
        // An edit made while this was saving stays on screen and saves next.
        const current = autosaveRef.current;
        const keepDrafts =
          options.sentKey === undefined
            ? !options.reset && current?.dirty === true
            : options.sentKey !== current?.key;
        if (keepDrafts) {
          showView(data);
        } else {
          apply(data);
        }
        invalidateNotificationStatus(organization?.id);
        const message =
          typeof done === "function" ? done(data.pauseChange ?? null) : done;
        if (message) {
          toast.success(message, { id: SAVE_TOAST });
        }
        return true;
      } catch {
        showSaveError(NETWORK_REFUSAL);
        options.onRefused?.(NETWORK_REFUSAL);
        return false;
      } finally {
        inFlightRef.current -= 1;
        if (inFlightRef.current === 0) {
          setSaving(false);
        }
      }
    };
    const next = queueRef.current.then(run);
    queueRef.current = next;
    return next;
  };

  const reasonOk =
    pauseReason.trim().length >= MIN_PAUSE_REASON &&
    pauseReason.trim().length <= MAX_PAUSE_REASON;
  const choiceOk =
    pauseChoice !== null && (pauseChoice !== "date" || pauseDate !== "");

  /** Pauses (or extends) with a reason; the server tells everyone before it takes effect. */
  const pause = async (): Promise<void> => {
    const choice = PAUSE_CHOICES.find((c) => c.id === pauseChoice);
    if (!(reasonOk && choiceOk)) {
      return;
    }
    let pausedUntil: string | null = null;
    if (pauseChoice === "date") {
      pausedUntil = new Date(pauseDate).toISOString();
    } else if (choice && choice.ms !== "success") {
      pausedUntil = new Date(Date.now() + choice.ms).toISOString();
    }
    sendPendingDraft();
    const ok = await put(
      (latest) => ({
        ...storedOverride(latest),
        pausedUntil,
        pauseUntilSuccess: choice?.ms === "success",
        pauseReason: pauseReason.trim(),
      }),
      (change) => pauseToast(change, "pause")
    );
    if (ok) {
      setPanel(null);
      setPauseChoice(null);
      setPauseReason("");
      setPauseDate("");
    }
  };

  const resume = async (): Promise<void> => {
    sendPendingDraft();
    await put(storedOverride, (change) => pauseToast(change, "resume"));
  };

  const timeLimitValue = (): number | null => {
    if (timeLimit === "off") {
      return 0;
    }
    return timeLimit === "org" ? null : Number(timeLimit);
  };
  /** The custom rules as edited, in the shape the save takes. */
  const draftRules = {
    threshold: threshold.trim() ? Number(threshold) : null,
    timeLimitMinutes: timeLimitValue(),
    countExternal,
    countSystem,
    recipientUserIds: customRecipients,
    customChannels: customChannels !== null,
    channels: customChannels ? channelsPayload(customChannels) : [],
    disableWorkflow,
  };
  const savedRules = {
    threshold: view.override.threshold,
    timeLimitMinutes: view.override.timeLimitMinutes,
    countExternal: view.override.countExternal,
    countSystem: view.override.countSystem,
    recipientUserIds: view.override.recipientUserIds,
    customChannels: view.override.customChannels,
    channels: view.override.customChannels
      ? channelsPayload(draftsFromViews(view.override.channels))
      : [],
    disableWorkflow: view.override.disableWorkflow,
  };
  const draftKey = JSON.stringify(draftRules);
  const kindsFollow = countExternal === null && countSystem === null;
  /** A change back to the org's choice keeps following it, while the saved rules follow it too. */
  const changeKinds = (next: {
    countExternal: boolean;
    countSystem: boolean;
  }): void => {
    const storedFollows =
      view.override.countExternal === null &&
      view.override.countSystem === null;
    const sameAsOrg =
      next.countExternal === view.org.countExternal &&
      next.countSystem === view.org.countSystem;
    setCountExternal(storedFollows && sameAsOrg ? null : next.countExternal);
    setCountSystem(storedFollows && sameAsOrg ? null : next.countSystem);
  };
  // Edits that match the org's go back to following it, unless an own list is saved and kept.
  const peopleFollow = followChosen || view.override.recipientUserIds === null;
  const methodsFollow = followChosen || !view.override.customChannels;
  const shownPeople = customRecipients ?? view.org.recipientUserIds;
  const shownMethods = customChannels ?? orgMethodDrafts(view.org.channels);
  const rulesDirty =
    custom && canManage && draftKey !== JSON.stringify(savedRules);
  // A new method waits until it has a connection (and a chat, channel or service).
  const methodsReady = (customChannels ?? []).every(methodReady);
  const rulesReady = !thresholdInvalid && methodsReady;

  /** The custom rules as edited, with the pause as stored, for any save of the draft. */
  const draftBody = (latest: Loaded): Record<string, unknown> => ({
    ...draftRules,
    ...keptPause(latest),
  });

  const saveDraft = (): Promise<boolean> => {
    cancelAutosave();
    const key = draftKey;
    const followGen = followChosen ? followGenRef.current : null;
    if (droppedKeyRef.current === key) {
      return Promise.resolve(true);
    }
    // The timer and the toolbar Save can ask for the same draft; send it once.
    if (draftSaveRef.current?.key === key) {
      return draftSaveRef.current.done;
    }
    const done = put(draftBody, null, {
      sentKey: key,
      onStart: () => {
        if (draftSaveRef.current?.key === key) {
          draftSaveRef.current.started = true;
        }
      },
    }).then((ok) => {
      if (draftSaveRef.current?.key === key) {
        draftSaveRef.current = null;
      }
      if (ok) {
        savedKeyRef.current = key;
        // Saved after the press: the stored rules now say whether it follows.
        if (followGen === followGenRef.current) {
          setFollowChosen(false);
        }
      }
      setFailedKey(ok ? null : key);
      setFailedReset(false);
      if (ok && key === autosaveRef.current?.key) {
        setWorkflowUnsaved(false);
      }
      return ok;
    });
    draftSaveRef.current = { key, done, started: false };
    return done;
  };
  autosaveRef.current = {
    key: draftKey,
    dirty: rulesDirty,
    ready: rulesReady,
    save: saveDraft,
    failed: failedKey === draftKey,
    // Best effort: skips a draft whose request is out, saved, failed or dropped; one still queued
    // behind another save goes now (a stale version gets 409).
    sendNow: () => {
      if (
        (draftSaveRef.current?.key === draftKey &&
          draftSaveRef.current.started) ||
        savedKeyRef.current === draftKey ||
        failedKey === draftKey ||
        droppedKeyRef.current === draftKey
      ) {
        return;
      }
      const latest = viewRef.current ?? view;
      fetch(url, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...draftBody(latest),
          version: latest.version,
        }),
        keepalive: true,
      }).catch(() => undefined);
    },
  };

  /** Before a pause change, a finished edit goes out first so neither undoes the other. */
  const sendPendingDraft = (): void => {
    if (rulesDirty && rulesReady) {
      saveDraft().catch(() => undefined);
    } else {
      cancelAutosave();
    }
  };

  /** Picking Custom rules saves the org's values as this workflow's own; people and methods follow the org until changed. */
  const switchToCustom = async (): Promise<void> => {
    cancelAutosave();
    const ok = await put(
      (latest) => ({
        threshold: latest.org.threshold,
        timeLimitMinutes: latest.org.timeLimitMinutes ?? 0,
        countExternal: null,
        countSystem: null,
        recipientUserIds: null,
        customChannels: false,
        channels: [],
        disableWorkflow: false,
        ...keptPause(latest),
      }),
      "This workflow now has its own rules",
      { reset: true }
    );
    if (ok) {
      undoGuardRef.current.stamp += 1;
    }
  };

  /** Saves the own people and methods back after a switch to the org rules dropped them. */
  const putOwnBack = async (own: OwnLists, stamp: number): Promise<void> => {
    // An unfinished new method cannot be saved; the rest still can.
    const finished = own.methods?.filter(methodReady) ?? null;
    const leftOut = (own.methods?.length ?? 0) - (finished?.length ?? 0);
    // Only unfinished methods of its own: it keeps the org's, not none. An empty own list stays.
    const orgMethods = leftOut > 0 && finished?.length === 0;
    const methods = orgMethods ? null : finished;
    let unfinished = "";
    if (leftOut > 0) {
      unfinished =
        leftOut === 1
          ? " The unfinished method was not saved."
          : ` The ${leftOut} unfinished methods were not saved.`;
    }
    if (own.people === null && methods === null) {
      toast(
        leftOut === 1
          ? "Not undone: its only method of its own was not finished, so it was not saved."
          : `Not undone: none of its ${leftOut} methods of its own was finished, so none was saved.`,
        { id: SAVE_TOAST }
      );
      return;
    }
    const people = own.people === null ? "" : "own people ";
    let back = "This workflow's own people and methods are back";
    if (methods === null) {
      back = "This workflow's own people are back, with the org's methods";
    } else if (methods.length === 0) {
      back = people
        ? "This workflow's own people are back, with no chat or PagerDuty methods"
        : "This workflow is back to no chat or PagerDuty methods";
    } else if (!people) {
      back = "This workflow's own methods are back";
    }
    toast.loading("Putting them back...", { id: SAVE_TOAST });
    // A rules switch already queued decides whether this still applies.
    await savesSettled();
    const refusal = undoRefusal(stamp, "org");
    if (refusal) {
      toast(refusal, { id: SAVE_TOAST });
      return;
    }
    const failed: { refusal: SaveRefusal | null } = { refusal: null };
    const ok = await put(
      (latest) => ({
        threshold: null,
        timeLimitMinutes: null,
        // Left out would keep the workflow's own kinds.
        countExternal: null,
        countSystem: null,
        recipientUserIds: own.people,
        customChannels: methods !== null,
        channels: methods
          ? channelsPayload(restoredMethods(methods, own.ownBefore, []))
          : [],
        disableWorkflow: false,
        ...keptPause(latest),
      }),
      unfinished ? `${back}.${unfinished}` : back,
      {
        reset: true,
        onRefused: (refusal) => {
          failed.refusal = refusal;
        },
      }
    );
    if (ok) {
      return;
    }
    const after = undoRefusal(stamp, "org");
    if (after) {
      toast(after, { id: SAVE_TOAST });
    } else if (failed.refusal?.retryable) {
      // The lists live only here, so a save that may work later is offered again.
      toast.error("Not undone: it was not saved.", {
        id: SAVE_TOAST,
        description: failed.refusal.message,
        duration: UNDO_RETRY_MS,
        action: {
          label: "Try again",
          onClick: () => {
            putOwnBack(own, stamp).catch(() => undefined);
          },
        },
      });
    } else {
      toast.error("Not undone: it was not saved.", {
        id: SAVE_TOAST,
        description: failed.refusal?.message,
      });
    }
  };

  /**
   * Why an Undo from `stamp` no longer applies, or null. A switch to custom or org
   * rules, a drop and a reload bump the stamp; another tab's save is refused as stale.
   */
  const undoRefusal = (stamp: number, on: "custom" | "org"): string | null => {
    const now = undoGuardRef.current;
    if (!mountedRef.current) {
      return NOT_UNDONE_CLOSED;
    }
    if (now.url !== url) {
      return "Not undone: that was on another workflow.";
    }
    if (on === "custom" && viewRef.current?.effective.source !== "custom") {
      // A drop that left nothing custom moved the workflow to the org rules.
      return "Not undone: this workflow is on the org rules now. Pick Custom rules and add them again.";
    }
    if (now.stamp !== stamp) {
      return NOT_UNDONE_CHANGED;
    }
    return null;
  };

  /** `own`: dropped by "Use the org's people and methods", which offers an Undo. */
  const followOrgSetting = async (own?: OwnLists): Promise<void> => {
    // Going back to the org rules drops the custom ones, edits included.
    cancelAutosave();
    const dropped = draftKey;
    droppedKeyRef.current = dropped;
    const ok = await put(
      (latest) => ({
        countExternal: null,
        countSystem: null,
        ...keptPause(latest),
      }),
      own ? null : "Back on the org rules",
      { reset: true }
    );
    droppedKeyRef.current = null;
    if (ok) {
      undoGuardRef.current.stamp += 1;
      setPanel(null);
      if (own) {
        const stamp = undoGuardRef.current.stamp;
        // The custom tab it was pressed on is gone; focus goes to the tab now in use.
        if (focusLost()) {
          orgTabRef.current?.focus();
        }
        toast(
          "Back on the org rules: nothing else on this workflow was its own",
          {
            action: {
              label: "Undo",
              onClick: () => {
                putOwnBack(own, stamp).catch(() => undefined);
              },
            },
          }
        );
      }
    } else {
      // Say so on the tab it was pressed on; retrying is pressing it again.
      setFailedKey(dropped);
      setFailedReset(true);
      toast.error(
        own
          ? "Still using this workflow's own people and methods: the change was not saved."
          : "Still on the custom rules: the switch to the org rules was not saved.",
        {
          id: SAVE_TOAST,
        }
      );
    }
  };

  /** Drops this workflow's own people and methods, with an Undo that puts them back. */
  const followOrgPeopleAndMethods = (): void => {
    // With nothing else of its own left, this is going back to the org rules.
    const people = customRecipients;
    const methods = customChannels;
    const before = (viewRef.current ?? view).override;
    // The workflow's own saved methods; saving the drop deletes them.
    const ownBefore = before.customChannels ? before.channels : [];
    if (
      draftRules.threshold === null &&
      draftRules.timeLimitMinutes === null &&
      countExternal === null &&
      countSystem === null &&
      !disableWorkflow
    ) {
      followOrgSetting({ people, methods, ownBefore }).catch(() => undefined);
      return;
    }
    setCustomRecipients(null);
    setCustomChannels(null);
    followGenRef.current += 1;
    setFollowChosen(true);
    // The link goes away, so focus stays on the lines it changed.
    followLinesRef.current?.focus();
    undoGuardRef.current.stamp += 1;
    const stamp = undoGuardRef.current.stamp;
    const undo = async (): Promise<void> => {
      // A drop already sent is put back against what its save left.
      if (draftSaveRef.current) {
        await savesSettled();
      }
      const refusal =
        undoRefusal(stamp, "custom") ??
        (undoGuardRef.current.following ? null : NOT_UNDONE_CHANGED);
      const latest = viewRef.current;
      if (refusal || !latest) {
        toast(refusal ?? NOT_UNDONE_CHANGED);
      } else {
        setFollowChosen(false);
        // A refusal of the drop no longer applies; a stale version still does.
        if (!saveErrorRef.current?.stale) {
          showSaveError(null);
          toast.dismiss(SAVE_TOAST);
        }
        setCustomRecipients(people);
        setCustomChannels(
          methods &&
            restoredMethods(
              methods,
              ownBefore,
              latest.override.customChannels ? latest.override.channels : []
            )
        );
        if (focusLost()) {
          followLinesRef.current?.focus();
        }
      }
    };
    toast("Using the org's people and methods", {
      action: {
        label: "Undo",
        onClick: () => {
          undo().catch(() => undefined);
        },
      },
    });
  };

  const saveErrorBox = (
    <SaveError
      error={saveError}
      onReload={() => {
        // An Undo still on screen was for the rules before this reload.
        undoGuardRef.current.stamp += 1;
        showSaveError(null);
        setPanel(null);
        load().catch(() => undefined);
      }}
    />
  );

  // The tabs say which rules are in use; the badge is for what overrides both.
  const pauseSummary = pauseSentence({
    by: view.override.pausedBy,
    account: view.override.pausedByAccount,
    untilItWorks: view.override.pauseUntilSuccess,
    pausedUntil: view.override.pausedUntil,
    reason: view.override.pauseReason,
  });

  let tag: { label: string; className?: string } | null = null;
  if (!applies) {
    tag = { label: "Not used" };
  } else if (paused) {
    tag = { label: ALERTS_PAUSED, className: WARNING_TEXT };
  }
  const editing = canManage && custom;
  const chooseTab = (next: string): void => {
    if (next !== "org" && next !== "custom") {
      return;
    }
    setTab(next);
  };
  let autosaveLine = "All changes saved";
  if (saving) {
    autosaveLine = "Saving…";
  } else if (rulesDirty && !rulesReady) {
    autosaveLine = thresholdInvalid
      ? "Not saved: fix the number of failed runs"
      : "Not saved: finish the new method (connection and where to send)";
  } else if (rulesDirty && failedKey === draftKey) {
    autosaveLine = "Not saved";
  } else if (rulesDirty) {
    autosaveLine = "Saving shortly…";
  }
  const saveFailed = rulesDirty && rulesReady && failedKey === draftKey;
  // Only a network or server failure is worth sending again as is.
  const canRetry = saveFailed && !failedReset && saveError?.retryable === true;

  return (
    <div
      className="scroll-mt-20 space-y-3"
      data-paused={paused}
      data-source={custom ? "custom" : "org"}
      data-testid="workflow-failure-alerts"
    >
      <div className="ml-1 flex items-center gap-2">
        <Label>Alerts</Label>
        {tag && (
          <Badge className={tag.className} variant="outline">
            {tag.label}
          </Badge>
        )}
      </div>

      {orgPause && (
        <Notice data-testid="workflow-failure-alerts-org-paused" tone="warning">
          {ORG_ALERTS_PAUSED} until {formatWhen(orgPause.until)}
          {reasonSentence(orgPause.reason)}.
        </Notice>
      )}

      {!applies && (
        <p className="rounded-lg border border-dashed p-3 text-muted-foreground text-sm">
          Only runs started by hand, so alerts do not apply: you see the result
          yourself. Add a Schedule, Event, Block, Webhook, Transfer or Pyth
          Price trigger to get alerts.
        </p>
      )}

      {applies && view.status.incident && (
        // Paused means someone already knows, so the box stops shouting.
        <Notice
          className="scroll-mt-20 p-3 text-sm"
          tone={paused || disabledByAlert ? "warning" : "danger"}
        >
          <div className="min-w-0 space-y-2 break-words">
            <p className="font-medium">
              {incidentTitle(view.status.incident, disabledByAlert)}
            </p>
            {disabledByAlert && (
              <p className="text-xs">
                KeeperHub turned it off, as set for this workflow. Fix the
                cause, then press Enable workflow.
              </p>
            )}
            <p className="text-xs">{alertLine(view.status.incident)}</p>
            {refusalsStopped(view.status.incident.lastRefusedAt) && (
              <p className="text-xs">
                No refused runs since{" "}
                {formatWhen(view.status.incident.lastRefusedAt ?? "")}.
              </p>
            )}
            {view.status.incident.refused ? (
              <p className="break-words font-mono text-xs">
                {view.status.incident.refusedReason ??
                  "No reason was recorded."}
              </p>
            ) : (
              view.status.lastError && (
                <p className="break-words font-mono text-xs">
                  {view.status.lastError}
                </p>
              )
            )}
            <div className="flex flex-wrap gap-2">
              {view.status.incident.openedBy === "funding" && (
                <Button
                  asChild
                  className={WRAP_BUTTON}
                  size="sm"
                  variant="outline"
                >
                  <Link
                    data-testid="failure-alerts-add-funds"
                    href={`/settings/${view.organizationId}/wallets`}
                  >
                    Add funds
                  </Link>
                </Button>
              )}
              {fix && (
                <Button
                  asChild
                  className={WRAP_BUTTON}
                  size="sm"
                  variant="outline"
                >
                  <Link
                    data-testid="failure-alerts-refusal-fix"
                    href={refusalFixHref(view.organizationId, fix)}
                  >
                    {fix.label}
                  </Link>
                </Button>
              )}
              <Button
                className={WRAP_BUTTON}
                onClick={() => setActiveTab("runs")}
                size="sm"
                type="button"
                variant="outline"
              >
                {view.status.incident.refused
                  ? "View runs"
                  : "View failed runs"}
              </Button>
              {enableToggle && enabled && (
                <Button
                  className={WRAP_BUTTON}
                  onClick={() => enableToggle.toggle(false)}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  Disable workflow
                </Button>
              )}
              {enableToggle && disabledByAlert && (
                <Button
                  className={WRAP_BUTTON}
                  onClick={() => enableToggle.toggle(true)}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  Enable workflow
                </Button>
              )}
            </div>
          </div>
        </Notice>
      )}

      {applies && !view.status.incident && view.status.failures > 0 && (
        <Notice className="p-3" tone="warning">
          <p className="font-medium text-sm">
            Failing: {failedRuns(view.status.failures)} in a row
          </p>
          <p className="text-foreground">
            {view.status.firstFailedAt
              ? `Started failing ${timeAgo(view.status.firstFailedAt)}. `
              : null}
            {failingNext(view, paused)}
          </p>
        </Notice>
      )}

      {applies && (
        // One pause for the workflow, outside the rules tabs: it silences either setup.
        <div
          className="space-y-3 break-words rounded-lg border p-3 text-sm"
          data-testid="failure-alerts-workflow-pause-area"
        >
          {/* Same On/Paused switch as the org Status card: off opens the pause form, on resumes. */}
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
            <div className="min-w-0 space-y-1">
              <h3 className="font-semibold text-sm">Status</h3>
              <p className="text-muted-foreground text-xs">
                Pause this workflow's alerts, or see who paused them.
              </p>
            </div>
            <AlertsSwitch
              busy={saving || panel === "pause"}
              canManage={canManage}
              onPause={() => openPanel("pause")}
              onResume={() => {
                resume().catch(() => undefined);
              }}
              paused={paused}
              switchRef={pauseButtonRef}
              testId="failure-alerts-workflow"
            />
          </div>
          {paused ? (
            <p className="flex items-start gap-2">
              <BellOff
                aria-hidden="true"
                className={cn("mt-0.5 size-4 shrink-0", WARNING_TEXT)}
              />
              <span className="min-w-0">
                <TextWithEmails text={`${pauseSummary}.`} />
                {` ${pauseEffect("workflow")}${
                  view.override.disableWorkflow
                    ? ", unless KeeperHub turns it off at the limit"
                    : " until the pause ends"
                }. This holds whichever rules it uses; failures still show in Runs.`}
              </span>
            </p>
          ) : (
            <p>
              On: its alerts go out under the rules it uses. A pause holds them
              either way.
            </p>
          )}
          {canManage && paused && panel === null && (
            <ChangePauseLink
              onClick={() => openPanel("pause")}
              testId="failure-alerts-workflow-pause-extend"
            />
          )}
          {!canManage && (
            <p className="text-muted-foreground text-xs">
              Only owners and admins can pause or resume alerts.
            </p>
          )}

          {panel === "pause" && (
            <div
              className="space-y-2"
              data-testid="failure-alerts-workflow-pause"
              ref={panelRef}
            >
              <p className="text-xs">{paused ? PAUSE_UNTIL : PAUSE_FOR}</p>
              <div className="flex flex-wrap gap-2">
                {PAUSE_CHOICES.map((choice) => (
                  <Button
                    aria-pressed={pauseChoice === choice.id}
                    className={WRAP_BUTTON}
                    data-pause={choice.id}
                    disabled={saving}
                    key={choice.id}
                    onClick={() => {
                      setPauseChoice(choice.id);
                      setPauseDate("");
                    }}
                    size="sm"
                    type="button"
                    variant={pauseChoice === choice.id ? "default" : "outline"}
                  >
                    {choice.label}
                  </Button>
                ))}
              </div>
              <Label className="text-xs" htmlFor="wf-pause-until">
                Or until
              </Label>
              <Input
                className="h-8 w-full min-w-0 max-w-xs"
                id="wf-pause-until"
                max={toLocalInput(
                  new Date(Date.now() + MAX_PAUSE_DAYS * 24 * HOUR_MS)
                )}
                min={toLocalInput(new Date())}
                onChange={(e) => {
                  setPauseDate(e.target.value);
                  setPauseChoice(e.target.value ? "date" : null);
                }}
                type="datetime-local"
                value={pauseDate}
              />
              <Label className="text-xs" htmlFor="wf-pause-reason">
                Reason
              </Label>
              <Input
                aria-describedby="wf-pause-reason-help"
                aria-invalid={pauseReason !== "" && !reasonOk}
                className="h-8"
                data-testid="failure-alerts-workflow-pause-reason"
                id="wf-pause-reason"
                maxLength={MAX_PAUSE_REASON}
                onChange={(e) => setPauseReason(e.target.value)}
                placeholder="e.g. RPC migration"
                value={pauseReason}
              />
              <p
                className={cn(
                  "text-xs",
                  pauseReason !== "" && !reasonOk
                    ? "text-destructive"
                    : "text-muted-foreground"
                )}
                id="wf-pause-reason-help"
              >
                {MIN_PAUSE_REASON} to {MAX_PAUSE_REASON} characters.
              </p>
              <p className="text-muted-foreground text-xs">
                Everyone who gets this workflow's alerts, and every owner, sees
                the reason and is told now and when the pause ends. {PAUSE_MAX}{" "}
                When it ends, alerts start again by themselves.
              </p>
              <div className="flex flex-wrap gap-2">
                <Button
                  className={WRAP_BUTTON}
                  data-testid="failure-alerts-workflow-pause-submit"
                  disabled={saving || !(reasonOk && choiceOk)}
                  onClick={() => {
                    pause().catch(() => undefined);
                  }}
                  size="sm"
                  type="button"
                >
                  {PAUSE_SUBMIT}
                </Button>
                <Button
                  className={WRAP_BUTTON}
                  onClick={() => {
                    showSaveError(null);
                    setPanel(null);
                  }}
                  size="sm"
                  type="button"
                  variant="ghost"
                >
                  Cancel
                </Button>
              </div>
              {!(saving || (reasonOk && choiceOk)) && (
                <p className="text-muted-foreground text-xs">
                  {choiceOk
                    ? "Give a reason to pause."
                    : "Pick how long, and give a reason."}
                </p>
              )}
              {/* Here, next to the button pressed, not far below it. */}
              {saveErrorBox}
            </div>
          )}
        </div>
      )}

      {applies && (
        <div
          className="space-y-3 break-words rounded-lg border bg-muted/20 p-3 text-sm"
          data-testid="failure-alerts-rules-card"
        >
          {/* Manual: a tab changes on click or Enter, never because focus landed on it. */}
          <Tabs activationMode="manual" onValueChange={chooseTab} value={tab}>
            <TabsList
              aria-label="Which rules this workflow follows"
              className="grid h-9 w-full grid-cols-2"
            >
              <TabsTrigger
                data-testid="failure-alerts-tab-org"
                ref={orgTabRef}
                value="org"
              >
                Org rules
                {!custom && <Check aria-label="in use" className="size-3.5" />}
              </TabsTrigger>
              <TabsTrigger
                data-testid="failure-alerts-tab-custom"
                value="custom"
              >
                Custom rules
                {custom && <Check aria-label="in use" className="size-3.5" />}
              </TabsTrigger>
            </TabsList>

            <TabsContent className="space-y-4 pt-1" value="org">
              <RulesView
                channels={view.org.channels}
                countExternal={view.org.countExternal}
                countSystem={view.org.countSystem}
                disableWorkflow={false}
                emails={orgEmails(view)}
                hasBundleStep={hasBundleStep}
                notifyRecovery={view.org.notifyRecovery}
                remindDaily={view.org.remindDaily}
                threshold={view.org.threshold}
                timeLimitMinutes={view.org.timeLimitMinutes}
              />
              <TabFooter inUse={!custom}>
                {custom && canManage && (
                  <Button
                    className={WRAP_BUTTON}
                    data-testid="failure-alerts-reset"
                    disabled={saving}
                    onClick={() => {
                      followOrgSetting().catch(() => undefined);
                    }}
                    size="sm"
                    type="button"
                  >
                    Use org rules
                  </Button>
                )}
              </TabFooter>
            </TabsContent>

            <TabsContent className="space-y-4 pt-1" value="custom">
              {editing ? (
                <div
                  className="space-y-4"
                  data-testid="failure-alerts-custom"
                  ref={panelRef}
                >
                  <section className="space-y-3">
                    <h3 className="font-semibold text-sm">Who gets alerts</h3>
                    <div
                      aria-live="polite"
                      className="space-y-1 rounded-sm text-muted-foreground text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      data-testid="wf-follows-org"
                      ref={followLinesRef}
                      tabIndex={-1}
                    >
                      <p>
                        {customRecipients === null
                          ? "Email: the org's people. Org changes reach it."
                          : "Email: this workflow's own people. Org changes do not reach it."}
                      </p>
                      <p>
                        {customChannels === null
                          ? "Methods: the org's. Org changes reach them."
                          : "Methods: this workflow's own. Org changes do not reach them."}
                      </p>
                      {customRecipients === null && customChannels === null ? (
                        <p>Change them here to give this workflow its own.</p>
                      ) : (
                        <button
                          className={`underline underline-offset-4 ${TOUCH_TARGET}`}
                          onClick={followOrgPeopleAndMethods}
                          type="button"
                        >
                          Use the org's people and methods
                        </button>
                      )}
                    </div>
                    <ul
                      aria-label="Email"
                      className="space-y-3"
                      data-testid="wf-email-card"
                    >
                      <EmailMethodCard
                        canManage
                        emailUsage={view.org.emailUsage}
                        members={view.members}
                        onChange={(ids) =>
                          setCustomRecipients(
                            peopleDraft(
                              ids,
                              view.org.recipientUserIds,
                              peopleFollow
                            )
                          )
                        }
                        organizationId={view.organizationId}
                        recipients={shownPeople}
                        savedRecipients={
                          peopleFollow
                            ? view.org.recipientUserIds
                            : (view.override.recipientUserIds ?? [])
                        }
                      />
                    </ul>
                    <ChannelListEditor
                      channels={shownMethods}
                      connections={view.connections}
                      onChange={(list) =>
                        setCustomChannels(
                          methodsDraft(list, view.org.channels, methodsFollow)
                        )
                      }
                      onConnectionsChanged={refreshConnections}
                      onTested={refreshConnections}
                      organizationId={view.organizationId}
                      savedChannels={
                        methodsFollow
                          ? view.org.channels
                          : view.override.channels
                      }
                      unsharedConnections={view.unsharedConnections}
                    />
                  </section>
                  <section className="space-y-3 border-t pt-3">
                    <h3 className="font-semibold text-sm">When to alert</h3>
                    <p className="text-muted-foreground text-xs">
                      Copied from the org's rules. To follow the org's changes
                      instead, leave "Alert after" empty, pick "(same as org)"
                      for the time limit, and, if this workflow has its own
                      choice of failed runs to count, press "Use the org's
                      choice".
                    </p>
                    <div className="flex flex-wrap items-center gap-2">
                      <Label
                        className="font-normal"
                        htmlFor="wf-failure-threshold"
                      >
                        Alert after
                      </Label>
                      <Input
                        aria-describedby={
                          thresholdInvalid
                            ? "wf-failure-threshold-error"
                            : undefined
                        }
                        aria-invalid={thresholdInvalid}
                        className="h-9 w-20"
                        id="wf-failure-threshold"
                        inputMode="numeric"
                        max={MAX_THRESHOLD}
                        min={MIN_THRESHOLD}
                        onChange={(e) => setThreshold(e.target.value)}
                        placeholder={String(view.org.threshold)}
                        type="number"
                        value={threshold}
                      />
                      <span>failed runs in a row</span>
                    </div>
                    {thresholdInvalid && (
                      <p
                        className="text-destructive text-xs"
                        id="wf-failure-threshold-error"
                      >
                        Use a whole number from {MIN_THRESHOLD} to{" "}
                        {MAX_THRESHOLD}, or leave it empty for the org's{" "}
                        {view.org.threshold}.
                      </p>
                    )}
                    <div className="flex flex-wrap items-center gap-2">
                      <Label className="font-normal" htmlFor="wf-time-limit">
                        or when it has been failing for
                      </Label>
                      <Select onValueChange={setTimeLimit} value={timeLimit}>
                        <SelectTrigger
                          className="h-9 w-36"
                          id="wf-time-limit"
                          size="sm"
                        >
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="org">
                            {view.org.timeLimitMinutes
                              ? timeLimitLabel(view.org.timeLimitMinutes)
                              : "Off"}{" "}
                            (same as org)
                          </SelectItem>
                          <SelectItem value="off">Off</SelectItem>
                          {TIME_LIMIT_OPTIONS_MINUTES.map((m) => (
                            <SelectItem key={m} value={String(m)}>
                              {timeLimitLabel(m)}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                    <FailureKindsField
                      idPrefix="wf-failure-alerts"
                      onChange={changeKinds}
                      value={{
                        countExternal: countExternal ?? view.org.countExternal,
                        countSystem: countSystem ?? view.org.countSystem,
                      }}
                    >
                      <div
                        aria-live="polite"
                        className="text-muted-foreground text-xs"
                        data-testid="wf-kinds-follow"
                      >
                        {kindsFollow ? (
                          <p>The org's choice. Org changes reach it.</p>
                        ) : (
                          <p>
                            This workflow's own choice
                            {countExternal === view.org.countExternal &&
                            countSystem === view.org.countSystem
                              ? ", the same as the org's today"
                              : ""}
                            . Org changes do not reach it.{" "}
                            <button
                              className={`underline underline-offset-4 ${TOUCH_TARGET}`}
                              onClick={() => {
                                setCountExternal(null);
                                setCountSystem(null);
                                // The button goes away: keep focus on the boxes it reset.
                                requestAnimationFrame(() =>
                                  focusInPlace(
                                    document.getElementById(
                                      "wf-failure-alerts-count-external"
                                    )
                                  )
                                );
                              }}
                              type="button"
                            >
                              Use the org's choice
                            </button>
                          </p>
                        )}
                      </div>
                    </FailureKindsField>
                    <div className="space-y-1">
                      <div className="flex items-center gap-2">
                        <Checkbox
                          aria-describedby="wf-disable-workflow-help"
                          checked={disableWorkflow}
                          id="wf-disable-workflow"
                          onCheckedChange={(checked) =>
                            setDisableWorkflow(checked === true)
                          }
                        />
                        <Label
                          className="text-xs"
                          htmlFor="wf-disable-workflow"
                        >
                          Disable this workflow when it reaches the limit
                        </Label>
                      </div>
                      <p
                        className="pl-6 text-muted-foreground text-xs"
                        id="wf-disable-workflow-help"
                      >
                        Disables it when it fails that many runs in a row or the
                        wallet runs out of funds; the time limit never disables
                        a workflow, and neither do System errors (KeeperHub's
                        side) or errors KeeperHub does not recognise, even when
                        they count toward the alert. To start it again, fix the
                        cause, then press Enable workflow.
                      </p>
                    </div>
                    <OrgToggles
                      note="Same as the org rules."
                      notifyRecovery={view.org.notifyRecovery}
                      remindDaily={view.org.remindDaily}
                    />
                  </section>
                  {panel !== "pause" && saveErrorBox}
                </div>
              ) : (
                // Not editable here: what it holds, or the org's rules it would start from.
                <RulesView
                  channels={
                    custom ? view.effective.channels : view.org.channels
                  }
                  countExternal={
                    custom
                      ? view.effective.countExternal
                      : view.org.countExternal
                  }
                  countSystem={
                    custom ? view.effective.countSystem : view.org.countSystem
                  }
                  disableWorkflow={custom && view.override.disableWorkflow}
                  emails={custom ? view.effective.emails : orgEmails(view)}
                  hasBundleStep={hasBundleStep}
                  notifyRecovery={view.org.notifyRecovery}
                  remindDaily={view.org.remindDaily}
                  threshold={
                    custom ? view.effective.threshold : view.org.threshold
                  }
                  timeLimitMinutes={
                    custom
                      ? view.effective.timeLimitMinutes
                      : view.org.timeLimitMinutes
                  }
                />
              )}
              {!(custom || canManage) && (
                <p className="text-muted-foreground text-xs">
                  Only owners and admins can give this workflow its own rules.
                </p>
              )}
              {!custom && canManage && (
                <p className="text-muted-foreground text-xs">
                  Copies the org rules. Changes here save automatically.
                </p>
              )}
              <TabFooter inUse={custom}>
                {editing && (
                  <span
                    className={cn(
                      "text-xs",
                      rulesDirty && !rulesReady
                        ? WARNING_TEXT
                        : "text-muted-foreground",
                      saveFailed && "text-destructive"
                    )}
                    data-testid="failure-alerts-autosave"
                    role="status"
                  >
                    {autosaveLine}
                  </span>
                )}
                {editing && canRetry && !saving && (
                  <Button
                    className="h-auto px-0 text-xs"
                    data-testid="failure-alerts-autosave-retry"
                    onClick={() => {
                      saveDraft().catch(() => undefined);
                    }}
                    type="button"
                    variant="link"
                  >
                    Try again
                  </Button>
                )}
                {!custom && canManage && (
                  <Button
                    className={WRAP_BUTTON}
                    data-testid="failure-alerts-use-custom"
                    disabled={saving}
                    onClick={() => {
                      switchToCustom().catch(() => undefined);
                    }}
                    size="sm"
                    type="button"
                  >
                    Use custom rules
                  </Button>
                )}
              </TabFooter>
            </TabsContent>
          </Tabs>

          <p className="text-muted-foreground text-xs">{FUNDS_RULE}</p>
          {view.effective.unreachable && (
            <Notice tone="danger">
              Nobody can get this workflow's alerts right now.{" "}
              {canManage ? (
                <>
                  {custom
                    ? "Change who gets them in Custom rules, or fix it in "
                    : "Fix it in "}
                  <Link
                    className="underline underline-offset-4"
                    href={`/settings/${view.organizationId}/alerts?tab=setup`}
                  >
                    Alerts
                  </Link>
                  .
                </>
              ) : (
                "Ask an owner or admin to fix it."
              )}
            </Notice>
          )}
          {!canManage && (
            <p className="text-muted-foreground text-xs">
              Only owners and admins can change alert settings.
            </p>
          )}

          {!editing && panel !== "pause" && saveErrorBox}
        </div>
      )}

      <div className="ml-1 flex flex-wrap gap-x-4 text-xs">
        <Link
          className={FOOTER_LINK}
          href={`/settings/${view.organizationId}/alerts?tab=setup`}
        >
          Org alert rules
        </Link>
        <Button
          aria-expanded={showHistory}
          className={cn(FOOTER_LINK, "h-auto px-0 font-normal text-xs")}
          onClick={() => setShowHistory((open) => !open)}
          type="button"
          variant="link"
        >
          {showHistory
            ? "Hide recent alerts"
            : "Recent alerts for this workflow"}
        </Button>
      </div>
      {showHistory && (
        <NotificationHistory
          compact
          organizationId={view.organizationId}
          workflowId={workflowId}
        />
      )}
    </div>
  );
}
