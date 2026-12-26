"use client";

import { useAtomValue } from "jotai";
import type { ReactNode } from "react";
import {
  Area,
  AreaChart,
  CartesianGrid,
  Tooltip as RechartsTooltip,
  ResponsiveContainer,
  XAxis,
  YAxis,
} from "recharts";
import {
  formatSharePercent,
  formatSharePercentExact,
  KEEPERHUB_ENDPOINT_LABEL,
  shareOf,
} from "@/lib/analytics/rpc-usage-shape";
import type {
  RpcOwnOnlyChainUsage,
  RpcUsageBucket,
  RpcUsageResponse,
  RpcUsageSummary,
} from "@/lib/analytics/types";
import {
  analyticsLoadingAtom,
  analyticsProjectIdAtom,
  analyticsRpcUsageAtom,
} from "@/lib/atoms/analytics";
import { cn } from "@/lib/utils";
import { formatAverageDuration, formatDuration } from "@/lib/workflow/run-line";
import { ExactFigure } from "./exact-figure";
import {
  ChartSkeleton,
  ChartTooltip,
  formatTimestamp,
} from "./time-series-chart";

const OWN_SERIES_LABEL = "Your endpoints";

const SERIES = [
  { key: "ownRequests", name: OWN_SERIES_LABEL, color: "var(--chart-2)" },
  {
    key: "platformRequests",
    name: KEEPERHUB_ENDPOINT_LABEL,
    color: "var(--chart-1)",
  },
] as const;

function formatCount(value: number): string {
  return value.toLocaleString();
}

type SummaryPart = { key: string; text: string; exact?: string };

/** "12 of 345 requests (3.48%)": the count behind a rounded share. */
function shareExact(part: number, total: number): string | undefined {
  const share = shareOf(part, total);
  return share === null
    ? undefined
    : `${formatCount(part)} of ${formatCount(total)} requests (${formatSharePercentExact(share)})`;
}

function sharePart(
  key: string,
  part: number,
  total: number,
  label: string
): SummaryPart {
  return {
    key,
    text: `${formatSharePercent(shareOf(part, total))} ${label}`,
    exact: shareExact(part, total),
  };
}

/** The range's RPC figures on one line, above the chart. */
function summaryParts(summary: RpcUsageSummary): SummaryPart[] {
  const errors = sharePart(
    "errors",
    summary.errors,
    summary.requests,
    "errors"
  );
  return [
    { key: "requests", text: `${formatCount(summary.requests)} requests` },
    sharePart(
      "own",
      summary.ownRequests,
      summary.requests,
      "on your endpoints"
    ),
    {
      ...errors,
      text: `${errors.text} (${formatCount(summary.timeouts)} timeouts, ${formatCount(summary.rateLimited)} rate limited)`,
    },
    ...(summary.reverts > 0
      ? [
          {
            key: "reverts",
            text: `${formatCount(summary.reverts)} reverted ${summary.reverts === 1 ? "call" : "calls"}`,
          },
        ]
      : []),
    {
      key: "failovers",
      text: `${formatCount(summary.failovers)} ${summary.failovers === 1 ? "failover" : "failovers"}`,
    },
    {
      key: "latency",
      text: `avg latency ${formatAverageDuration(summary.avgLatencyMs)}, max ${formatDuration(summary.maxLatencyMs)}`,
    },
  ];
}

function RpcSummaryLine({ summary }: { summary: RpcUsageSummary }): ReactNode {
  return (
    <p
      className="flex flex-wrap gap-x-3 gap-y-1 text-foreground/70 text-xs"
      data-testid="rpc-usage-summary"
    >
      {summaryParts(summary).map((part) => (
        <ExactFigure
          data={{ "data-rpc-summary": part.key }}
          exact={part.exact}
          key={part.key}
          text={part.text}
        />
      ))}
    </p>
  );
}

function OwnRpcOnlyLine({ chain }: { chain: RpcOwnOnlyChainUsage }): ReactNode {
  const count = chain.platformRequests;
  return (
    <li
      className={cn(
        "text-sm",
        count > 0 ? "font-medium text-destructive" : "text-foreground/70"
      )}
      data-chain-id={chain.chainId}
      data-platform-requests={count}
      data-testid="rpc-own-only-line"
    >
      {chain.chainName ?? `Chain ${chain.chainId}`} uses your endpoints only.
      KeeperHub RPC requests on it in this range: {formatCount(count)}
    </li>
  );
}

function RequestsChart({
  buckets,
  intervalMs,
}: {
  buckets: RpcUsageBucket[];
  intervalMs: number;
}): ReactNode {
  return (
    <ResponsiveContainer height={300} width="100%">
      <AreaChart data={buckets}>
        <CartesianGrid className="stroke-border" strokeDasharray="3 3" />
        <XAxis
          axisLine={false}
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
          tick={{
            fill: "var(--color-foreground)",
            fillOpacity: 0.7,
            fontSize: 12,
          }}
          tickLine={false}
          width={48}
        />
        <RechartsTooltip
          content={<ChartTooltip intervalMs={intervalMs} />}
          cursor={{ stroke: "var(--color-border)" }}
        />
        {SERIES.map((series) => (
          <Area
            dataKey={series.key}
            fill={series.color}
            fillOpacity={0.4}
            key={series.key}
            name={series.name}
            stackId="requests"
            stroke={series.color}
            type="monotone"
          />
        ))}
      </AreaChart>
    </ResponsiveContainer>
  );
}

function ChartLegend(): ReactNode {
  return (
    <div className="flex items-center gap-4 text-xs text-foreground/70">
      {SERIES.map((series) => (
        <span className="flex items-center gap-1.5" key={series.key}>
          <span
            className="inline-block size-2 rounded-full"
            style={{ backgroundColor: series.color }}
          />
          {series.name}
        </span>
      ))}
    </div>
  );
}

function hasAnyUsage(usage: RpcUsageResponse): boolean {
  const { summary } = usage;
  return (
    summary.requests > 0 || summary.wsConnects > 0 || summary.eventsReceived > 0
  );
}

/** RPC requests by endpoint: the analytics chart's RPC view. */
export function RpcUsageView(): ReactNode {
  const usage = useAtomValue(analyticsRpcUsageAtom);
  const loading = useAtomValue(analyticsLoadingAtom);
  const projectId = useAtomValue(analyticsProjectIdAtom);

  if (!usage) {
    return loading ? <ChartSkeleton /> : <RpcUsageEmpty />;
  }

  return (
    <div className="flex flex-col gap-3" data-testid="rpc-usage">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <RpcSummaryLine summary={usage.summary} />
        <ChartLegend />
      </div>
      {projectId ? (
        <p className="text-foreground/70 text-xs">
          These figures cover the whole organization: RPC usage is not split by
          project.
        </p>
      ) : null}
      {usage.ownRpcOnlyChains.length > 0 ? (
        <ul className="space-y-1">
          {usage.ownRpcOnlyChains.map((chain) => (
            <OwnRpcOnlyLine chain={chain} key={chain.chainId} />
          ))}
        </ul>
      ) : null}
      {hasAnyUsage(usage) ? (
        <RequestsChart buckets={usage.buckets} intervalMs={usage.intervalMs} />
      ) : (
        <RpcUsageEmpty />
      )}
    </div>
  );
}

function RpcUsageEmpty(): ReactNode {
  return (
    <div
      className="flex h-75 items-center justify-center text-foreground/70 text-sm"
      data-testid="rpc-usage-empty"
    >
      No RPC requests in this range
    </div>
  );
}
