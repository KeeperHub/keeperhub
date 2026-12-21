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
import { formatDuration } from "./kpi-cards";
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

/** The range's RPC figures on one line, above the chart. */
function summaryParts(summary: RpcUsageSummary): string[] {
  return [
    `${formatCount(summary.requests)} requests`,
    `${formatSharePercent(shareOf(summary.ownRequests, summary.requests))} on your endpoints`,
    `${formatSharePercent(shareOf(summary.errors, summary.requests))} errors (${formatCount(summary.timeouts)} timeouts, ${formatCount(summary.rateLimited)} rate limited)`,
    ...(summary.reverts > 0
      ? [
          `${formatCount(summary.reverts)} reverted ${summary.reverts === 1 ? "call" : "calls"}`,
        ]
      : []),
    `${formatCount(summary.failovers)} ${summary.failovers === 1 ? "failover" : "failovers"}`,
    `avg latency ${formatDuration(summary.avgLatencyMs)}, max ${formatDuration(summary.maxLatencyMs)}`,
  ];
}

function RpcSummaryLine({ summary }: { summary: RpcUsageSummary }): ReactNode {
  return (
    <p
      className="flex flex-wrap gap-x-3 gap-y-1 text-muted-foreground text-xs"
      data-testid="rpc-usage-summary"
    >
      {summaryParts(summary).map((part) => (
        <span key={part}>{part}</span>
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
        count > 0 ? "font-medium text-destructive" : "text-muted-foreground"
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
          tick={{ fill: "var(--color-muted-foreground)", fontSize: 12 }}
          tickFormatter={(value: string) => formatTimestamp(value, intervalMs)}
          tickLine={false}
        />
        <YAxis
          allowDecimals={false}
          axisLine={false}
          tick={{ fill: "var(--color-muted-foreground)", fontSize: 12 }}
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
    <div className="flex items-center gap-4 text-xs text-muted-foreground">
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
        <p className="text-muted-foreground text-xs">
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
      className="flex h-75 items-center justify-center text-muted-foreground text-sm"
      data-testid="rpc-usage-empty"
    >
      No RPC requests in this range
    </div>
  );
}
