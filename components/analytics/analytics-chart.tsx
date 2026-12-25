"use client";

import { useRouter, useSearchParams } from "next/navigation";
import type { ReactNode } from "react";
import { useCallback } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  ANALYTICS_CHART_VIEWS,
  AnalyticsChartView,
  CHART_VIEW_PARAM,
  parseChartView,
  RUN_TIMES_METRICS,
} from "@/lib/analytics/chart-view";
import { ChartTabs } from "./chart-tabs";
import { RpcUsageView } from "./rpc-usage-view";
import { RunTimesView } from "./run-times-view";
import { ExecutionTimeline } from "./time-series-chart";

/**
 * The page's one chart, with a switcher for what it plots. The choice lives
 * in the URL, so a reload or a shared link keeps it.
 */
export function AnalyticsChart(): ReactNode {
  const router = useRouter();
  const searchParams = useSearchParams();
  const view = parseChartView(searchParams.get(CHART_VIEW_PARAM));
  const current =
    ANALYTICS_CHART_VIEWS.find((option) => option.value === view) ??
    ANALYTICS_CHART_VIEWS[0];
  const metric = RUN_TIMES_METRICS[view];

  const select = useCallback(
    (next: string): void => {
      const url = new URL(window.location.href);
      if (parseChartView(next) === AnalyticsChartView.EXECUTIONS) {
        url.searchParams.delete(CHART_VIEW_PARAM);
      } else {
        url.searchParams.set(CHART_VIEW_PARAM, next);
      }
      router.replace(url.pathname + url.search, { scroll: false });
    },
    [router]
  );

  return (
    <Card data-chart-view={view} data-testid="analytics-chart">
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3">
        <CardTitle>{current.title}</CardTitle>
        <ChartTabs onSelect={select} view={view} />
      </CardHeader>
      <CardContent>
        {metric ? <RunTimesView metric={metric} /> : null}
        {view === AnalyticsChartView.RPC ? <RpcUsageView /> : null}
        {view === AnalyticsChartView.EXECUTIONS ? <ExecutionTimeline /> : null}
      </CardContent>
    </Card>
  );
}
