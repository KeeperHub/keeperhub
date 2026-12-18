"use client";

import { useRouter, useSearchParams } from "next/navigation";
import type { ReactNode } from "react";
import { useCallback } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  ANALYTICS_CHART_VIEWS,
  AnalyticsChartView,
  CHART_VIEW_PARAM,
  parseChartView,
} from "@/lib/analytics/chart-view";
import { RpcUsageView } from "./rpc-usage-view";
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
        <Tabs onValueChange={select} value={view}>
          <TabsList aria-label="Chart">
            {ANALYTICS_CHART_VIEWS.map((option) => (
              <TabsTrigger key={option.value} value={option.value}>
                {option.label}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
      </CardHeader>
      <CardContent>
        {view === AnalyticsChartView.RPC ? (
          <RpcUsageView />
        ) : (
          <ExecutionTimeline />
        )}
      </CardContent>
    </Card>
  );
}
