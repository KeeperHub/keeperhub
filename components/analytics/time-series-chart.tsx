"use client";

import { useAtomValue } from "jotai";
import type { ReactNode } from "react";
import { useMemo } from "react";
import {
  Area,
  AreaChart,
  CartesianGrid,
  Tooltip as RechartsTooltip,
  ResponsiveContainer,
  XAxis,
  YAxis,
} from "recharts";
import { STATUS_DISPLAY } from "@/lib/analytics/status-display";
import {
  analyticsLoadingAtom,
  analyticsTimeSeriesAtom,
  analyticsTimeSeriesIntervalAtom,
} from "@/lib/atoms/analytics";
import { DAY_MS } from "@/lib/utils/duration";
import { LegendDot } from "./chart-parts";

// Each band reads its colour and name from the shared status palette, so it
// matches that status's badge in the table and its swatch in the filter.
const CHART_STATUSES = {
  success: STATUS_DISPLAY.success,
  error: STATUS_DISPLAY.error,
  cancelled: STATUS_DISPLAY.cancelled,
  skipped: STATUS_DISPLAY.skipped,
  notLanded: STATUS_DISPLAY.not_landed,
  running: STATUS_DISPLAY.running,
  pending: STATUS_DISPLAY.pending,
} as const;

/**
 * Labelled at the granularity the bucket actually covers. Keyed off the range
 * name instead, a two-month custom window printed the same day four times over
 * because its buckets were still an hour wide.
 */
export function formatTimestamp(value: string, intervalMs: number): string {
  const date = new Date(value);

  if (intervalMs >= DAY_MS) {
    return date.toLocaleDateString(undefined, {
      month: "short",
      day: "numeric",
    });
  }

  // Buckets this wide only ever cover a window of several days, so the day
  // has to be on the label; an hourly one never does, and the date there is
  // repeated noise.
  if (intervalMs >= 6 * 60 * 60 * 1000) {
    return date.toLocaleString(undefined, {
      month: "short",
      day: "numeric",
      hour: "numeric",
    });
  }

  return date.toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function formatTooltipTimestamp(
  value: string,
  intervalMs: number
): string {
  const date = new Date(value);
  if (intervalMs >= DAY_MS) {
    return date.toLocaleDateString(undefined, {
      weekday: "short",
      month: "short",
      day: "numeric",
    });
  }
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

type TooltipPayloadEntry = {
  name: string;
  value: number;
  color: string;
};

type CustomTooltipProps = {
  active?: boolean;
  payload?: TooltipPayloadEntry[];
  label?: string;
  intervalMs: number;
  formatValue?: (value: number) => string;
};

/** The box a chart shows for the point under the pointer. */
export const CHART_TOOLTIP_CLASS =
  "rounded-lg border bg-background px-3 py-2 shadow-md";

export function ChartTooltip({
  active,
  payload,
  label,
  intervalMs,
  formatValue = String,
}: CustomTooltipProps): ReactNode {
  if (!(active && payload?.length && label)) {
    return null;
  }

  return (
    <div className={CHART_TOOLTIP_CLASS}>
      <p className="mb-1 text-xs text-foreground/70">
        {formatTooltipTimestamp(label, intervalMs)}
      </p>
      {payload
        .filter((entry) => entry.value > 0)
        .map((entry) => (
          <div
            className="flex items-center justify-between gap-4 text-sm"
            key={entry.name}
          >
            <div className="flex items-center gap-1.5">
              <LegendDot color={entry.color} />
              <span>{entry.name}</span>
            </div>
            <span className="font-medium">{formatValue(entry.value)}</span>
          </div>
        ))}
    </div>
  );
}

export function ChartSkeleton(): ReactNode {
  return (
    <div className="flex h-[300px] items-center justify-center">
      <div className="h-full w-full animate-pulse rounded bg-muted" />
    </div>
  );
}

function TimeSeriesContent({
  chartData,
  intervalMs,
  loading,
}: {
  chartData: {
    timestamp: string;
    success: number;
    error: number;
    cancelled: number;
    skipped: number;
    notLanded: number;
    pending: number;
    running: number;
  }[];
  intervalMs: number;
  loading: boolean;
}): ReactNode {
  const isEmpty = chartData.length === 0;

  const activeKeys = useMemo(() => {
    const keys = [
      "success",
      "error",
      "cancelled",
      "skipped",
      "notLanded",
      "running",
      "pending",
    ] as const;
    return keys.filter((key) => chartData.some((d) => d[key] > 0));
  }, [chartData]);

  if (loading && isEmpty) {
    return <ChartSkeleton />;
  }

  if (isEmpty) {
    return (
      <div className="flex h-[300px] items-center justify-center text-sm text-foreground/70">
        No execution data for this period
      </div>
    );
  }

  return (
    <ResponsiveContainer height={300} width="100%">
      <AreaChart data={chartData}>
        <CartesianGrid className="stroke-border" strokeDasharray="3 3" />
        <XAxis
          axisLine={false}
          className="text-xs"
          dataKey="timestamp"
          minTickGap={24}
          tick={{
            fill: "var(--color-foreground)",
            fillOpacity: 0.7,
            fontSize: 12,
          }}
          tickFormatter={(value: string) => formatTimestamp(value, intervalMs)}
          tickLine={false}
        />
        <YAxis
          allowDecimals={false}
          axisLine={false}
          className="text-xs"
          tick={{
            fill: "var(--color-foreground)",
            fillOpacity: 0.7,
            fontSize: 12,
          }}
          tickLine={false}
          width={40}
        />
        <RechartsTooltip
          content={<ChartTooltip intervalMs={intervalMs} />}
          cursor={{ stroke: "hsl(var(--muted-foreground) / 0.3)" }}
        />
        {activeKeys.map((key) => (
          <Area
            dataKey={key}
            fill={CHART_STATUSES[key].chartColor}
            fillOpacity={0.4}
            key={key}
            name={CHART_STATUSES[key].label}
            stroke="none"
            type="monotone"
          />
        ))}
      </AreaChart>
    </ResponsiveContainer>
  );
}

/** Runs per bucket, by status: the analytics chart's executions view. */
export function ExecutionTimeline(): ReactNode {
  const timeSeries = useAtomValue(analyticsTimeSeriesAtom);
  const intervalMs = useAtomValue(analyticsTimeSeriesIntervalAtom);
  const loading = useAtomValue(analyticsLoadingAtom);

  const chartData = useMemo(
    () =>
      timeSeries.map((bucket) => ({
        ...bucket,
        timestamp: bucket.timestamp,
      })),
    [timeSeries]
  );

  const isReady = !(loading && chartData.length === 0);

  return (
    <div data-ready={String(isReady)} data-testid="time-series-chart">
      <TimeSeriesContent
        chartData={chartData}
        intervalMs={intervalMs}
        loading={loading}
      />
    </div>
  );
}
