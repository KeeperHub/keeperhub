import { X } from "lucide-react";
import type { ComponentProps, JSX, ReactNode } from "react";
import { cn } from "@/lib/utils";
import { exactDuration, measuredDuration } from "@/lib/workflow/run-line";
import { clockTime } from "@/lib/workflow/run-startup";
import { GroupArrow } from "./group-heading";

/** The rows of an opened run's Execution, in the Runs panel and in Analytics. */

// Where a step's circle, its line and its text begin: arrows are at the left
// edge at every level, and a loop's steps move in once, however deep they are.
export const STEP_INSET = {
  top: { circle: "left-5.5", line: "left-8", text: "pl-12.5" },
  nested: { circle: "left-12.5", line: "left-15", text: "pl-19.5" },
} as const;

/** The line that joins a step's circle with the ones above and below it. */
export function StepRail({
  isFirst,
  isLast,
  nested,
}: {
  isFirst: boolean;
  isLast: boolean;
  nested: boolean;
}): JSX.Element {
  const { line } = STEP_INSET[nested ? "nested" : "top"];
  return (
    <>
      {!isFirst && (
        <div className={cn("absolute top-0 h-1.5 w-px bg-border", line)} />
      )}
      {!isLast && (
        <div className={cn("absolute top-6.5 bottom-0 w-px bg-border", line)} />
      )}
    </>
  );
}

/** The length of a step, a loop or an iteration. Times are whole milliseconds, so 0 is less than one. */
function StepLength({
  className,
  ms,
}: {
  className?: string;
  ms: number;
}): ReactNode {
  return (
    <span
      className={cn(
        "shrink-0 text-foreground/70 text-xs tabular-nums",
        className
      )}
      title={ms < 1 ? measuredDuration(ms) : exactDuration(ms)}
    >
      {measuredDuration(ms)}
    </span>
  );
}

/** The coloured circle at the start of a step; takes a tooltip's props too. */
export function StepCircle({
  nested,
  className,
  ...props
}: ComponentProps<"span"> & {
  /** In a loop. */
  nested: boolean;
}): JSX.Element {
  return (
    <span
      {...props}
      className={cn(
        "absolute top-1.5 flex size-5 items-center justify-center rounded-full",
        STEP_INSET[nested ? "nested" : "top"].circle,
        className
      )}
    />
  );
}

type StepLineProps = {
  name: string;
  startedAt: string | Date;
  durationMs: number | null;
  /** A StepCircle. */
  circle: ReactNode;
  /** The status for screen readers, unless something else says it. */
  spokenStatus?: string;
  /** Otherwise a long name takes two lines. */
  showFullName: boolean;
};

/** A step's circle, name, start and length. */
export function StepLine({
  name,
  startedAt,
  durationMs,
  circle,
  spokenStatus,
  showFullName,
}: StepLineProps): JSX.Element {
  return (
    <>
      {circle}
      <span className="flex flex-wrap items-start justify-end gap-x-2 tabular-nums">
        <span
          className={cn(
            // Where the name gets less than this, the times go under it.
            "min-w-14 flex-1 wrap-anywhere",
            !showFullName && "line-clamp-2"
          )}
          title={name}
        >
          {name}
        </span>
        {spokenStatus && <span className="sr-only">{spokenStatus}</span>}
        <span className="flex flex-wrap justify-end gap-x-2">
          <span className="text-foreground/70">
            {clockTime(new Date(startedAt).getTime())}
          </span>
          <span className="min-w-12 text-right">
            {durationMs !== null && (
              <StepLength className="text-foreground" ms={durationMs} />
            )}
          </span>
        </span>
      </span>
    </>
  );
}

/** Expand/collapse button for a single iteration with duration and error indicator. */
export function IterationHeader({
  iterationIndex,
  isExpanded,
  hasError,
  durationMs,
  nested,
  onToggle,
}: {
  iterationIndex: number;
  isExpanded: boolean;
  hasError: boolean;
  /** Null when it is not known. */
  durationMs: number | null;
  /** In a loop inside a loop. */
  nested: boolean;
  onToggle: () => void;
}): JSX.Element {
  return (
    <button
      aria-expanded={isExpanded}
      className={cn(
        "relative flex min-h-8 w-full items-center gap-2 text-left text-xs transition-colors hover:bg-muted/50",
        STEP_INSET[nested ? "nested" : "top"].text
      )}
      onClick={onToggle}
      type="button"
    >
      <span className="absolute left-0">
        <GroupArrow isOpen={isExpanded} />
      </span>
      <span className="shrink-0 text-foreground/70">Iteration {iterationIndex + 1}</span>
      {hasError && (
        <>
          <X aria-hidden="true" className="size-3 text-destructive" />
          <span className="sr-only">failed</span>
        </>
      )}
      {durationMs !== null && (
        <StepLength className="ml-auto text-foreground" ms={durationMs} />
      )}
    </button>
  );
}
