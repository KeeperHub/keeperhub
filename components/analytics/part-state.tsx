"use client";

import { useAtomValue } from "jotai";
import type { ReactNode } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import {
  type AnalyticsPart,
  failedText,
  type PartFailure,
} from "@/lib/analytics/parts";
import { analyticsRangeAtom } from "@/lib/atoms/analytics";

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

/** The place of a chart that is loading or has failed. Grows in a flex column. */
export function ChartPlaceholder({
  part,
  failure,
}: {
  part: "executions" | "rpc";
  /** Null while it loads. */
  failure: PartFailure | null;
}): ReactNode {
  return (
    <div className="relative min-h-75 grow">
      {failure ? (
        <FailedNote failure={failure} part={part} />
      ) : (
        // Square corners fit inside the card's: its padding is wider than its radius.
        <Skeleton className="absolute inset-0 rounded-none" />
      )}
    </div>
  );
}
