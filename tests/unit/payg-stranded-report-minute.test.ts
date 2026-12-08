import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { isStrandedReportMinute } from "@/lib/billing/payg/refund";

const at = (minute: number, second: number): boolean => {
  const d = new Date("2026-11-29T10:00:00Z");
  d.setUTCMinutes(minute, second, 0);
  return isStrandedReportMinute(d);
};

/** Reporting passes in one hour of a cron that fires on these minutes. */
const reportsPerHour = (minutes: number[]): number =>
  minutes.filter((minute) => at(minute, 0)).length;

describe("isStrandedReportMinute", () => {
  it("opens at UTC minutes 1 to 4, each a whole minute long", () => {
    expect([at(0, 59), at(1, 0), at(1, 59), at(2, 0)]).toEqual([
      false,
      true,
      true,
      true,
    ]);
    expect([at(3, 59), at(4, 0), at(4, 59), at(5, 0), at(59, 59)]).toEqual([
      true,
      true,
      true,
      false,
      false,
    ]);
  });

  it("reports twice an hour on 1-59/2 (late starts too), at most four times on every-minute", () => {
    const odd = Array.from({ length: 30 }, (_, i) => i * 2 + 1);
    const every = Array.from({ length: 60 }, (_, i) => i);
    expect(reportsPerHour(odd)).toBe(2);
    // Each pass a minute late (:02 and :04).
    expect(reportsPerHour(odd.map((minute) => (minute + 1) % 60))).toBe(2);
    // The :01 pass missed and the :03 pass a minute late.
    expect(reportsPerHour([4])).toBe(1);
    expect(reportsPerHour(every)).toBe(4);
  });

  it("follows the UTC minute, not the server's local one", () => {
    const zone = process.env.TZ;
    process.env.TZ = "Asia/Kolkata";
    try {
      // 10:31 in Kolkata (+05:30) is 05:01 UTC.
      expect(
        isStrandedReportMinute(new Date("2026-11-29T10:31:00+05:30"))
      ).toBe(true);
      expect(
        isStrandedReportMinute(new Date("2026-11-29T10:01:00+05:30"))
      ).toBe(false);
    } finally {
      if (zone === undefined) {
        delete process.env.TZ;
      } else {
        process.env.TZ = zone;
      }
    }
  });
});
