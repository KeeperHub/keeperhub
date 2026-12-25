"use client";

import type { ReactNode } from "react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Tooltip as RechartsTooltip,
  ResponsiveContainer,
  XAxis,
  YAxis,
} from "recharts";
import {
  averageText,
  axisText,
  axisTicks,
  shownAverages,
  slowestRunText,
} from "@/lib/analytics/run-times-view";
import type {
  RunTimesBucket,
  RunTimesMetric,
  RunTimesResponse,
} from "@/lib/analytics/types";
import { cn } from "@/lib/utils";
import { LegendDot } from "./chart-parts";
import {
  CHART_TOOLTIP_CLASS,
  formatTimestamp,
  formatTooltipTimestamp,
} from "./time-series-chart";

export const RUN_TIMES_COLORS = {
  // Solid, so the grid does not show through a bar.
  startup:
    "color-mix(in srgb, var(--color-foreground) 50%, var(--color-background))",
  execution: "var(--color-foreground)",
} as const;

const AXIS_TICK = {
  fill: "color-mix(in srgb, var(--color-foreground) 70%, transparent)",
  fontSize: 12,
};
const MAX_BAR_WIDTH = 28;
const BAR_CORNERS: [number, number, number, number] = [3, 3, 0, 0];

type BarData = RunTimesBucket & {
  /** Null leaves a gap: no run is not a run of 0s. */
  startup: number | null;
  execution: number | null;
};

function TooltipLine({
  name,
  value,
  color,
}: {
  name: string;
  value: ReactNode;
  color?: string;
}): ReactNode {
  return (
    <div className="flex items-center justify-between gap-6">
      <span className="flex shrink-0 items-center gap-1.5 text-foreground/70">
        {color ? <LegendDot color={color} /> : null}
        {name}
      </span>
      <span className="min-w-0 truncate">{value}</span>
    </div>
  );
}

/** The day, its runs and averages, and the slowest run with its workflow. */
export function RunTimesTooltip({
  bucket,
  metric,
  intervalMs,
}: {
  bucket: RunTimesBucket;
  metric: RunTimesMetric;
  intervalMs: number;
}): ReactNode {
  const averages = shownAverages(bucket);
  if (!averages) {
    return null;
  }
  return (
    <div
      className={cn(CHART_TOOLTIP_CLASS, "max-w-64 space-y-1 text-xs")}
      data-testid="run-times-tooltip"
    >
      <div className="flex items-center justify-between gap-6">
        <span className="font-semibold">
          {formatTooltipTimestamp(bucket.timestamp, intervalMs)}
        </span>
        <span className="text-foreground/70">
          {bucket.runCount.toLocaleString("en-US")}{" "}
          {bucket.runCount === 1 ? "run" : "runs"}
        </span>
      </div>
      <TooltipLine
        name="Average"
        value={<b>{averageText(averages[metric])}</b>}
      />
      {metric === "total" ? (
        <>
          <TooltipLine
            color={RUN_TIMES_COLORS.startup}
            name="Startup"
            value={averageText(averages.startup)}
          />
          <TooltipLine
            color={RUN_TIMES_COLORS.execution}
            name="Execution"
            value={averageText(averages.execution)}
          />
        </>
      ) : null}
      {bucket.slowestRun ? (
        <TooltipLine
          name="Slowest run"
          value={`${slowestRunText(bucket.slowestRun, metric)}, ${bucket.slowestRun.workflowName}`}
        />
      ) : null}
    </div>
  );
}

function ChartTooltipContent({
  active,
  payload,
  ...props
}: {
  active?: boolean;
  payload?: { payload?: BarData }[];
  metric: RunTimesMetric;
  intervalMs: number;
}): ReactNode {
  const bucket = payload?.[0]?.payload;
  return active && bucket ? (
    <RunTimesTooltip bucket={bucket} {...props} />
  ) : null;
}

/** A thin line through the bar under the pointer. */
function BarCursor({
  x = 0,
  y = 0,
  width = 0,
  height = 0,
}: {
  x?: number;
  y?: number;
  width?: number;
  height?: number;
}): ReactNode {
  const middle = x + width / 2;
  return (
    <line
      stroke="var(--color-foreground)"
      x1={middle}
      x2={middle}
      y1={y}
      y2={y + height}
    />
  );
}

export function RunTimesChart({
  data: { buckets, intervalMs, metric },
}: {
  data: RunTimesResponse;
}): ReactNode {
  const bars: BarData[] = buckets.map((bucket) => {
    const averages = shownAverages(bucket);
    return {
      ...bucket,
      startup: averages?.startup ?? null,
      execution: averages?.execution ?? null,
    };
  });
  const parts: ("startup" | "execution")[] =
    metric === "total" ? ["startup", "execution"] : [metric];
  const highest = Math.max(
    ...bars.map((bar) => parts.reduce((sum, part) => sum + (bar[part] ?? 0), 0))
  );
  const ticks = axisTicks(highest);
  return (
    <ResponsiveContainer height={300} width="100%">
      <BarChart
        barCategoryGap="25%"
        data={bars}
        margin={{ top: 8, right: 0, bottom: 0, left: 0 }}
      >
        <CartesianGrid className="stroke-border" strokeDasharray="3 3" />
        <XAxis
          axisLine={false}
          dataKey="timestamp"
          minTickGap={24}
          tick={AXIS_TICK}
          tickFormatter={(value: string) => formatTimestamp(value, intervalMs)}
          tickLine={false}
        />
        <YAxis
          axisLine={false}
          domain={[0, ticks.at(-1) ?? 0]}
          tick={AXIS_TICK}
          tickFormatter={axisText}
          tickLine={false}
          ticks={ticks}
          width={48}
        />
        <RechartsTooltip
          content={
            <ChartTooltipContent intervalMs={intervalMs} metric={metric} />
          }
          cursor={<BarCursor />}
          isAnimationActive={false}
        />
        {parts.map((part, index) => (
          <Bar
            dataKey={part}
            fill={RUN_TIMES_COLORS[part]}
            isAnimationActive={false}
            key={part}
            maxBarSize={MAX_BAR_WIDTH}
            radius={index === parts.length - 1 ? BAR_CORNERS : 0}
            stackId="run"
            stroke={parts.length > 1 ? "var(--color-card)" : undefined}
          />
        ))}
      </BarChart>
    </ResponsiveContainer>
  );
}
