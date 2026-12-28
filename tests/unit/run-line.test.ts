import { describe, expect, it } from "vitest";

import {
  exactDuration,
  formatAverageDuration,
  formatDuration,
  measuredDuration,
  parseDurationMs,
  type RunLine,
  runLineSpoken,
  runLineTitle,
  shortDuration,
  shortTimeAgo,
  stepCountLabel,
} from "@/lib/workflow/run-line";

const NOW = new Date("2026-11-27T12:00:00.000Z");
const WHITESPACE = /\s/g;
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

function ago(ms: number): Date {
  return new Date(NOW.getTime() - ms);
}

describe("shortTimeAgo", () => {
  it.each([
    [0, "just now"],
    [999, "just now"],
    [59 * SECOND, "just now"],
    [60 * SECOND, "1m ago"],
    [52 * MINUTE, "52m ago"],
    [59 * MINUTE + 59 * SECOND, "59m ago"],
    [HOUR, "1h ago"],
    [3 * HOUR, "3h ago"],
    [23 * HOUR + 59 * MINUTE, "23h ago"],
    [DAY, "1d ago"],
    [6 * DAY, "6d ago"],
    [7 * DAY, "1w ago"],
    [27 * DAY, "3w ago"],
    [28 * DAY, "1mo ago"],
    [29 * DAY, "1mo ago"],
    [60 * DAY, "2mo ago"],
    [330 * DAY, "11mo ago"],
    [360 * DAY, "1y ago"],
    [364 * DAY, "1y ago"],
    [365 * DAY, "1y ago"],
    [800 * DAY, "2y ago"],
  ])("%i ms ago reads %s", (ms, expected) => {
    expect(shortTimeAgo(ago(ms), NOW).join(" ").trim()).toBe(expected);
  });

  it("reads a start in the future (clock skew) as just now", () => {
    expect(shortTimeAgo(new Date(NOW.getTime() + 5 * MINUTE), NOW)).toEqual([
      "just now",
      "",
    ]);
  });

  it("takes an ISO string as the API sends it", () => {
    expect(shortTimeAgo(ago(2 * DAY).toISOString(), NOW)).toEqual([
      "2d",
      "ago",
    ]);
  });

  it("keeps the unit with the number, apart from the ago the card can drop", () => {
    expect(shortTimeAgo(ago(330 * DAY), NOW)).toEqual(["11mo", "ago"]);
  });
});

describe("shortDuration", () => {
  it.each([
    [0, "0ms"],
    [850, "850ms"],
    [999, "999ms"],
    [SECOND, "1s"],
    [2 * SECOND + 390, "2.3s"],
    [2 * SECOND, "2s"],
    [9 * SECOND + 999, "9.9s"],
    [10 * SECOND + 900, "10s"],
    [40 * SECOND, "40s"],
    [59 * SECOND + 999, "59s"],
    [MINUTE, "1m 00s"],
    [2 * MINUTE + 5 * SECOND, "2m 05s"],
    [59 * MINUTE + 59 * SECOND, "59m 59s"],
    [HOUR, "1h 00m"],
    [HOUR + 5 * MINUTE, "1h 05m"],
    [26 * HOUR, "26h 00m"],
  ])("%i ms reads %s", (ms, expected) => {
    expect(shortDuration(ms)).toBe(expected);
  });

  it("never shows a negative duration", () => {
    expect(shortDuration(-5)).toBe("0ms");
  });
});

describe("measuredDuration", () => {
  it.each([
    [0, "<1ms"],
    [1, "1ms"],
    [40, "40ms"],
    [99, "99ms"],
    [999, "999ms"],
    [2390, "2.3s"],
    [340 * SECOND, "5m 40s"],
  ])("%i ms reads %s, never more than it was and never 0", (ms, expected) => {
    expect(measuredDuration(ms)).toBe(expected);
  });
});

describe("formatDuration", () => {
  it("writes a dash without a length, else the short one", () => {
    expect(formatDuration(null)).toBe("-");
    expect(formatDuration(0)).toBe("0ms");
    expect(formatDuration(2 * MINUTE + 5 * SECOND)).toBe("2m 05s");
  });

  it.each([
    [999.6, "999ms"],
    [59 * SECOND + 960, "59s"],
    [MINUTE + 59_700, "1m 59s"],
  ])("never rounds %d ms up into the next unit", (ms, expected) => {
    expect(formatDuration(ms)).toBe(expected);
  });
});

describe("formatAverageDuration", () => {
  it.each([
    [null, "-"],
    [0, "0ms"],
    [0.0004, "<0.001ms"],
    [0.001, "0.001ms"],
    [0.5, "0.5ms"],
    [0.54, "0.54ms"],
    [0.567, "0.567ms"],
    [0.5674, "0.567ms"],
    [0.9996, "0.999ms"],
    [1, "1ms"],
    [45.67, "45ms"],
    [850.4, "850ms"],
    [SECOND, "1.0s"],
    [12_690, "12.6s"],
    [59_990, "59.9s"],
    [75 * SECOND, "1m 15s"],
  ])("%s ms reads %s", (ms, expected) => {
    expect(formatAverageDuration(ms)).toBe(expected);
  });
});

