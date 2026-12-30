"use client";

import { useAtom, useAtomValue, useSetAtom } from "jotai";
import { Bell, ChevronLeft, ChevronRight, ExternalLink } from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";
import type { ReactNode } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ExplainedText } from "@/components/ui/explained-text";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { GroupArrow } from "@/components/workflow/group-heading";
import { FAILURE_KINDS } from "@/lib/analytics/failure-kinds";
import { loadJson } from "@/lib/analytics/load-json";
import type { PartFailure } from "@/lib/analytics/parts";
import { readRuns } from "@/lib/analytics/read-answers";
import {
  buildRunsQuery,
  runsPageCount,
  STARTUP_FILTER_MAX_RUNS,
} from "@/lib/analytics/runs-query";
import {
  failureKindDescription,
  STATUS_DISPLAY,
} from "@/lib/analytics/status-display";
import type {
  NormalizedStatus,
  RunAlert,
  StepLog,
  UnifiedRun,
} from "@/lib/analytics/types";
import {
  analyticsGateAtom,
  analyticsOrganizationIdAtom,
  analyticsPageLoadingAtom,
  analyticsRuns,
  analyticsRunsAtom,
  analyticsRunsErrorAtom,
  analyticsRunsFiltersAtom,
  analyticsRunsStateAtom,
} from "@/lib/atoms/analytics";
import { authClient } from "@/lib/auth-client";
import {
  NOT_LANDED_LATER,
  SKIPPED_BILLING_TEXT,
} from "@/lib/errors/execution-status";
import type { ChainDisplay } from "@/lib/hooks/use-chain-display";
import {
  ChainDisplayProvider,
  FALLBACK_CHAIN_DISPLAY,
  useChainDisplay,
} from "@/lib/hooks/use-chain-display";
import { CHANNEL_LABEL } from "@/lib/notifications/failure-alerts/view-types";
import { cn } from "@/lib/utils";
import {
  NOT_MINED_YET_TEXT,
  PUBLIC_COPY_DROPPED_NEXT_STEP,
} from "@/lib/workflow/executor/run-outcome-keys";
import { runPath } from "@/lib/workflow/run-links";
import { shownRunStatus } from "@/lib/workflow/run-startup";
import {
  groupWaitingRuns,
  WAITING_STEPS_HEADING,
  type WaitingGroup,
  waitingChipText,
  waitingDetails,
  waitingRowLine,
  waitingRowTitle,
} from "@/lib/workflow/waiting-run-groups";
import {
  OpenedRun,
  OpenedRunSteps,
  STEP_LOGS_EXPIRED_MESSAGE,
  stepLogsExpired,
} from "./opened-run";
import { FailedNote, LoadingNote } from "./part-state";
import { ProjectDrawer } from "./project-drawer";
import { ExecutionCell, NO_VALUE, StartupCell } from "./run-time-cells";
import { fetchSteps, useRunSteps } from "./use-run-steps";

/** Every cell of a row, for those that span the table. */
const COLUMN_COUNT = 9;

const CHAIN_LIST = new Intl.ListFormat("en-US", {
  style: "long",
  type: "conjunction",
});

function formatNetworks(networks: string[], chains: ChainDisplay): string {
  if (networks.length === 0) {
    return NO_VALUE;
  }
  const names = networks.map(chains.name);
  if (names.length <= 2) {
    return names.join(", ");
  }
  return `${names.slice(0, 2).join(", ")} +${names.length - 2}`;
}

// Summary amount for the collapsed run row: up to 6 decimals (trailing zeros
// trimmed). The exact value is shown per step when the row is expanded.
function formatGasNative(
  wei: string | null,
  network: string | null,
  chains: ChainDisplay
): string {
  const value = Number(wei);
  if (!wei || Number.isNaN(value) || value === 0) {
    return NO_VALUE;
  }
  const amount = new Intl.NumberFormat("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 6,
  }).format(value / 1e18);
  return `${amount} ${chains.gasSymbol(network)}`.trimEnd();
}

