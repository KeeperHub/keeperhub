"use client";

import { useAtomValue } from "jotai";
import type { ReactNode } from "react";
import { useLayoutEffect, useRef, useState } from "react";
import { LowLatencyUpgradeButton } from "@/components/billing/low-latency-upgrade";
import { Button } from "@/components/ui/button";
import { ExplainedText } from "@/components/ui/explained-text";
import { Skeleton } from "@/components/ui/skeleton";
import { useFeatureLock } from "@/hooks/use-features";
import {
  averageHelp,
  averageText,
  type LowLatencyNote,
  lowLatencyNote,
  PREVIOUS_PERIOD,
  recordedSinceText,
  type ShownAverages,
  shortDay,
  shownAverage,
  shownAverages,
  shownPreviousAverages,
  showsLowLatencyUse,
  slowestRunHref,
} from "@/lib/analytics/run-times-view";
import type {
  RunTimesMetric,
  RunTimesResponse,
  SlowestRun,
} from "@/lib/analytics/types";
import {
  analyticsCustomStartAtom,
  analyticsRangeAtom,
} from "@/lib/atoms/analytics";
import { useOrgAccess } from "@/lib/hooks/use-org-access";
import { cn } from "@/lib/utils";
import { LOW_LATENCY_START_FEATURE_ID } from "@/lib/workflow/execution-priority";
import { statusText } from "@/lib/workflow/run-status-text";
import { ChartLegend, TotalsLine } from "./chart-parts";
import { NewTabLink } from "./new-tab-link";
import { computeDelta, DeltaDisplay } from "./period-comparison";
import { RUN_TIMES_COLORS, RunTimesChart } from "./run-times-chart";
import { SlowestWorkflows } from "./slowest-workflows";
import { useRunTimes } from "./use-run-times";

const HELP = {
  slowestRun:
    "The slowest of the workflow runs that started and ended. Opens in a new tab.",
  neverStarted: `Runs that stopped before their first step. They have no Execution time, so this average leaves them out. They can still count toward your plan. To find them, filter by Status: ${statusText("system_error").word}, ${statusText("error").word} or ${statusText("cancelled").word}. In that list they have no Execution time.`,
} as const;

const EMPTY_TEXT: Record<RunTimesMetric, string> = {
  startup:
    "No startup times recorded in this range. Runs whose trigger time is not known are left out.",
  execution: "No execution times recorded in this range",
  total:
    "No total run times recorded in this range. Runs whose trigger time is not known are left out.",
};

/** The change against the period before: faster is green, slower is red. */
function Change({
  data,
  averages,
}: {
  data: RunTimesResponse;
  averages: ShownAverages;
}): ReactNode {
  const range = useAtomValue(analyticsRangeAtom);
  const before = shownPreviousAverages(data);
  // "<0.001ms" has no known size, so there is no change to or from it.
  if (before === null || averages[data.metric] === 0) {
    return null;
  }
  // From the values as they are written, so equal ones never show a change.
  // A Total is cut once more, because its two parts add up to a finer value.
  const delta = computeDelta(
    shownAverage(averages[data.metric]),
    shownAverage(before[data.metric])
  );
  if (delta === null) {
    return null;
  }
  const period = PREVIOUS_PERIOD[range];
  return (
    <>
      <DeltaDisplay delta={delta} invertColor />
      {delta === 0 ? null : (
        <span className="sr-only">{delta < 0 ? "faster" : "slower"}</span>
      )}
      <span>
        vs <span className="@min-[17.5rem]:hidden">{period.short}</span>
        <span className="hidden @min-[17.5rem]:inline">{period.long}</span>
      </span>
    </>
  );
}

function SlowestRunFigure({ run }: { run: SlowestRun }): ReactNode {
  return (
    <span className="flex min-w-0 max-w-full items-center gap-1.5">
      <ExplainedText className="shrink-0" text={HELP.slowestRun}>
        Slowest run
      </ExplainedText>
      <NewTabLink
        className="shrink-0 font-semibold text-foreground text-sm"
        href={slowestRunHref(run)}
      >
        {averageText(run.ms)}
      </NewTabLink>
      <span className="flex min-w-0">
        <span className="truncate">{run.workflowName}</span>
        <span className="shrink-0">, {shortDay(run.createdAt)}</span>
      </span>
    </span>
  );
}

function NeverStarted({ count }: { count: number }): ReactNode {
  return (
    <span className="flex items-center gap-1.5">
      <span className="font-semibold text-foreground text-sm">
        {count.toLocaleString("en-US")}
      </span>
      <ExplainedText text={HELP.neverStarted}>never started</ExplainedText>
    </span>
  );
}

