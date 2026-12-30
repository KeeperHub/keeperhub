import { describe, expect, it } from "vitest";
import {
  averageHelp,
  averageText,
  axisText,
  axisTicks,
  lowLatencyNote,
  lowLatencyUseText,
  previousAverageText,
  recordedSinceText,
  shownAverages,
  showsLowLatencyUse,
  slowestRunHref,
  workflowAverageText,
} from "@/lib/analytics/run-times-view";
import type {
  RunTimesResponse,
  SlowestRun,
  SlowestWorkflow,
} from "@/lib/analytics/types";

const NOW = Date.parse("2026-12-24T12:00:00.000Z");

function response(extra: Partial<RunTimesResponse> = {}): RunTimesResponse {
  return {
    metric: "startup",
    recordedSince: null,
    runCount: 40,
    averageMs: 12_650,
    averageStartupMs: 12_650,
    averageExecutionMs: 1950,
    previousAverageMs: null,
    previousAverageStartupMs: null,
    previousAverageExecutionMs: null,
    slowestRun: null,
    intervalMs: 86_400_000,
    buckets: [],
    slowestWorkflows: [],
    couldUseLowLatency: { runCount: 20, averageRunnerStartMs: 10_230 },
    neverStartedCount: 0,
    lowLatencyRequestedCount: 0,
    lowLatencyUsedCount: 0,
    ...extra,
  };
}

function slowest(extra: Partial<SlowestRun> = {}): SlowestRun {
  return {
    executionId: "e1",
    workflowId: "wf-1",
    workflowName: "Price check",
    createdAt: "2026-12-21T10:00:00.800Z",
    ms: 33_500,
    ...extra,
  };
}

describe("shown averages", () => {
  it.each([
    [12_650, 1950, "12.6s", "1.9s", "14.5s"],
    [40, 1950, "40ms", "1.9s", "1.9s"],
    [40.7, 40.7, "40ms", "40ms", "80ms"],
    [200, 75_000, "200ms", "1m 15s", "1m 15s"],
    [75_900, 75_900, "1m 15s", "1m 15s", "2m 30s"],
    [0.4, 0.4, "0.4ms", "0.4ms", "0.8ms"],
    [0.54, 0.567, "0.54ms", "0.567ms", "1ms"],
    [0.5674, 0.7, "0.567ms", "0.7ms", "1ms"],
    [0.7, 0.1, "0.7ms", "0.1ms", "0.8ms"],
    [0.0004, 0.0004, "<0.001ms", "<0.001ms", "<0.001ms"],
    [59_645, 707, "59.6s", "707ms", "1m 00s"],
  ])(
    "cuts %d and %d, and adds up what is shown",
    (startup, execution, ...texts) => {
      const shown = shownAverages({
        averageStartupMs: startup,
        averageExecutionMs: execution,
      });
      expect(shown).not.toBeNull();
      expect([
        averageText(shown?.startup ?? 0),
        averageText(shown?.execution ?? 0),
        averageText(shown?.total ?? 0),
      ]).toEqual(texts);
    }
  );

  it("has none without runs", () => {
    expect(
      shownAverages({ averageStartupMs: null, averageExecutionMs: null })
    ).toBeNull();
  });
});

describe("the averages of a slowest workflow", () => {
  const workflow = {
    averageMs: 14_760,
    averageStartupMs: 12_680,
    averageExecutionMs: 2080,
    previousAverageMs: 14_760,
    previousAverageStartupMs: 12_680,
    previousAverageExecutionMs: 2080,
  } as SlowestWorkflow;

  it("adds up the shown parts on Total, also for the period before", () => {
    expect(workflowAverageText(workflow, "startup")).toBe("12.6s");
    expect(workflowAverageText(workflow, "execution")).toBe("2.0s");
    expect(workflowAverageText(workflow, "total")).toBe("14.6s");
    expect(previousAverageText(workflow, "total")).toBe("14.6s");
  });

  it("has an Execution also when no Startup is known", () => {
    const unknown = {
      ...workflow,
      averageStartupMs: null,
      previousAverageStartupMs: null,
    };
    expect(workflowAverageText(unknown, "execution")).toBe("2.0s");
    expect(previousAverageText(unknown, "execution")).toBe("2.0s");
  });

  it("has a dash without a period before", () => {
    const first = {
      ...workflow,
      previousAverageStartupMs: null,
      previousAverageExecutionMs: null,
    };
    expect(previousAverageText(first, "startup")).toBe("-");
  });
});

