"use client";

import { type ReactNode, useState } from "react";
import { ExplainedText } from "@/components/ui/explained-text";
import { useCountingNow } from "@/lib/hooks/use-counting-now";
import { startupLength } from "@/lib/workflow/run-line";
import {
  causedAtText,
  executionValue,
  hasStartup,
  isCounting,
  type RunWithTimes,
  runCause,
  scheduleTimeNote,
  shownStartupMs,
} from "@/lib/workflow/run-startup";
import { GroupHeading } from "./group-heading";
import { RunStartup } from "./run-startup";

/** "Triggered by schedule · Dec 22, 2026, 23:00:00 GMT+2". */
export function RunCause({
  run,
  triggerConfig,
}: {
  run: RunWithTimes;
  triggerConfig: Record<string, unknown> | undefined;
}): ReactNode {
  const note = scheduleTimeNote(run, triggerConfig);
  // Each half wraps whole; a dot at the start of a line is cut off.
  const text = (
    <span className="-mb-1 block overflow-hidden pb-1">
      <span className="-ml-3 flex flex-wrap">
        <span className="whitespace-nowrap pl-3">{runCause(run)}</span>
        <span className="relative whitespace-nowrap pl-3">
          <span className="absolute left-0 w-3 text-center">{" · "}</span>
          {causedAtText(run)}
        </span>
      </span>
    </span>
  );
  return (
    <div
      className="text-foreground/70 text-xs tabular-nums"
      data-testid="run-cause"
    >
      {note ? <ExplainedText text={note}>{text}</ExplainedText> : text}
    </div>
  );
}

type OpenedRunTimesProps = {
  run: RunWithTimes;
  /** When its last step ended, while only its transactions are still checked. */
  stepsEndedAt: number | null;
  stoppedBarClass: string;
  canEdit: boolean;
  isOffToday: boolean;
  onTurnOn: () => void;
  /** What the reader chose; undefined keeps how it was when the run was opened. */
  startupOpen: boolean | undefined;
  onStartupOpenChange: (open: boolean) => void;
  /** The steps, or the words that replace them; null while there is nothing to open. */
  steps: ReactNode;
};

/** The Startup and Execution groups of an opened run. */
export function OpenedRunTimes({
  run,
  stepsEndedAt,
  stoppedBarClass,
  canEdit,
  isOffToday,
  onTurnOn,
  startupOpen,
  onStartupOpenChange,
  steps,
}: OpenedRunTimesProps): ReactNode {
  const counting = isCounting(run);
  const now = useCountingNow(counting);
  const waiting = run.startState === "waiting";
  // Decided once, so a run that starts does not close it under the reader.
  const [openAtFirst] = useState(waiting || run.startState === "never_started");
  const [executionOpen, setExecutionOpen] = useState(true);
  const isStartupOpen = startupOpen ?? openAtFirst;
  const startupMs = shownStartupMs(run, now);
  return (
    <div>
      {hasStartup(run) && (
        <>
          <GroupHeading
            isOpen={isStartupOpen}
            name="Startup"
            onToggle={() => onStartupOpenChange(!isStartupOpen)}
            spokenValue={waiting ? "waiting to start" : undefined}
            value={startupMs === null ? "-" : startupLength(startupMs)}
          />
          {isStartupOpen && (
            <RunStartup
              canEdit={canEdit}
              isOffToday={isOffToday}
              now={now}
              onTurnOn={onTurnOn}
              run={run}
              stoppedBarClass={stoppedBarClass}
            />
          )}
          <div className="my-2 h-px bg-border" />
        </>
      )}
      <GroupHeading
        isOpen={executionOpen}
        name="Execution"
        onToggle={steps ? () => setExecutionOpen(!executionOpen) : undefined}
        spokenValue={counting && !waiting ? "still running" : undefined}
        value={executionValue(run, Math.min(now, stepsEndedAt ?? now))}
      />
      {executionOpen && steps}
    </div>
  );
}