describe("exactDuration", () => {
  it.each([
    [850, "850ms"],
    [SECOND, "1.00s"],
    [40 * SECOND, "40.00s"],
    [125_430, "125.43s"],
    [59 * MINUTE + 59 * SECOND + 999, "3599.99s"],
    [HOUR, "1h 00m 00s"],
    [HOUR + 5 * MINUTE, "1h 05m 00s"],
    [3 * HOUR + 2 * MINUTE + 7 * SECOND + 500, "3h 02m 07s"],
  ])("%i ms reads %s", (ms, expected) => {
    expect(exactDuration(ms)).toBe(expected);
  });
});

describe("stepCountLabel", () => {
  it.each([
    [1, "1 step"],
    [2, "2 steps"],
    [0, "0 steps"],
  ])("%i reads %s", (count, expected) => {
    expect(stepCountLabel(count)).toBe(expected);
  });
});

describe("parseDurationMs", () => {
  it("reads the duration column's text as milliseconds", () => {
    expect(parseDurationMs("40210")).toBe(40_210);
    expect(parseDurationMs("0")).toBe(0);
  });

  it("is null without a usable duration", () => {
    expect(parseDurationMs(null)).toBeNull();
    expect(parseDurationMs("")).toBeNull();
    expect(parseDurationMs("abc")).toBeNull();
  });
});

const STARTED_AT = "2026-12-22T21:00:02.000Z";

function line(overrides: Partial<RunLine> = {}): RunLine {
  return {
    startedAt: STARTED_AT,
    causedAt: "2026-12-22T21:00:00.000Z",
    state: "started",
    startupMs: 33 * SECOND,
    executionMs: 900,
    stepCount: 3,
    ...overrides,
  };
}

const UNKNOWN: Partial<RunLine> = {
  causedAt: null,
  state: "unknown",
  startupMs: null,
  executionMs: null,
  stepCount: 0,
};

describe("runLineTitle", () => {
  const GB_UTC = { locale: "en-GB", timeZone: "UTC" };

  it("writes the date in the reader's locale and names the time zone", () => {
    const title = runLineTitle(line(UNKNOWN), {
      locale: "en-US",
      timeZone: "America/New_York",
    });
    // ICU may put a narrow no-break space before PM.
    expect(title.replace(WHITESPACE, " ")).toBe(
      "Created Dec 22, 2026, 04:00 PM EST"
    );
  });

  it.each([
    [
      {},
      "Triggered 22 Dec 2026, 21:00 UTC · Startup 33s · Execution 900ms · 3 steps",
    ],
    [
      { state: "waiting", startupMs: null, executionMs: null, stepCount: 0 },
      "Triggered 22 Dec 2026, 21:00 UTC · waiting to start",
    ],
    [
      { state: "never_started", startupMs: 340 * SECOND, stepCount: 0 },
      "Triggered 22 Dec 2026, 21:00 UTC · never started, stopped after 5m 40s",
    ],
    [
      { ...UNKNOWN, executionMs: 900, stepCount: 1 },
      "Created 22 Dec 2026, 21:00 UTC · Execution 900ms · 1 step",
    ],
    [
      { startupMs: 40, executionMs: 0 },
      "Triggered 22 Dec 2026, 21:00 UTC · Startup 40ms · Execution <1ms · 3 steps",
    ],
  ] satisfies [Partial<RunLine>, string][])("%o", (overrides, expected) => {
    expect(runLineTitle(line(overrides), GB_UTC)).toBe(expected);
  });
});

describe("spoken forms", () => {
  it.each([
    [30 * SECOND, "just now"],
    [MINUTE, "1 minute ago"],
    [52 * MINUTE, "52 minutes ago"],
    [HOUR, "1 hour ago"],
    [2 * DAY, "2 days ago"],
    [14 * DAY, "2 weeks ago"],
    [60 * DAY, "2 months ago"],
    [800 * DAY, "2 years ago"],
  ])("%i ms ago is said %s", (ms, expected) => {
    expect(runLineSpoken(line({ ...UNKNOWN, startedAt: ago(ms) }), NOW)).toBe(
      expected
    );
  });

  it.each([
    [0, "less than 1 millisecond"],
    [1, "1 millisecond"],
    [850, "850 milliseconds"],
    [SECOND, "1 second"],
    [9990, "9.9 seconds"],
    [SECOND + 100, "1.1 seconds"],
    [2 * SECOND + 399, "2.3 seconds"],
    [40 * SECOND, "40 seconds"],
    [MINUTE, "1 minute"],
    [2 * MINUTE + 5 * SECOND, "2 minutes 5 seconds"],
    [HOUR, "1 hour"],
    [HOUR + MINUTE, "1 hour 1 minute"],
  ])("%i ms is said %s", (ms, expected) => {
    expect(
      runLineSpoken(line({ ...UNKNOWN, startedAt: NOW, executionMs: ms }), NOW)
    ).toBe(`just now, execution ${expected}`);
  });

  it("says the whole line without abbreviations", () => {
    expect(
      runLineSpoken(line({ startedAt: ago(52 * MINUTE), startupMs: 300 }), NOW)
    ).toBe(
      "52 minutes ago, startup 300 milliseconds, execution 900 milliseconds, 3 steps"
    );
    expect(
      runLineSpoken(line({ startedAt: ago(0), state: "waiting" }), NOW)
    ).toBe("just now, waiting to start");
  });
});