function Figures({
  data,
  averages,
}: {
  data: RunTimesResponse;
  averages: ShownAverages | null;
}): ReactNode {
  const range = useAtomValue(analyticsRangeAtom);
  const customStart = useAtomValue(analyticsCustomStartAtom);
  const { metric, slowestRun } = data;
  const neverStarted = data.neverStartedCount ?? 0;
  const since = recordedSinceText(
    data.recordedSince,
    range,
    customStart,
    Date.now()
  );
  return (
    <TotalsLine
      className="items-center gap-x-7 text-foreground/70 tabular-nums"
      testId="run-times-figures"
    >
      {averages ? (
        <span className="flex flex-wrap items-center gap-x-1.5">
          <ExplainedText text={averageHelp(metric)}>Average</ExplainedText>
          <span className="font-semibold text-foreground text-sm">
            {averageText(averages[metric])}
          </span>
          <Change averages={averages} data={data} />
        </span>
      ) : null}
      {averages && metric === "total" ? (
        <ChartLegend
          className="min-h-6 text-foreground/70"
          entries={[
            {
              name: "Startup",
              color: RUN_TIMES_COLORS.startup,
              value: averageText(averages.startup),
            },
            {
              name: "Execution",
              color: RUN_TIMES_COLORS.execution,
              value: averageText(averages.execution),
            },
          ]}
        />
      ) : null}
      {averages && slowestRun ? <SlowestRunFigure run={slowestRun} /> : null}
      {metric === "startup" && neverStarted > 0 ? (
        <NeverStarted count={neverStarted} />
      ) : null}
      {averages && since ? <span>Recorded since {since}</span> : null}
    </TotalsLine>
  );
}

function Note({ note }: { note: LowLatencyNote }): ReactNode {
  const { averageRunnerStart, action } = note;
  return (
    <div
      className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-lg border bg-muted/30 px-3 py-2 text-foreground/70 text-xs"
      data-testid="low-latency-note"
    >
      <p>
        {averageRunnerStart ? (
          <>
            Runner start took{" "}
            <b className="text-foreground">{averageRunnerStart}</b> on average.
            With Low latency, it is usually under 1s.{" "}
          </>
        ) : null}
        {action === "get" && !averageRunnerStart
          ? "Low latency starts runs on a warm runner when one is available."
          : null}
        {action === "turn-on"
          ? "Your plan includes Low latency. Turn it on in a workflow's trigger, under Startup latency."
          : null}
      </p>
      {action === "get" ? <LowLatencyUpgradeButton /> : null}
    </div>
  );
}

function Message({ children }: { children: ReactNode }): ReactNode {
  return (
    <div className="flex h-75 flex-col items-center justify-center gap-3 text-center text-foreground/70 text-sm">
      {children}
    </div>
  );
}

/** Stands in for all parts at once: they appear together. */
function LoadingTimes(): ReactNode {
  return (
    <div className="space-y-4" data-testid="run-times-loading">
      <Skeleton className="h-6 w-60 max-w-full rounded-none" />
      <Skeleton className="h-75 rounded-none" />
      <Skeleton className="h-10 rounded-none" />
    </div>
  );
}

function LoadedTimes({
  data,
  isListOpen,
  onToggleList,
}: {
  data: RunTimesResponse;
  isListOpen: boolean;
  onToggleList: () => void;
}): ReactNode {
  const range = useAtomValue(analyticsRangeAtom);
  const { hasBilling, locked } = useFeatureLock(LOW_LATENCY_START_FEATURE_ID);
  const averages = shownAverages(data);
  const { canEdit } = useOrgAccess();
  const note = lowLatencyNote(data, {
    canOffer: hasBilling,
    planLacksIt: locked,
    canEdit,
  });
  if (!averages) {
    return (
      <>
        <Figures averages={null} data={data} />
        <Message>
          <p data-testid="run-times-empty">{EMPTY_TEXT[data.metric]}</p>
        </Message>
      </>
    );
  }
  return (
    <div className="space-y-4">
      <Figures averages={averages} data={data} />
      <RunTimesChart data={data} />
      {note ? <Note note={note} /> : null}
      <SlowestWorkflows
        isOpen={isListOpen}
        metric={data.metric}
        onToggle={onToggleList}
        range={range}
        showsUse={showsLowLatencyUse(data, locked)}
        workflows={data.slowestWorkflows}
      />
    </div>
  );
}

/** Startup, Execution or Total run times: the chart card's last three views. */
export function RunTimesView({
  metric,
}: {
  metric: RunTimesMetric;
}): ReactNode {
  const { data, error, loading, retry } = useRunTimes(metric);
  // Closed again after another choice.
  const [openFor, setOpenFor] = useState<RunTimesMetric | null>(null);
  const [lastMetric, setLastMetric] = useState(metric);
  if (lastMetric !== metric) {
    setLastMetric(metric);
    setOpenFor(null);
  }

  // The card keeps the height it last had until the next times are there.
  const container = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState<number>();
  useLayoutEffect(() => {
    if (data) {
      setHeight(container.current?.firstElementChild?.clientHeight);
    }
  }, [data]);

  return (
    <div
      className="@container"
      data-ready={String(!loading)}
      data-testid="run-times"
      ref={container}
      style={{ minHeight: data ? undefined : height }}
    >
      <div className={cn(loading && data && "opacity-50")}>
        {error ? (
          <Message>
            <p role="alert">{error}</p>
            <Button
              disabled={loading}
              onClick={retry}
              size="sm"
              variant="outline"
            >
              Retry
            </Button>
          </Message>
        ) : null}
        {data ? (
          <LoadedTimes
            data={data}
            isListOpen={openFor === metric}
            onToggleList={() =>
              setOpenFor((current) => (current === metric ? null : metric))
            }
          />
        ) : null}
        {data || error ? null : <LoadingTimes />}
      </div>
    </div>
  );
}