// Run-level gas: a run that spent on more than one chain can't sum into one
// token, so it renders as "Composed" (per-network amounts live in the expanded
// steps). A single chain shows its total in that chain's token.
//
// A run that paid nothing renders as no value no matter how many chains it
// touched. "Composed" answers which chains the spend was split across, so a
// read-only run has nothing to compose - `networks` counts every chain the run
// reached, reads included, and reading that count as a spend put the word on
// runs with an empty gas column in every step.
//
// The question is which chains the gas landed on, not which chains the run
// touched - `networks` carries the second and answers the first only for a run
// whose every step spent gas. A workflow that writes on one chain and reads on
// another has one gas chain and two targeted ones, and its total is perfectly
// summable. `gasNetworks` is the set this actually needs.
//
// Ledger-only gas (a sponsored leg with no step rollup) names no chain of its
// own, so it borrows the run's, which is unambiguous only when the run touched
// a single one. Sponsored wei counts as spend here: the org drew on gas credit
// for it, and `gasCostWei` is the ledger total.
export function runGasComposed(run: UnifiedRun): boolean {
  if (!(run.gasUsedWei ?? run.gasCostWei)) {
    return false;
  }
  return (
    run.gasNetworks.length > 1 ||
    (run.gasNetworks.length === 0 && run.networks.length > 1)
  );
}

// The chains a composed run split its gas across. `gasNetworks` names them
// outright; a ledger-only sponsored leg names none of its own, so it falls back
// to every chain the run touched, which is the ambiguity that composed it.
function composedGasNetworks(run: UnifiedRun): string[] {
  return run.gasNetworks.length > 0 ? run.gasNetworks : run.networks;
}

/** "Composed" carries no meaning alone, so the tooltip names the chains. */
function ComposedGasCell({
  chains,
  run,
}: {
  chains: ChainDisplay;
  run: UnifiedRun;
}): ReactNode {
  const names = CHAIN_LIST.format(composedGasNetworks(run).map(chains.name));
  return (
    <ExplainedText
      text={`This run spent gas on ${names}. Those networks have different native tokens, so there is no single total to show. Expand the run for the amount on each.`}
    >
      Composed
    </ExplainedText>
  );
}

// The step rollup wins over the sponsorship ledger because it covers every
// transaction the run made. A run that starts sponsored and falls back to
// direct signing has only its sponsored leg in the ledger, so preferring the
// ledger would drop the rest.
export function runGasDisplay(
  run: UnifiedRun,
  chains: ChainDisplay = FALLBACK_CHAIN_DISPLAY
): ReactNode {
  const wei = run.gasUsedWei ?? run.gasCostWei;
  if (!wei) {
    return NO_VALUE;
  }
  if (runGasComposed(run)) {
    return <ComposedGasCell chains={chains} run={run} />;
  }
  return formatGasNative(
    wei,
    run.gasNetworks[0] ?? run.networks[0] ?? run.network,
    chains
  );
}

function formatTimeAgo(dateString: string): string {
  const date = new Date(dateString);
  const seconds = Math.floor((Date.now() - date.getTime()) / 1000);

  if (seconds < 60) {
    return `${seconds}s ago`;
  }

  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    return `${minutes}m ago`;
  }

  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return `${hours}h ago`;
  }

  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

// The outcome badges a user cannot tell apart from the label alone. Each
// one answers "whose fault is it and what do I do about it".
// Failure kinds take theirs from FAILURE_KINDS, as the status filter does.
export const STATUS_TOOLTIPS: Partial<Record<NormalizedStatus, string>> = {
  skipped: `The trigger fired but the run did not start (the monthly execution limit was reached, the workflow uses an action your plan does not include, or a pay-as-you-go charge could not be collected), a Block trigger set to skip while running found the previous run still going, a bundle step found an earlier run's bundle still in flight, or an earlier run's public copy not mined yet, and sent nothing (the run's other steps still ran, and may have sent transactions), or a bundle step is waiting because its Not before time is still too far ahead. Not a failure, and it does not count toward your success rate. ${SKIPPED_BILLING_TEXT}`,
  running: `The run is still going, or a transaction was sent and ${NOT_MINED_YET_TEXT}`,
  not_landed: `The run finished, but a bundle in it was not seen in any of its target blocks (or could not be checked), for example because no block builder picked it up or the call would have failed by then. ${NOT_LANDED_LATER} No gas is paid for a bundle that does not land. ${PUBLIC_COPY_DROPPED_NEXT_STEP} Not a failure and not a success, but it still counts toward your plan's runs.`,
  ...Object.fromEntries(
    FAILURE_KINDS.map((kind) => [kind.status, failureKindDescription(kind)])
  ),
};

