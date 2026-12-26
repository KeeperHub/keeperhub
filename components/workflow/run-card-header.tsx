"use client";

import { ChevronDown, ChevronRight, GitBranch } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import { statusText } from "@/lib/workflow/run-status-text";
import {
  runLineSpoken,
  runLineTitle,
  shortDuration,
  shortTimeAgo,
  stepCountLabel,
} from "@/lib/workflow/run-line";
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
  startedAt: string | Date;
  durationMs: number | null;
  stepCount: number;
  ranVersion: number | null;
  onToggle: () => void;
  onSelect: () => void;
  onOpenVersion: (version: number) => void;
};

export function RunCardHeader({
  runNumber,
  status,
  statusDotClass,
  statusIcon,
  isExpanded,
  startedAt,
  durationMs,
  stepCount,
  ranVersion,
  onToggle,
  onSelect,
  onOpenVersion,
}: RunCardHeaderProps) {
  const runLine = { startedAt, durationMs, stepCount };
  const { word, sentence } = statusText(status);
  const isLinked = runNumber === null;
  const stepsName = `Steps of ${isLinked ? "the linked run" : `run #${runNumber}`}`;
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

      {/* The version pill sits on the title row, so the info line has the full width. */}
      <div className="relative min-w-0 flex-1">
        {/* Selecting a run also opens or closes it. */}
        <button
          aria-expanded={isExpanded}
          className="w-full min-w-0 text-left transition-colors hover:opacity-80"
          onClick={onSelect}
          type="button"
        >
          {/* The word goes under the number where it does not fit beside it and the version. */}
          <div
            className={cn(
              "mb-1 flex flex-wrap items-center gap-x-2",
              ranVersion !== null && "pr-16"
            )}
          >
            <span className="font-semibold text-sm">{isLinked ? "Linked run" : `Run #${runNumber}`}</span>
            <span className="whitespace-nowrap text-foreground/70 text-xs">
              {word}
            </span>
          </div>
          <div
            className="flex min-w-0 items-center gap-1.5 overflow-hidden whitespace-nowrap text-muted-foreground text-xs tabular-nums"
            data-testid="run-line"
            title={runLineTitle(runLine)}
          >
            <span className="sr-only">{runLineSpoken(runLine)}</span>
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
            {durationMs !== null && (
              <>
                <span aria-hidden="true">·</span>
                <span aria-hidden="true" className="shrink-0">
                  {shortDuration(durationMs)}
                </span>
              </>
            )}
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

        {ranVersion !== null && (
          // On touch its target grows up into the card padding, never onto the info line.
          <button
            aria-label={`v${ranVersion}: ran version ${ranVersion}, open in History`}
            className="absolute top-0 right-0 flex items-center gap-1 rounded-full border border-border bg-card px-2 py-0.5 font-medium text-muted-foreground text-xs transition-colors hover:bg-muted hover:text-foreground pointer-coarse:after:absolute pointer-coarse:after:-top-2.75 pointer-coarse:after:right-0 pointer-coarse:after:bottom-0 pointer-coarse:after:-left-1"
            onClick={() => onOpenVersion(ranVersion)}
            title={`Ran version ${ranVersion}: open in History`}
            type="button"
          >
            <GitBranch aria-hidden="true" className="size-3" />v{ranVersion}
          </button>
        )}
      </div>

      <button
        aria-expanded={isExpanded}
        aria-label={stepsName}
        className="flex size-6 shrink-0 items-center justify-center rounded transition-colors hover:bg-muted pointer-coarse:-m-2.5 pointer-coarse:size-11"
        onClick={onToggle}
        type="button"
      >
        {isExpanded ? (
          <ChevronDown className="h-4 w-4 text-muted-foreground" />
        ) : (
          <ChevronRight className="h-4 w-4 text-muted-foreground" />
        )}
      </button>
    </div>
  );
}
