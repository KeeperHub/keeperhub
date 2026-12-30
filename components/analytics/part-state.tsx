"use client";

import { useAtomValue } from "jotai";
import type { ReactNode } from "react";
import { Spinner } from "@/components/ui/spinner";
import {
  type AnalyticsPart,
  failedText,
  type PartFailure,
} from "@/lib/analytics/parts";
import {
  analyticsRangeAtom,
  analyticsWaitStageAtom,
} from "@/lib/atoms/analytics";
import { cn } from "@/lib/utils";

/** Over a part's grey blocks, once the wait is long enough to need words. */
export function LoadingNote({
  what,
  explains = true,
  className,
}: {
  what: "chart" | "runs";
  /** Off where another part already explains the wait. */
  explains?: boolean;
  className?: string;
}): ReactNode {
  const stage = useAtomValue(analyticsWaitStageAtom);
  if (stage === 0) {
    return null;
  }
  return (
    <div className="absolute inset-0 flex items-center justify-center px-4 text-center">
      <div className={cn("flex flex-col items-center gap-2", className)}>
        <p className="flex items-center gap-3">
          <Spinner aria-hidden className="size-6 motion-reduce:animate-none" />
          {stage === 2 ? `Still loading ${what}...` : `Loading ${what}...`}
        </p>
        {/* Keeps its place from the start, so nothing moves when it shows. */}
        {explains ? (
          <p className={cn("text-sm", stage < 2 && "invisible")}>
            A lot of data can take longer to load. It will appear here when it
            is ready.
          </p>
        ) : null}
      </div>
    </div>
  );
}

/** Stands in the place of a part that could not be loaded. */
export function FailedNote({
  part,
  failure,
}: {
  part: AnalyticsPart;
  failure: PartFailure;
}): ReactNode {
  const range = useAtomValue(analyticsRangeAtom);
  const [what, next] = failedText(part, failure, range !== "1h");
  return (
    <div
      className="absolute inset-0 flex items-center justify-center px-4 text-center"
      data-testid={`${part}-failed`}
    >
      <p className="max-w-lg text-balance">
        <span className="block">{what}</span> <span>{next}</span>
      </p>
    </div>
  );
}

/** The place of a chart that is loading or has failed. */
export function ChartPlaceholder({
  part,
  failure,
}: {
  part: "executions" | "rpc";
  /** Null while it loads. */
  failure: PartFailure | null;
}): ReactNode {
  return (
    <div className="relative h-75">
      {failure ? (
        <FailedNote failure={failure} part={part} />
      ) : (
        <>
          <div className="h-full animate-pulse rounded bg-muted motion-reduce:animate-none" />
          <LoadingNote what="chart" />
        </>
      )}
    </div>
  );
}