function StatusBadge({ status }: { status: NormalizedStatus }): ReactNode {
  const badge = (
    <Badge className={STATUS_DISPLAY[status].badge} variant="outline">
      {STATUS_DISPLAY[status].label}
    </Badge>
  );

  const tooltip = STATUS_TOOLTIPS[status];
  if (!tooltip) {
    return badge;
  }

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="inline-flex cursor-help">{badge}</span>
      </TooltipTrigger>
      <TooltipContent className="max-w-xs">{tooltip}</TooltipContent>
    </Tooltip>
  );
}

const ALERT_WORD: Record<RunAlert["state"], string> = {
  delivered: "Alert sent",
  sending: "Alert sending",
  failed: "Alert not delivered",
};

/** The alert this run set off; opens Sent alerts for its workflow. */
function AlertSentChip({
  alert,
  workflowId,
}: {
  alert: RunAlert;
  workflowId: string;
}): ReactNode {
  const { data: activeOrg } = authClient.useActiveOrganization();
  if (!activeOrg?.id) {
    return null;
  }
  const time = new Date(alert.sentAt).toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
  });
  const methods = alert.channels
    .map((c) => CHANNEL_LABEL[c as keyof typeof CHANNEL_LABEL] ?? c)
    .join(", ");
  const query = new URLSearchParams({ tab: "sent", workflow: workflowId });
  return (
    <a
      className={cn(
        "inline-flex items-center gap-1 whitespace-nowrap rounded-full border px-2 py-0.5 text-foreground/70 text-xs hover:bg-muted hover:text-foreground",
        alert.state === "failed" && "border-destructive/50 text-destructive"
      )}
      data-state={alert.state}
      data-testid="run-alert-sent"
      href={`/settings/${encodeURIComponent(activeOrg.id)}/alerts?${query.toString()}`}
      onClick={(e) => e.stopPropagation()}
      title="Open Sent alerts for this workflow"
    >
      <Bell aria-hidden="true" className="size-3" />
      {ALERT_WORD[alert.state]} {time} · {methods}
    </a>
  );
}

function SourceBadge({ source }: { source: string }): ReactNode {
  return (
    <Badge className="capitalize" variant="secondary">
      {source}
    </Badge>
  );
}

/** Opens and closes a row, for the keyboard and screen readers too. */
function RowToggle({
  expanded,
  label,
  onToggle,
}: {
  expanded: boolean;
  label: string;
  onToggle: () => void;
}): ReactNode {
  return (
    // 24px, and 44px on touch, without moving the arrow or the columns.
    <button
      aria-expanded={expanded}
      aria-label={label}
      className="-m-1 -outline-offset-2 flex size-6 items-center justify-center rounded pointer-coarse:-m-3.5 pointer-coarse:size-11"
      onClick={(event) => {
        // The row opens on a click too.
        event.stopPropagation();
        onToggle();
      }}
      type="button"
    >
      <GroupArrow isOpen={expanded} />
    </button>
  );
}

type ExpandableRunRowProps = {
  retentionCutoff?: string | null;
  run: UnifiedRun;
};

