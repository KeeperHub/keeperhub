import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// `text-muted-foreground` has about 3:1 contrast on a card and 2:1 on a muted
// badge; small text needs 4.5:1. `text-foreground/70` has over 5:1 on both.
const FILES = [
  "components/workflow/workflow-runs.tsx",
  "components/workflow/run-card-header.tsx",
  "components/analytics/runs-table.tsx",
  "components/analytics/filter-popover.tsx",
  "components/analytics/runs-filters.tsx",
  "components/analytics/time-series-chart.tsx",
  "components/analytics/gas-breakdown-chart.tsx",
  "components/analytics/rpc-usage-view.tsx",
  "components/rpc/step-rpc-endpoint.tsx",
  "lib/analytics/status-display.ts",
];
const FAINT_TEXT = /text-muted-foreground|fill: "var\(--color-muted-foreground/;

describe("text of the run screens", () => {
  it.each(FILES)("%s has no grey that is too faint to read", (file) => {
    const faint = readFileSync(file, "utf8")
      .split("\n")
      .filter((line) => FAINT_TEXT.test(line));
    expect(faint).toEqual([]);
  });

  // The input has the faint grey of its own too.
  it("overrides the grey of the search box's placeholder", () => {
    expect(
      readFileSync("components/analytics/runs-filters.tsx", "utf8")
    ).toMatch(/<Input\n\s+className="[^"]*placeholder:text-foreground\/70/);
  });

  // The alert has the faint grey of its own; only the red error box does not use it.
  it("overrides the grey of every neutral alert in the Runs panel", () => {
    const alerts = readFileSync("components/workflow/workflow-runs.tsx", "utf8")
      .split("<Alert\n")
      .flatMap((part) => part.split("<Alert>"))
      .slice(1)
      .filter((alert) => !alert.includes('variant="destructive"'));
    expect(alerts.length).toBeGreaterThan(1);
    for (const alert of alerts) {
      expect(alert).toMatch(/<AlertDescription[^>]*text-foreground\/70/);
    }
  });
});
