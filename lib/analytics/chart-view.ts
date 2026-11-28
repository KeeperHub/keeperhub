/** What the analytics page's main chart shows. */
export const AnalyticsChartView = {
  EXECUTIONS: "executions",
  RPC: "rpc",
} as const;
export type AnalyticsChartView =
  (typeof AnalyticsChartView)[keyof typeof AnalyticsChartView];

/** The views in the order the switcher offers them, with their labels. */
export const ANALYTICS_CHART_VIEWS: ReadonlyArray<{
  value: AnalyticsChartView;
  label: string;
  title: string;
}> = [
  {
    value: AnalyticsChartView.EXECUTIONS,
    label: "Executions",
    title: "Execution Timeline",
  },
  {
    value: AnalyticsChartView.RPC,
    label: "RPC requests",
    title: "RPC requests by endpoint",
  },
];

/** The URL parameter the chosen view is kept in. */
export const CHART_VIEW_PARAM = "chart";

/** Reads the view from the URL; anything unknown is the executions view. */
export function parseChartView(value: string | null): AnalyticsChartView {
  return (
    ANALYTICS_CHART_VIEWS.find((view) => view.value === value)?.value ??
    AnalyticsChartView.EXECUTIONS
  );
}
