// @vitest-environment jsdom
import { createStore, Provider } from "jotai";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { KpiCards } from "@/components/analytics/kpi-cards";
import {
  computeDelta,
  DeltaDisplay,
} from "@/components/analytics/period-comparison";
import { shownAverage } from "@/lib/analytics/run-times-view";
import type { AnalyticsSummary } from "@/lib/analytics/types";
import { analyticsSummaryAtom } from "@/lib/atoms/analytics";

/** What a reader sees of it. */
function textOf(element: React.ReactElement): string {
  const page = document.createElement("div");
  page.innerHTML = renderToStaticMarkup(element);
  return page.textContent ?? "";
}

function shown(current: number, previous: number): string {
  return textOf(<DeltaDisplay delta={computeDelta(current, previous)} />);
}

describe("the change against the previous period", () => {
  it.each([
    [1000.04, 1000, "<0.01%"],
    [999.96, 1000, "<0.01%"],
    [1000.1, 1000, "0.01%"],
    [1999.99, 1000, "99.99%"],
    [2000, 1000, "100.00%"],
    [10_115, 10_000, "1.15%"],
    [500, 1000, "50.00%"],
    [1000, 1000, "0%"],
    // Nothing to compare with.
    [500, 0, ""],
    [0, 0, ""],
  ])("from %s after %s reads %j", (current, previous, text) => {
    expect(shown(current, previous)).toBe(text);
  });

  it.each([
    [1049, 1000],
    [75_900, 75_100],
    [3_659_000, 3_601_000],
    [540.9, 540.1],
    [0.5409, 0.5401],
  ])("averages of %s and %s are written alike, so they show none", (a, b) => {
    expect(shown(shownAverage(a), shownAverage(b))).toBe("0%");
  });
});

describe("the number cards", () => {
  function cards(now: object, before: object): string {
    const store = createStore();
    const counts = { totalRuns: 100_000, successCount: 1, errorCount: 0 };
    store.set(analyticsSummaryAtom, {
      ...counts,
      totalGasWei: "0",
      sponsoredGasWei: "0",
      successRate: 1,
      avgDurationMs: null,
      ...now,
      previousPeriod: {
        ...counts,
        totalGasWei: "0",
        avgDurationMs: null,
        ...before,
      },
    } as unknown as AnalyticsSummary);
    return textOf(
      <Provider store={store}>
        <KpiCards />
      </Provider>
    );
  }

  it("compare the average Execution as it is written", () => {
    for (const [now, before] of [
      [1049, 1000],
      [1000, 1049],
    ]) {
      const text = cards({ avgDurationMs: now }, { avgDurationMs: before });
      expect(text).toContain("1.0s0%");
    }
  });

  it("never write a Success Rate of 100% after a failed run", () => {
    const text = cards({ successRate: 0.999_96 }, { successCount: 99_994 });
    expect(text).toContain("99.99%0%");
  });

  it("never write a Success Rate of 0% after a successful run", () => {
    const text = cards({ successRate: 0.000_005 }, { successCount: 0 });
    expect(text).toContain("<0.01%");
    expect(text).not.toContain("0.00%");
  });
});
