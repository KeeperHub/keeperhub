"use client";

import { ChevronDown, ChevronRight } from "lucide-react";
import type { ReactNode } from "react";
import { TOOLTIP_SURFACE } from "@/components/ui/explained-text";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import {
  type RunLine,
  runLineSpoken,
  runLineTitle,
  shortTimeAgo,
  stepCountLabel,
} from "@/lib/workflow/run-line";
import { LATENCY_NAMES, type Latency } from "@/lib/workflow/run-startup";
import { RunPill, VersionPill } from "./run-pill";
import { LatencyIcon } from "./start-type-label";

// A run's status in a word or two, for the status button's name.
const SPOKEN_STATUS: Record<string, string> = {
  success: "succeeded",
  error: "failed",
  system_error: "system error",
  running: "running",
  cancelled: "cancelled",
  skipped: "skipped",
  not_landed: "not landed",
  unconfirmed: "unconfirmed",
};

function spokenRunStatus(status: string): string {
  return SPOKEN_STATUS[status] ?? "pending";
}

/** The step count a card shows: an open run's loaded logs can be a poll ahead of the list. */
export function runCardStepCount(
  listedCount: number,
  isExpanded: boolean,
  loadedLogs: readonly { nodeId: string }[]
): number {
  if (!isExpanded) {
    return listedCount;
  }
  return Math.max(listedCount, new Set(loadedLogs.map((log) => log.nodeId)).size);
}

type RunCardHeaderProps = {
  runNumber: number;
  status: string;
  statusTitle: string;
  statusDotClass: string;
  statusIcon: ReactNode;
  isExpanded: boolean;
  line: RunLine;
  /** Null when nothing is known about how it started. */
  latency: Latency | null;
  latencySentence: string | null;
  ranVersion: number | null;
  onToggle: () => void;
  onSelect: () => void;
  /** Opens the run with its Startup open. */
  onOpenStartup: () => void;
  onOpenVersion: (version: number) => void;
};

export function RunCardHeader({
  runNumber,
  status,
  statusTitle,
  statusDotClass,
  statusIcon,
  isExpanded,
  line,
  latency,
  latencySentence,
  ranVersion,
  onToggle,
  onSelect,
  onOpenStartup,
  onOpenVersion,
}: RunCardHeaderProps): ReactNode {
  const { startedAt, stepCount } = line;
  const stepsName = `Steps of run #${runNumber}`;
  return (
    <div className="flex w-full items-center gap-3 p-4">
      {/* Grows to 44px on touch without moving the card's content. */}
      <button
        aria-expanded={isExpanded}
        aria-label={`${stepsName}, ${spokenRunStatus(status)}`}
        className="flex size-6 shrink-0 items-center justify-center rounded-full border-0 transition-colors hover:bg-muted pointer-coarse:-m-2.5 pointer-coarse:size-11"
        onClick={onToggle}
        type="button"
      >
        <div
          className={cn(
            "flex size-5 items-center justify-center rounded-full border-0",
            statusDotClass
          )}
          title={statusTitle}
        >
          {statusIcon}
        </div>
      </button>

      {/* The pills sit on the title row, so the info line has the full width. */}
      <div className="relative min-w-0 flex-1">
        {/* Selecting a run also opens or closes it. */}
        <button
          aria-expanded={isExpanded}
          className="w-full min-w-0 text-left transition-colors hover:opacity-80"
          onClick={onSelect}
          type="button"
        >
          <div className="mb-1 flex items-center gap-2">
            <span className="font-semibold text-sm">Run #{runNumber}</span>
          </div>
          <div
            className="flex min-w-0 items-center gap-1.5 overflow-hidden whitespace-nowrap text-foreground/70 text-xs tabular-nums"
            data-testid="run-line"
            title={runLineTitle(line)}
          >
            <span className="sr-only">{runLineSpoken(line)}</span>
            {/* Shrinks first ("ago" wraps out of sight), never below "11mo"; then the step count truncates. */}
            <span
              aria-hidden="true"
              className="flex h-4 min-w-min shrink-100 flex-wrap gap-x-1 overflow-hidden"
              data-testid="run-time-ago"
            >
              {shortTimeAgo(startedAt).map((part) =>
                part === "" ? null : <span key={part}>{part}</span>
              )}
            </span>
            {stepCount > 0 && (
              <>
                <span aria-hidden="true">·</span>
                <span
                  aria-hidden="true"
                  className="min-w-0 truncate"
                  data-testid="run-step-count"
                >
                  {stepCountLabel(stepCount)}
                </span>
              </>
            )}
          </div>
        </button>

        <div className="absolute top-0 right-0 flex items-center gap-1.5">
          {latency !== null && (
            <Tooltip>
              <TooltipTrigger asChild>
                <RunPill
                  aria-label={`${LATENCY_NAMES[latency]}, show startup of run #${runNumber}`}
                  onClick={onOpenStartup}
                >
                  <LatencyIcon className="size-3.5" latency={latency} />
                </RunPill>
              </TooltipTrigger>
              <TooltipContent className={cn(TOOLTIP_SURFACE, "max-w-xs")}>
                <div className="font-medium">{LATENCY_NAMES[latency]}</div>
                {latencySentence && (
                  <div className="text-foreground/70">{latencySentence}</div>
                )}
              </TooltipContent>
            </Tooltip>
          )}
          {ranVersion !== null && (
            <VersionPill onOpen={onOpenVersion} version={ranVersion} />
          )}
        </div>
      </div>

      <button
        aria-expanded={isExpanded}
        aria-label={stepsName}
        className="flex size-6 shrink-0 items-center justify-center rounded transition-colors hover:bg-muted pointer-coarse:-m-2.5 pointer-coarse:size-11"
        onClick={onToggle}
        type="button"
      >
        {isExpanded ? (
          <ChevronDown className="size-4 text-foreground/70" />
        ) : (
          <ChevronRight className="size-4 text-foreground/70" />
        )}
      </button>
    </div>
  );
}
