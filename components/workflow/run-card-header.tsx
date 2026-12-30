"use client";

import { ChevronDown, ChevronRight } from "lucide-react";
import type { ReactNode } from "react";
import { TOOLTIP_SURFACE } from "@/components/ui/explained-text";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { statusText } from "@/lib/workflow/run-status-text";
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
import { StatusTooltip } from "./status-tooltip";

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
  /** Null for a linked run outside the loaded list, whose number is not known. */
  runNumber: number | null;
  status: string;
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

/** The title row's space for the pills over its end. */
function pillRoom(hasLatency: boolean, hasVersion: boolean): string | false {
  if (hasLatency) {
    return hasVersion ? "pr-25.5" : "pr-10";
  }
  return hasVersion && "pr-16";
}

export function RunCardHeader({
  runNumber,
  status,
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
  const { word, sentence } = statusText(status);
  const isLinked = runNumber === null;
  const runName = isLinked ? "the linked run" : `run #${runNumber}`;
  const stepsName = `Steps of ${runName}`;
  return (
    <div className="flex w-full items-center gap-3 p-4">
      {/* Grows to 44px on touch without moving the card's content. */}
      <StatusTooltip sentence={sentence} word={word}>
        <button
          aria-expanded={isExpanded}
          aria-label={`${stepsName}, ${word.toLowerCase()}`}
          className="flex size-6 shrink-0 items-center justify-center rounded-full border-0 transition-colors hover:bg-muted pointer-coarse:-m-2.5 pointer-coarse:size-11"
          onClick={onToggle}
          type="button"
        >
          <div
            className={cn(
              "flex size-5 items-center justify-center rounded-full border-0",
              statusDotClass
            )}
          >
            {statusIcon}
          </div>
        </button>
      </StatusTooltip>

      {/* The pills sit on the title row, so the info line has the full width. */}
      <div className="relative min-w-0 flex-1">
        {/* Selecting a run also opens or closes it. */}
        <button
          aria-expanded={isExpanded}
          className="w-full min-w-0 text-left transition-colors hover:opacity-80"
          onClick={onSelect}
          type="button"
        >
          {/* The word goes under the number where it does not fit beside it and the pills. */}
          <div
            className={cn(
              "mb-1 flex flex-wrap items-center gap-x-2",
              pillRoom(latency !== null, ranVersion !== null)
            )}
          >
            <span className="font-semibold text-sm">{isLinked ? "Linked run" : `Run #${runNumber}`}</span>
            <span className="whitespace-nowrap text-foreground/70 text-xs">
              {word}
            </span>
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
                  aria-label={`${LATENCY_NAMES[latency]}, show startup of ${runName}`}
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