describe("slowest run", () => {
  it.each([
    [12_900, 0],
    [45_700, 900],
    [59_600, 707],
    [14_980, 990],
    [0, 0],
  ])(
    "is never below the average of a single run of %i + %i ms",
    (startup, execution) => {
      const averages = shownAverages({
        averageStartupMs: startup,
        averageExecutionMs: execution,
      });
      const seconds = (text: string): number => {
        const [, minutes = "0", rest, unit] =
          text.match(/^(?:(\d+)m )?<?([\d.]+)(ms|s)$/) ?? [];
        return Number(minutes) * 60 + Number(rest) / (unit === "ms" ? 1000 : 1);
      };
      expect(seconds(averageText(startup + execution))).toBeGreaterThanOrEqual(
        seconds(averageText(averages?.total ?? 0))
      );
    }
  );

  it("opens that run in its workflow", () => {
    expect(slowestRunHref(slowest())).toBe("/workflows/wf-1?tab=runs&run=e1");
  });
});

describe("Recorded since", () => {
  it("shows only while the range starts before the first recorded run", () => {
    const since = "2026-12-12T12:00:00.000Z";
    expect(recordedSinceText(since, "30d", null, NOW)).toContain("12");
    expect(recordedSinceText(since, "7d", null, NOW)).toBeNull();
    expect(
      recordedSinceText(since, "custom", "2026-12-01T00:00:00.000Z", NOW)
    ).not.toBeNull();
    expect(recordedSinceText(null, "30d", null, NOW)).toBeNull();
  });
});

describe("the Low latency note", () => {
  const free = { canOffer: true, planLacksIt: true, canEdit: true };
  const paid = { canOffer: true, planLacksIt: false, canEdit: true };

  it("gives the number from 20 runs and over 5 seconds", () => {
    expect(lowLatencyNote(response(), free)).toEqual({
      averageRunnerStart: "10.2s",
      action: "get",
    });
    expect(lowLatencyNote(response(), paid)?.action).toBe("turn-on");
  });

  it.each([
    { runCount: 19, averageRunnerStartMs: 10_230 },
    { runCount: 20, averageRunnerStartMs: 5000 },
  ])("leaves the number out for %o", (couldUseLowLatency) => {
    expect(lowLatencyNote(response({ couldUseLowLatency }), free)).toEqual({
      averageRunnerStart: null,
      action: "get",
    });
  });

  it("is not there when no run could have used it, or nothing can be offered", () => {
    const none = { runCount: 0, averageRunnerStartMs: null };
    expect(
      lowLatencyNote(response({ couldUseLowLatency: none }), free)
    ).toBeNull();
    expect(lowLatencyNote(response(), { ...paid, canOffer: false })).toBeNull();
    expect(lowLatencyNote(response({ metric: "total" }), free)).toBeNull();
    expect(lowLatencyNote(response(), { ...paid, canEdit: false })).toBeNull();
    expect(
      lowLatencyNote(response(), { ...free, canEdit: false })
    ).not.toBeNull();
  });

  it("gives way to the column once Low latency was asked for", () => {
    const missed = response({ lowLatencyRequestedCount: 12 });
    expect(lowLatencyNote(missed, paid)).toBeNull();
    expect(showsLowLatencyUse(missed, false)).toBe(true);
    // Without the plan nobody reads "0 of 12".
    expect(lowLatencyNote(missed, free)).not.toBeNull();
    expect(showsLowLatencyUse(missed, true)).toBe(false);
    const used = { ...missed, lowLatencyUsedCount: 1 };
    expect(lowLatencyNote(used, free)).toBeNull();
    expect(showsLowLatencyUse(used, true)).toBe(true);
  });
});

describe("small texts", () => {
  it("counts how often Low latency was used", () => {
    const workflow = {
      lowLatencyRequestedCount: 1249,
      lowLatencyUsedCount: 214,
    } as SlowestWorkflow;
    expect(lowLatencyUseText(workflow)).toBe("214 of 1,249");
    expect(
      lowLatencyUseText({ ...workflow, lowLatencyRequestedCount: 0 })
    ).toBe("-");
  });

  it("says what an unknown trigger time does to an average with Startup", () => {
    expect(averageHelp("startup")).toContain("is not known is left out");
    expect(averageHelp("total")).toContain("is not known is left out");
    expect(averageHelp("execution")).not.toContain("not known");
  });

  it("marks the axis with at most four round steps", () => {
    expect(axisTicks(14_500)).toEqual([0, 5000, 10_000, 15_000]);
    expect(axisTicks(200)).toEqual([0, 100, 200]);
    expect(axisTicks(0)).toEqual([0, 100]);
    expect(axisTicks(10 * 86_400_000).length).toBeLessThanOrEqual(5);
    expect([0, 500, 15_000, 90_000, 120_000, 5_400_000].map(axisText)).toEqual([
      "0s",
      "0.5s",
      "15s",
      "1m 30s",
      "2m",
      "1h 30m",
    ]);
  });
});
