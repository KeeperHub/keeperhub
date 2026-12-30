/**
 * KEEP-1042: the two ends of an analytics window come off the query string, so
 * both have to survive a caller sending nonsense. `customStart` was fixed when
 * retention gave the range a floor; `customEnd` kept the original bug, and an
 * unparseable value made every downstream comparison answer false and the
 * endpoint return "Invalid time value" instead of a result. The comparison
 * period is built from the same two ends, so it needs the same guards.
 */

import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/retention/config", () => ({
  getRetentionConfig: () => ({ executionRetentionDays: 400 }),
  daysBefore: (now: Date, days: number) =>
    new Date(now.getTime() - days * 24 * 60 * 60 * 1000),
}));

import {
  getPreviousPeriodStart,
  getTimeRangeEnd,
  getTimeRangeStart,
} from "@/lib/analytics/time-range";

describe("getTimeRangeEnd", () => {
  it("returns now when no customEnd is given", () => {
    const before = Date.now();
    const end = getTimeRangeEnd().getTime();
    expect(end).toBeGreaterThanOrEqual(before);
    expect(end).toBeLessThanOrEqual(Date.now());
  });

  it.each(["garbage", "", "2026-13-45", "not-a-date"])(
    "falls back to now rather than an Invalid Date for %o",
    (value) => {
      expect(Number.isNaN(getTimeRangeEnd(value).getTime())).toBe(false);
    }
  );

  it("keeps a parseable customEnd", () => {
    expect(getTimeRangeEnd("2026-08-01T00:00:00.000Z").toISOString()).toBe(
      "2026-08-01T00:00:00.000Z"
    );
  });

  it("clamps a future customEnd to now", () => {
    const end = getTimeRangeEnd("2099-01-01T00:00:00.000Z").getTime();
    expect(end).toBeLessThanOrEqual(Date.now());
  });

  it("never returns an end before the start it is paired with", () => {
    const start = getTimeRangeStart("custom", "2026-08-01T00:00:00.000Z");
    const end = getTimeRangeEnd("garbage");
    expect(end.getTime()).toBeGreaterThan(start.getTime());
  });
});

describe("getPreviousPeriodStart", () => {
  const isValid = (date: Date): boolean => !Number.isNaN(date.getTime());

  it.each([
    ["an unparseable customEnd", "2026-08-01T00:00:00.000Z", "garbage"],
    ["an unparseable customStart", "garbage", "2026-08-10T00:00:00.000Z"],
  ])("returns real dates for %s", (_label, customStart, customEnd) => {
    const { start, end } = getPreviousPeriodStart(
      "custom",
      customStart,
      customEnd
    );
    expect(isValid(start)).toBe(true);
    expect(isValid(end)).toBe(true);
  });

  it("ends where an open-ended window starts, and is as long", () => {
    const customStart = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    const { start, end } = getPreviousPeriodStart(
      "custom",
      customStart.toISOString()
    );
    expect(end).toEqual(customStart);
    const length = Date.now() - customStart.getTime();
    expect(Math.abs(end.getTime() - start.getTime() - length)).toBeLessThan(
      1000
    );
  });

  it("sits one window width before the window it is compared with", () => {
    const customStart = "2026-08-01T00:00:00.000Z";
    const customEnd = "2026-08-10T00:00:00.000Z";
    const windowStart = getTimeRangeStart("custom", customStart).getTime();
    const windowEnd = getTimeRangeEnd(customEnd).getTime();

    const { start, end } = getPreviousPeriodStart(
      "custom",
      customStart,
      customEnd
    );

    expect(end.getTime()).toBe(windowStart);
    expect(start.getTime()).toBe(windowStart - (windowEnd - windowStart));
  });
});
