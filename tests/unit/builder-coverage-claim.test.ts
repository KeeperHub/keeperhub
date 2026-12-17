import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import {
  claimable,
  RUN_STALE_MS,
  STALE_ALERT_GAP_MS,
  STALE_MEASUREMENT_MS,
  staleAlert,
} from "@/lib/web3/bundles/builder-coverage-store";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const NOW = new Date("2026-11-29T12:00:00Z");
const ago = (ms: number) => new Date(NOW.getTime() - ms);

describe("claimable", () => {
  it("treats a run as crashed after RUN_STALE_MS, 30 minutes", () => {
    expect(RUN_STALE_MS).toBe(30 * MINUTE);
  });

  it.each([
    ["running, claimed a minute ago", "running", MINUTE, false],
    ["running, just under 30 min", "running", RUN_STALE_MS - 1, false],
    ["running for 30 min: crashed", "running", RUN_STALE_MS, true],
    ["running for 19 h: crashed", "running", 19 * HOUR, true],
    ["ok, 1 h ago", "ok", HOUR, false],
    ["ok, just under 20 h ago", "ok", 20 * HOUR - 1, false],
    ["ok, 20 h ago", "ok", 20 * HOUR, true],
    ["failed a minute ago: a retry may run", "failed", MINUTE, true],
    ["failed 2 h ago", "failed", 2 * HOUR, true],
  ] as const)("%s -> %s", (_name, lastStatus, age, expected) => {
    expect(claimable({ lastStatus, lastRunAt: ago(age) }, NOW)).toBe(expected);
  });

  it("never lets two runs overlap within 30 minutes of a claim (oracle)", () => {
    for (let age = 0; age < 3 * HOUR; age += 7 * MINUTE) {
      const running = claimable(
        { lastStatus: "running", lastRunAt: ago(age) },
        NOW
      );
      expect(running).toBe(age >= RUN_STALE_MS);
    }
  });
});

describe("staleAlert", () => {
  const DAY = 24 * HOUR;

  it("pins the limits: 2 days stale, one alert per 20 h", () => {
    expect(STALE_MEASUREMENT_MS).toBe(172_800_000);
    expect(STALE_ALERT_GAP_MS).toBe(72_000_000);
  });

  it.each([
    ["measured 1 day ago", DAY, 9 * DAY, null, false],
    ["measured exactly 2 days ago", 2 * DAY, 9 * DAY, null, false],
    ["measured just over 2 days ago", 2 * DAY + 1, 9 * DAY, null, true],
    ["never measured, first run 1 day ago", null, DAY, null, false],
    [
      "never measured, first run exactly 2 days ago",
      null,
      2 * DAY,
      null,
      false,
    ],
    [
      "never measured, first run just over 2 days ago",
      null,
      2 * DAY + 1,
      null,
      true,
    ],
    ["stale, alerted 1 h ago", 3 * DAY, 9 * DAY, HOUR, false],
    [
      "stale, alerted just under 20 h ago",
      3 * DAY,
      9 * DAY,
      20 * HOUR - 1,
      false,
    ],
    ["stale, alerted 20 h ago", 3 * DAY, 9 * DAY, 20 * HOUR, true],
    ["never measured, alerted 2 h ago", null, 5 * DAY, 2 * HOUR, false],
    ["never measured, alerted a day ago", null, 5 * DAY, DAY, true],
  ] as const)("%s -> %s", (_name, measured, first, alerted, expected) => {
    const alert = staleAlert(
      {
        measuredAt: measured === null ? null : ago(measured),
        firstRunAt: ago(first),
        staleAlertedAt: alerted === null ? null : ago(alerted),
      },
      NOW
    );
    expect(alert !== undefined).toBe(expected);
    if (alert) {
      expect(alert).toEqual({
        measuredAt: measured === null ? null : ago(measured),
        firstRunAt: ago(first),
      });
    }
  });

  it("alerts at most once in any 20 h for a chain that stays stale (oracle)", () => {
    let alertedAt: Date | null = null;
    const sent: number[] = [];
    // Runs every 7 minutes for 5 days, the newest measurement 3 days before the first.
    for (let t = 0; t < 5 * DAY; t += 7 * MINUTE) {
      const now = new Date(NOW.getTime() + t);
      const alert = staleAlert(
        {
          measuredAt: ago(3 * DAY),
          firstRunAt: ago(9 * DAY),
          staleAlertedAt: alertedAt,
        },
        now
      );
      if (alert) {
        alertedAt = now;
        sent.push(t);
      }
    }
    expect(sent.length).toBe(6);
    for (let i = 1; i < sent.length; i++) {
      expect(sent[i] - sent[i - 1]).toBeGreaterThanOrEqual(20 * HOUR);
      expect(sent[i] - sent[i - 1]).toBeLessThan(20 * HOUR + 7 * MINUTE);
    }
  });
});