function ExpandableRunRow({
  retentionCutoff,
  run,
}: ExpandableRunRowProps): ReactNode {
  const chains = useChainDisplay();
  const { isOpen: expanded, steps, loading, toggle } = useRunSteps(run);
  const stepsExpired = stepLogsExpired(run, retentionCutoff);
  // Per cell, because they empty out independently: a run can have kept its
  // sponsored gas in the credit ledger while its networks went with the steps.
  const networkExpired = stepsExpired && run.networks.length === 0;
  const gasExpired = stepsExpired && !(run.gasUsedWei ?? run.gasCostWei);

  const isDeleted = isWorkflowDeleted(run);
  const runName =
    run.source === "workflow"
      ? (run.workflowName ?? "Unnamed Workflow")
      : (run.directType ?? "Direct Execution");
  const timeAgo = formatTimeAgo(run.startedAt);

  return (
    <>
      <tr
        className={cn(
          "group cursor-pointer transition-colors hover:bg-muted/50",
          expanded && "bg-muted/30"
        )}
        onClick={toggle}
      >
        <td className="w-8.5 py-3 pl-3">
          <RowToggle
            expanded={expanded}
            label={`Run of ${runName}, ${STATUS_DISPLAY[shownRunStatus(run) as NormalizedStatus].label}, ${timeAgo}`}
            onToggle={toggle}
          />
        </td>
        <WorkflowNameCell
          isDeleted={isDeleted}
          name={runName}
          runId={run.id}
          source={run.source}
          workflowId={run.workflowId}
        />
        <td className="py-3 pr-3">
          <div className="flex flex-wrap items-center gap-1.5">
            <StatusBadge status={shownRunStatus(run) as NormalizedStatus} />
            {run.alert && run.workflowId ? (
              <AlertSentChip alert={run.alert} workflowId={run.workflowId} />
            ) : null}
          </div>
        </td>
        <td className="py-3 pr-3">
          <SourceBadge source={run.source} />
        </td>
        <td
          className="whitespace-nowrap py-1.5 pr-3 text-sm tabular-nums"
          data-testid="analytics-run-startup"
        >
          <StartupCell run={run} />
        </td>
        <td
          className="whitespace-nowrap py-3 pr-3 text-sm text-foreground/70 tabular-nums"
          data-testid="analytics-run-execution"
        >
          <ExecutionCell run={run} />
        </td>
        {/* Network and Gas are the two columns read off the step logs, so they
            are the two that empty out once retention has taken them. The
            cutoff only ever explains an already-empty cell: it says step logs
            are gone, which is not the same as saying this cell has no value.
            Sponsored gas comes from the credit ledger, which no pass deletes,
            and blanking it on age would hide a number that is still there. */}
        <td
          className="whitespace-nowrap py-3 pr-3 text-sm text-foreground/70"
          title={
            networkExpired
              ? STEP_LOGS_EXPIRED_MESSAGE
              : run.networks.map(chains.name).join(", ")
          }
        >
          {networkExpired ? "—" : formatNetworks(run.networks, chains)}
        </td>
        <td
          className="whitespace-nowrap py-3 pr-3 text-sm text-foreground/70"
          title={gasExpired ? STEP_LOGS_EXPIRED_MESSAGE : undefined}
        >
          {gasExpired ? "—" : runGasDisplay(run, chains)}
        </td>
        <td className="whitespace-nowrap py-3 pr-3 text-right text-sm text-foreground/70">
          {timeAgo}
        </td>
      </tr>
      {expanded ? (
        <OpenedCell>
          <OpenedRun
            isDeleted={isDeleted}
            loadingSteps={loading}
            retentionCutoff={retentionCutoff}
            run={run}
            steps={steps}
          />
        </OpenedCell>
      ) : null}
    </>
  );
}

/** Pinned to the visible width of the scrolling table, so it wraps on a phone. */
function OpenedCell({ children }: { children: ReactNode }): ReactNode {
  return (
    <tr className="bg-muted/50">
      <td className="p-0" colSpan={COLUMN_COUNT}>
        <div className="sticky left-0 w-[100cqw] p-3">{children}</div>
      </td>
    </tr>
  );
}

type WaitingGroupRowProps = {
  group: WaitingGroup<UnifiedRun>;
  expanded: boolean;
  onToggle: () => void;
  retentionCutoff?: string | null;
};

