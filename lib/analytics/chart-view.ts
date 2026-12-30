import type { RunTimesMetric } from "./types";

/** What the analytics page's main chart shows. */
export const AnalyticsChartView = {
  EXECUTIONS: "executions",
  RPC: "rpc",
  STARTUP: "startup-times",
  EXECUTION: "execution-times",
  TOTAL: "total-run-times",
} as const;
export type AnalyticsChartView =
  (typeof AnalyticsChartView)[keyof typeof AnalyticsChartView];

/** The views in the order the switcher offers them, with their labels. */
export const ANALYTICS_CHART_VIEWS: ReadonlyArray<{
  value: AnalyticsChartView;
  label: string;
  /** The label on a phone. */
  shortLabel: string;
  title: string;
}> = [
  {
    value: AnalyticsChartView.EXECUTIONS,
    label: "Runs",
    shortLabel: "Runs",
    title: "Execution Timeline",
  },
  {
    value: AnalyticsChartView.RPC,
    label: "RPC requests",
    shortLabel: "RPC",
    title: "RPC requests by endpoint",
  },
  {
    value: AnalyticsChartView.STARTUP,
    label: "Startup times",
    shortLabel: "Startup",
    title: "Startup times",
  },
  {
    value: AnalyticsChartView.EXECUTION,
    label: "Execution times",
    shortLabel: "Execution",
    title: "Execution times",
  },
  {
    value: AnalyticsChartView.TOTAL,
    label: "Total run times",
    shortLabel: "Total",
    title: "Total run times",
  },
];

/** What the run times graphs measure; the other views have no entry. */
export const RUN_TIMES_METRICS: Partial<
  Record<AnalyticsChartView, RunTimesMetric>
> = {
  [AnalyticsChartView.STARTUP]: "startup",
  [AnalyticsChartView.EXECUTION]: "execution",
  [AnalyticsChartView.TOTAL]: "total",
};

/** The URL parameter the chosen view is kept in. */
export const CHART_VIEW_PARAM = "chart";

/** Reads the view from the URL; anything unknown is the executions view. */
export function parseChartView(value: string | null): AnalyticsChartView {
  return (
    ANALYTICS_CHART_VIEWS.find((view) => view.value === value)?.value ??
    AnalyticsChartView.EXECUTIONS
  );
}
