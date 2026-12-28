"use client";

import type { ReactNode } from "react";
import { TapTooltip } from "@/components/ui/explained-text";
import { LatencyIcon } from "@/components/workflow/start-type-label";
import { useFeatureLock } from "@/hooks/use-features";
import type { UnifiedRun } from "@/lib/analytics/types";
import { useCountingNow } from "@/lib/hooks/use-counting-now";
import { LOW_LATENCY_START_FEATURE_ID } from "@/lib/workflow/execution-priority";
import { measuredDuration } from "@/lib/workflow/run-line";
import {
  executionValue,
  isCounting,
  LATENCY_NAMES,
  latencyOf,
  shownStartupMs,
  startupSentence,
} from "@/lib/workflow/run-startup";

/** Placeholder for a cell whose value does not apply to this row. */
export const NO_VALUE = "-";

function LatencyExplanation({ run }: { run: UnifiedRun }): ReactNode {
  const { locked } = useFeatureLock(LOW_LATENCY_START_FEATURE_ID);
  const latency = latencyOf(run, locked);
  return (
    <>
      {latency && <p className="font-semibold">{LATENCY_NAMES[latency]}</p>}
      <p className="text-popover-foreground/70">
        {startupSentence(run, locked)}
      </p>
    </>
  );
}

/** Latency icon, then time or a dash. Without an icon its place stays empty. */
export function StartupCell({ run }: { run: UnifiedRun }): ReactNode {
  const waiting = run.startState === "waiting";
  const { locked } = useFeatureLock(LOW_LATENCY_START_FEATURE_ID);
  const startupMs = shownStartupMs(run, useCountingNow(waiting));
  const latency = latencyOf(run, locked);
  if (startupMs === null && !latency) {
    return NO_VALUE;
  }
  return (
    <span className="flex items-center gap-1">
      {latency ? (
        <TapTooltip text={<LatencyExplanation run={run} />}>
          <button
            className="-ml-1.5 flex size-6 shrink-0 items-center justify-center rounded"
            type="button"
          >
            <LatencyIcon latency={latency} />
            <span className="sr-only">{LATENCY_NAMES[latency]}</span>
          </button>
        </TapTooltip>
      ) : (
        <span className="w-4.5 shrink-0" />
      )}
      <span aria-hidden={waiting ? true : undefined}>
        {startupMs === null ? NO_VALUE : measuredDuration(startupMs)}
      </span>
      {waiting && <span className="sr-only">waiting to start</span>}
    </span>
  );
}

export function ExecutionCell({ run }: { run: UnifiedRun }): ReactNode {
  const counting = isCounting(run) && run.startState !== "waiting";
  const now = useCountingNow(counting);
  if (run.startState === undefined) {
    // A server from before the run times.
    return run.durationMs === null
      ? NO_VALUE
      : measuredDuration(run.durationMs);
  }
  if (run.startState === "waiting" || run.startState === "never_started") {
    return NO_VALUE;
  }
  const value = executionValue(run, now);
  return counting ? (
    <>
      <span aria-hidden="true">{value}</span>
      <span className="sr-only">still running</span>
    </>
  ) : (
    value
  );
}