/** One row for back-to-back runs of a workflow that waited for the same Not before. */
function WaitingGroupRow({
  group,
  expanded,
  onToggle,
  retentionCutoff,
}: WaitingGroupRowProps): ReactNode {
  const chains = useChainDisplay();
  const latest = group.runs[0];
  const [steps, setSteps] = useState<StepLog[] | null>([]);
  const [loadedFor, setLoadedFor] = useState<string | null>(null);
  const [loadingSteps, setLoadingSteps] = useState(false);
  const textOptions = { now: new Date(), numbered: false };

  // The latest waiting run's steps, again once a newer run joins the row.
  useEffect(() => {
    if (!expanded || loadedFor === latest.id) {
      return;
    }
    let cancelled = false;
    setLoadingSteps(true);
    fetchSteps(latest.id).then((loaded) => {
      if (!cancelled) {
        setSteps(loaded);
        // Not kept after an error, so opening the row again asks again.
        setLoadedFor(loaded && latest.id);
        setLoadingSteps(false);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [expanded, latest.id, loadedFor]);

  const runName = latest.workflowName ?? "Unnamed Workflow";
  const isDeleted = isWorkflowDeleted(latest);
  return (
    <>
      <tr
        className={cn(
          "group cursor-pointer transition-colors hover:bg-muted/50",
          expanded && "bg-muted/30"
        )}
        data-testid="analytics-waiting-group"
        onClick={onToggle}
        title={waitingRowTitle(group, textOptions)}
      >
        <td className="w-8.5 py-3 pl-3">
          <RowToggle
            expanded={expanded}
            label={`Waiting runs of ${runName}`}
            onToggle={onToggle}
          />
        </td>
        <WorkflowNameCell
          isDeleted={isDeleted}
          linkTestId="analytics-waiting-workflow-link"
          name={runName}
          runId={latest.id}
          source={latest.source}
          workflowId={latest.workflowId}
        >
          <div className="font-mono text-foreground/70 text-xs">
            {waitingRowLine(group, textOptions)}
          </div>
        </WorkflowNameCell>
        <td className="py-3 pr-3">
          <div className="flex flex-wrap items-center gap-1.5">
            <StatusBadge status={latest.status} />
            <span
              className="rounded-full border border-muted-foreground/50 bg-muted px-2 py-0.5 font-medium text-foreground text-xs"
              data-testid="analytics-waiting-count"
            >
              {waitingChipText(group, "Waiting")}
            </span>
          </div>
        </td>
        <td className="py-3 pr-3">
          <SourceBadge source={latest.source} />
        </td>
        <td className="py-3 pr-3 text-sm">{NO_VALUE}</td>
        <td className="py-3 pr-3 text-foreground/70 text-sm">{NO_VALUE}</td>
        <td
          className="whitespace-nowrap py-3 pr-3 text-foreground/70 text-sm"
          data-testid="analytics-waiting-network"
          title={latest.networks.map(chains.name).join(", ")}
        >
          {formatNetworks(latest.networks, chains)}
        </td>
        <td
          className="whitespace-nowrap py-3 pr-3 text-foreground/70 text-sm"
          data-testid="analytics-waiting-gas"
        >
          {/* A run that paid gas has its own row, never a waiting one. */}
          {NO_VALUE}
        </td>
        <td className="whitespace-nowrap py-3 pr-3 text-right text-foreground/70 text-sm">
          {formatTimeAgo(latest.startedAt)}
        </td>
      </tr>
      {expanded ? (
        <OpenedCell>
          <div
            className="flex flex-col gap-1 pl-5.5 text-foreground/70 text-xs"
            data-testid="analytics-waiting-details"
          >
            {waitingDetails(group, textOptions).map((line) => (
              <span className="wrap-anywhere" key={line}>
                {line}
              </span>
            ))}
          </div>
          {/* Only over steps (or while they load), as in the Runs panel. */}
          {steps?.length || loadingSteps ? (
            <div
              className="pt-3 pb-1 pl-5.5 text-foreground/70 text-xs"
              data-testid="analytics-waiting-steps-heading"
            >
              {WAITING_STEPS_HEADING}
            </div>
          ) : null}
          <OpenedRunSteps
            loadingSteps={loadingSteps}
            retentionCutoff={retentionCutoff}
            run={{ ...latest, error: null }}
            steps={steps}
          />
        </OpenedCell>
      ) : null}
    </>
  );
}

const DELETED_WORKFLOW_NAME = "(Deleted)";

/** Whether a run belongs to a deleted workflow, which has no pages to open. */
function isWorkflowDeleted(run: UnifiedRun): boolean {
  return run.workflowDeleted ?? run.workflowName === DELETED_WORKFLOW_NAME;
}

/** The Name cell: the run's name and, for a workflow run, a link that opens the run in a new tab. */
function WorkflowNameCell({
  name,
  isDeleted,
  runId,
  source,
  workflowId,
  linkTestId,
  children,
}: {
  name: string;
  isDeleted: boolean;
  runId: string;
  source: UnifiedRun["source"];
  workflowId: string | null;
  linkTestId?: string;
  children?: ReactNode;
}): ReactNode {
  return (
    <td className="py-3 pr-3">
      <div className="flex items-center gap-1.5">
        <span
          className={cn(
            "font-medium text-sm capitalize",
            isDeleted && "text-foreground/70 italic line-through"
          )}
        >
          {name}
        </span>
        {source === "workflow" && isDeleted ? (
          <Badge
            className="text-foreground/70"
            data-testid="analytics-run-deleted-badge"
            title="This workflow was deleted. The run history is kept."
            variant="outline"
          >
            Deleted
          </Badge>
        ) : null}
        {source === "workflow" && workflowId && !isDeleted ? (
          <a
            aria-label={`Open this run of ${name} in a new tab`}
            className="opacity-0 transition-opacity focus-visible:opacity-100 group-hover:opacity-100"
            data-testid={linkTestId}
            href={runPath(workflowId, runId)}
            onClick={(event) => event.stopPropagation()}
            rel="noopener"
            target="_blank"
          >
            <ExternalLink className="size-3.5 text-foreground/70" />
          </a>
        ) : null}
      </div>
      {children}
    </td>
  );
}

function TableSkeleton(): ReactNode {
  return (
    <div className="space-y-2">
      {Array.from({ length: 5 }, (_, i) => `skeleton-row-${i}`).map((key) => (
        <div
          className="h-12 w-full animate-pulse rounded bg-muted motion-reduce:animate-none"
          key={key}
        />
      ))}
    </div>
  );
}

// Exported for the unit test that pins the pager against the route's ceiling.
export function Pagination({
  page,
  pageSize,
  total,
  onPageChange,
  loading,
  withStartupFilter = false,
}: {
  page: number;
  pageSize: number;
  total: number;
  onPageChange: (page: number) => void;
  loading: boolean;
  withStartupFilter?: boolean;
}): ReactNode {
  // Capped at the route's page ceiling, so Next stops where the server does.
  const totalPages = runsPageCount(total, pageSize, withStartupFilter);
  if (total <= pageSize) {
    return null;
  }

  const rangeStart = (page - 1) * pageSize + 1;
  const rangeEnd = Math.min(page * pageSize, total);

  return (
    <nav
      aria-label="Pagination"
      className="flex flex-wrap items-center gap-x-2 gap-y-1"
    >
      <span className="whitespace-nowrap font-medium text-foreground/70 text-xs tabular-nums">
        {rangeStart.toLocaleString()}&ndash;{rangeEnd.toLocaleString()} of{" "}
        {total.toLocaleString()}
      </span>
      <div className="flex items-center gap-2">
        <Button
          aria-label="Previous page"
          className="size-7 p-0"
          disabled={page <= 1 || loading}
          onClick={() => onPageChange(page - 1)}
          size="sm"
          variant="ghost"
        >
          <ChevronLeft className="size-3.5" />
        </Button>
        <Button
          aria-label="Next page"
          className="size-7 p-0"
          disabled={page >= totalPages || loading}
          onClick={() => onPageChange(page + 1)}
          size="sm"
          variant="ghost"
        >
          <ChevronRight className="size-3.5" />
        </Button>
      </div>
    </nav>
  );
}

// Exported for the unit test of waiting-run grouping.
export function RunsTableContent({
  isEmpty,
  retentionCutoff,
  runs,
  pageLoading,
}: {
  isEmpty: boolean;
  retentionCutoff?: string | null;
  runs: UnifiedRun[];
  pageLoading: boolean;
}): ReactNode {
  // Open waiting rows by state key, so a poll or a newer run keeps them open; a new page remounts this.
  const [openGroups, setOpenGroups] = useState<ReadonlySet<string>>(
    () => new Set()
  );
  const toggleGroup = useCallback((key: string): void => {
    setOpenGroups((current) => {
      const next = new Set(current);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  }, []);
  const entries = useMemo(() => groupWaitingRuns(runs, runs.length), [runs]);

  if (isEmpty) {
    return (
      <div className="py-8 text-center text-sm text-foreground/70">
        No runs found for the selected filters
      </div>
    );
  }

  return (
    <div
      className={cn("@container overflow-x-auto", pageLoading && "opacity-50")}
    >
      <table className="min-w-200 w-full text-left">
        <thead>
          <tr className="border-b text-xs text-foreground/70">
            <th className="w-8.5 pb-2 pl-3" />
            <th className="pb-2 pr-3 font-medium">Name</th>
            <th className="pb-2 pr-3 font-medium">Status</th>
            <th className="pb-2 pr-3 font-medium">Source</th>
            <th className="pb-2 pr-3 font-medium">
              <ExplainedText
                className="-my-1 min-h-0 py-1"
                text="Trigger delay, queue and runner start together."
              >
                Startup
              </ExplainedText>
            </th>
            <th className="pb-2 pr-3 font-medium">Execution</th>
            <th className="pb-2 pr-3 font-medium">Network</th>
            <th className="pb-2 pr-3 font-medium">Gas</th>
            <th className="pb-2 pr-3 text-right font-medium">Time</th>
          </tr>
        </thead>
        <tbody>
          {entries.map((entry) =>
            entry.kind === "waiting" ? (
              <WaitingGroupRow
                expanded={openGroups.has(entry.stateKey)}
                group={entry}
                key={`waiting-${entry.stateKey}`}
                onToggle={() => toggleGroup(entry.stateKey)}
                retentionCutoff={retentionCutoff}
              />
            ) : (
              <ExpandableRunRow
                key={entry.run.id}
                retentionCutoff={retentionCutoff}
                run={entry.run}
              />
            )
          )}
        </tbody>
      </table>
    </div>
  );
}

/** For a page 1 the reader turned back to, whose failure is not the part's. */
const TOOK_TOO_LONG: PartFailure = { kind: "timeout", slow: true };

/** The rows' place while the first of them load, or when they could not. */
function RunsPlaceholder({
  failure,
  explains,
}: {
  /** Null while they load. */
  failure: PartFailure | null;
  explains: boolean;
}): ReactNode {
  return (
    <div className="relative">
      <div className={cn(failure && "invisible")}>
        <TableSkeleton />
      </div>
      {failure ? (
        <FailedNote failure={failure} part="runs" />
      ) : (
        <LoadingNote
          className="rounded-lg border bg-card px-6 py-4"
          explains={explains}
          what="runs"
        />
      )}
    </div>
  );
}

/** Shown in place of the rows when the server had to give up. */
function RunsError({
  message,
  loading,
  onRetry,
}: {
  message: string;
  loading: boolean;
  onRetry: () => void;
}): ReactNode {
  return (
    <div className="flex flex-col items-center gap-3 py-8 text-center text-foreground/70 text-sm">
      <p role="alert">{message}</p>
      <Button
        aria-disabled={loading}
        onClick={loading ? undefined : onRetry}
        size="sm"
        variant="outline"
      >
        Retry
      </Button>
    </div>
  );
}

export function RunsTable({
  isChartLoading = false,
}: {
  /** Then the chart explains a long wait, and the list does not. */
  isChartLoading?: boolean;
}): ReactNode {
  const [runsData, setRunsData] = useAtom(analyticsRunsAtom);
  const { failure, pending } = useAtomValue(analyticsRuns.view);
  const state = useAtomValue(analyticsRunsStateAtom);
  const setGate = useSetAtom(analyticsGateAtom);
  const organizationId = useAtomValue(analyticsOrganizationIdAtom);
  const filters = useAtomValue(analyticsRunsFiltersAtom);
  const [runsError, setRunsError] = useAtom(analyticsRunsErrorAtom);
  const router = useRouter();
  const searchParams = useSearchParams();
  const [pageLoading, setPageLoading] = useAtom(analyticsPageLoadingAtom);

  const currentPage = runsError?.page ?? runsData?.page ?? 1;
  const pageSize = runsData?.pageSize ?? 50;

  const hasRestoredPage = useRef(false);
  const pageRequest = useRef<AbortController | null>(null);
  const handlePageChange = useCallback(
    async (newPage: number): Promise<void> => {
      // The page in the address is for the first load only.
      hasRestoredPage.current = true;
      const controller = new AbortController();
      pageRequest.current?.abort();
      pageRequest.current = controller;
      setPageLoading(true);

      // Update URL without full navigation
      const url = new URL(window.location.href);
      if (newPage > 1) {
        url.searchParams.set("page", String(newPage));
      } else {
        url.searchParams.delete("page");
      }
      router.replace(url.pathname + url.search, { scroll: false });

      const query = buildRunsQuery({ ...filters, page: newPage });
      const result = await loadJson(
        `/api/analytics/runs?${query}`,
        controller.signal,
        readRuns
      );
      // Another page, period or filter was chosen meanwhile.
      if (pageRequest.current !== controller) {
        return;
      }
      pageRequest.current = null;
      setPageLoading(false);
      if (result.status === "gate") {
        setGate(result.gate);
      } else if (result.status === "loaded") {
        setRunsData(result.data);
        setRunsError(null);
      } else if (result.status === "failed" && result.message !== null) {
        setRunsError({ message: result.message, page: newPage });
      } else {
        toast.error("Failed to load runs");
      }
    },
    [filters, setGate, setRunsData, setRunsError, setPageLoading, router]
  );

  // Nobody waits for a page of another list, or of one that has left.
  const dropPageRequest = useCallback((): void => {
    if (pageRequest.current) {
      pageRequest.current.abort();
      pageRequest.current = null;
      setPageLoading(false);
    }
  }, [setPageLoading]);
  useEffect(() => dropPageRequest, [dropPageRequest]);
  const listFor = useRef({ filters, organizationId });
  useEffect(() => {
    const last = listFor.current;
    listFor.current = { filters, organizationId };
    if (last.filters !== filters || last.organizationId !== organizationId) {
      dropPageRequest();
    }
  }, [filters, organizationId, dropPageRequest]);

  // A changed filter set restarts the listing at page 1 - useAnalytics refetches
  // without a page - so a ?page= left in the URL outlives the result it
  // described, and the restore below would replay it against a filter set that
  // never produced it. Dropping it keeps the URL and the rendered page in step.
  const filterKey = JSON.stringify(filters);
  const lastFilterKey = useRef(filterKey);
  useEffect(() => {
    if (lastFilterKey.current === filterKey) {
      return;
    }
    lastFilterKey.current = filterKey;
    setRunsError((current) => (current ? { ...current, page: 1 } : null));
    const url = new URL(window.location.href);
    if (!url.searchParams.has("page")) {
      return;
    }
    url.searchParams.delete("page");
    router.replace(url.pathname + url.search, { scroll: false });
  }, [filterKey, router, setRunsError]);

  // Restore page from URL ?page= param once after initial data load
  const urlPage = Number(searchParams.get("page")) || 1;
  useEffect(() => {
    if (hasRestoredPage.current || !runsData || urlPage <= 1) {
      return;
    }
    hasRestoredPage.current = true;
    handlePageChange(urlPage).catch(() => {
      /* noop - errors handled with toast in handlePageChange */
    });
  }, [urlPage, runsData, handlePageChange]);

  // Every filter, search included, now narrows the query, so the page the
  // server returned is the page to render. Filtering it again here would make
  // the row count disagree with the pagination total.
  const runs = runsData?.runs ?? [];

  const withStartupFilter =
    filters.latencies.length > 0 || filters.startup !== null;
  const total = runsData?.total ?? 0;
  const isLastStartupPage =
    withStartupFilter &&
    total > STARTUP_FILTER_MAX_RUNS &&
    currentPage >= runsPageCount(total, pageSize, true);

  const isEmpty = runs.length === 0;
  // A first page is asked again with Refresh, like every other part.
  const pageError =
    state === "failed" && runsError && runsError.page > 1 ? runsError : null;

  return (
    <ChainDisplayProvider>
      <div
        className="flex gap-0 overflow-hidden rounded-xl border"
        data-ready={String(state === "loaded")}
        data-state={state}
        data-testid="runs-table"
      >
        <ProjectDrawer />
        {/* On a phone the open Projects drawer takes the card's place. */}
        <Card className="flex-1 rounded-none border-0 peer-data-replaces-card:hidden">
          <CardHeader>
            {/* When the card is too narrow for one row (a small phone, or a
                tablet with the sidebar flyout and Projects open), the count
                moves under the title rather than both squeezing, and the
                arrows stay together. */}
            <CardTitle className="flex min-h-7 flex-wrap items-center justify-between gap-y-2">
              <span>Workflow Runs</span>
              <Pagination
                loading={pageLoading}
                onPageChange={(p) => {
                  handlePageChange(p).catch(() => {
                    /* noop - errors handled with toast in handlePageChange */
                  });
                }}
                page={currentPage}
                pageSize={pageSize}
                total={total}
                withStartupFilter={withStartupFilter}
              />
            </CardTitle>
          </CardHeader>
          <CardContent>
            {pageError ? (
              <RunsError
                loading={pageLoading || pending}
                message={pageError.message}
                onRetry={() => {
                  handlePageChange(pageError.page).catch(() => {
                    /* noop - errors handled in handlePageChange */
                  });
                }}
              />
            ) : null}
            {state !== "loaded" && !pageError ? (
              <RunsPlaceholder
                explains={!isChartLoading}
                failure={state === "failed" ? (failure ?? TOOK_TOO_LONG) : null}
              />
            ) : null}
            {state === "loaded" ? (
              <RunsTableContent
                isEmpty={isEmpty}
                key={currentPage}
                pageLoading={pageLoading}
                retentionCutoff={runsData?.stepLogRetentionCutoff}
                runs={runs}
              />
            ) : null}
            {isLastStartupPage && state === "loaded" ? (
              <p className="pt-4 text-center text-foreground/70 text-xs">
                Showing the newest{" "}
                {STARTUP_FILTER_MAX_RUNS.toLocaleString("en-US")} runs. Choose a
                shorter range to see older ones.
              </p>
            ) : null}
          </CardContent>
        </Card>
      </div>
    </ChainDisplayProvider>
  );
}
