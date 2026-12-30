"use client";

import { ArrowDown, ArrowUp, Info } from "lucide-react";
import type { ReactNode } from "react";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import type { TimeRange } from "@/lib/analytics/types";
import { cn } from "@/lib/utils";

/** The change against the previous period, in the number cards and the graphs. */

/** In percent; null when there is nothing to compare with. */
export function computeDelta(current: number, previous: number): number | null {
  if (previous === 0) {
    return null;
  }
  return ((current - previous) / previous) * 100;
}

/** A percentage of 0 or more as it is written: cut, not rounded, so 99.999 never reads as 100. */
export function cutPercent(percent: number): number {
  // The small part undoes float errors: 1.15 * 100 is 114.99999999999999.
  return Math.floor(percent * 100 + 1e-6) / 100;
}

/** A rate as it is written: "<0.01%" for one above 0 that cuts to 0. */
export function percentText(percent: number): string {
  const cut = cutPercent(percent);
  return cut === 0 && percent > 0 ? "<0.01%" : `${cut.toFixed(2)}%`;
}

function changeText(delta: number): string {
  const percent = cutPercent(Math.abs(delta));
  return percent === 0 ? "<0.01%" : `${percent.toFixed(2)}%`;
}

type DeltaDisplayProps = {
  delta: number | null;
  invertColor?: boolean;
  tooltip?: string;
};

export function DeltaDisplay({
  delta,
  invertColor = false,
  tooltip,
}: DeltaDisplayProps): ReactNode {
  if (delta === null) {
    return null;
  }

  const isPositive = delta > 0;
  const isNeutral = delta === 0;
  const isGood = invertColor ? !isPositive : isPositive;
  const Icon = isPositive ? ArrowUp : ArrowDown;

  const content = isNeutral ? (
    <span className="text-xs font-medium">0%</span>
  ) : (
    <span
      className={cn(
        "flex items-center gap-0.5 text-xs font-medium",
        isGood
          ? "text-green-600 dark:text-green-400"
          : "text-red-600 dark:text-red-400"
      )}
    >
      <Icon className="size-3" />
      {changeText(delta)}
    </span>
  );

  if (!tooltip) {
    return content;
  }

  return (
    <span className="flex items-center gap-1">
      {content}
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            aria-label="About this percentage"
            className="inline-flex items-center text-foreground/70 transition-colors hover:text-foreground"
            type="button"
          >
            <Info className="size-3" />
          </button>
        </TooltipTrigger>
        <TooltipContent className="max-w-xs">{tooltip}</TooltipContent>
      </Tooltip>
    </span>
  );
}

export const COMPARISON_LABELS: Record<TimeRange, string> = {
  "1h": "the previous hour",
  "24h": "the previous 24 hours",
  "7d": "the previous 7 days",
  "30d": "the previous 30 days",
  custom: "the preceding period of equal length",
};
