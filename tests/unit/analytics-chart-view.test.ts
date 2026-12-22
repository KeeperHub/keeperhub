import { describe, expect, it } from "vitest";
import {
  ANALYTICS_CHART_VIEWS,
  AnalyticsChartView,
  parseChartView,
} from "@/lib/analytics/chart-view";

describe("parseChartView", () => {
  it("reads each offered view", () => {
    for (const view of ANALYTICS_CHART_VIEWS) {
      expect(parseChartView(view.value)).toBe(view.value);
    }
  });

  it("shows executions when the parameter is missing or unknown", () => {
    expect(parseChartView(null)).toBe(AnalyticsChartView.EXECUTIONS);
    expect(parseChartView("gas")).toBe(AnalyticsChartView.EXECUTIONS);
  });
});
