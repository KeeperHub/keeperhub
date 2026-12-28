import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const DEVICE = Date.parse("2026-12-22T21:00:00.000Z");

let clock: typeof import("@/lib/server-clock");

/** An answer the server wrote `writtenAfterMs` after the request, on a clock `aheadMs` off the device's. */
function answer({
  aheadMs = 0,
  tookMs = 0,
  writtenAfterMs = 0,
}: {
  aheadMs?: number;
  tookMs?: number;
  writtenAfterMs?: number;
} = {}): void {
  const sentAt = Date.now();
  const header = new Date(sentAt + writtenAfterMs + aheadMs).toUTCString();
  vi.setSystemTime(sentAt + tookMs);
  clock.noteServerDate(header, sentAt);
}

/** How far the clock is from the server's, in ms. */
const errorMs = (aheadMs = 0): number =>
  clock.serverNow() - (Date.now() + aheadMs);

beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(DEVICE);
  vi.resetModules();
  clock = await import("@/lib/server-clock");
});

afterEach(() => {
  vi.useRealTimers();
});

describe("serverNow", () => {
  it("follows the server when the device's clock is wrong", () => {
    answer({ aheadMs: 300_000 });
    expect(Math.abs(errorMs(300_000))).toBeLessThanOrEqual(500);
    answer();
    expect(errorMs()).toBe(0);
  });

  it("is at most half a second off for the part a header cuts", () => {
    vi.setSystemTime(DEVICE + 999);
    answer({ aheadMs: 300_000 });
    expect(Math.abs(errorMs(300_000))).toBeLessThanOrEqual(500);
  });

  it.each([0, 499, 998, 999])(
    "leaves a right clock alone at x.%i, whenever a slow answer was written",
    (fraction) => {
      vi.setSystemTime(DEVICE + fraction);
      answer({ tookMs: 1200 });
      expect(errorMs()).toBe(0);
      answer({ tookMs: 1200, writtenAfterMs: 1200 });
      expect(errorMs()).toBe(0);
      answer({ tookMs: 20_000 });
      expect(errorMs()).toBe(0);
      answer({ tookMs: 50 });
      expect(errorMs()).toBe(0);
    }
  );

  it("corrects what a slow first answer said by the next fast one", () => {
    answer({ aheadMs: 300_000, tookMs: 4000 });
    expect(Math.abs(errorMs(300_000))).toBeLessThanOrEqual(2500);
    answer({ aheadMs: 300_000, tookMs: 50 });
    expect(Math.abs(errorMs(300_000))).toBeLessThanOrEqual(525);
  });

  it("ignores a slow answer after a fast one", () => {
    answer({ aheadMs: 300_000 });
    const before = errorMs(300_000);
    answer({ aheadMs: 300_000, tookMs: 9900 });
    expect(errorMs(300_000)).toBe(before);
    // Nor does the next fast one, 0.9 s into its second, make the time jump.
    answer({ aheadMs: 300_000 });
    expect(errorMs(300_000)).toBe(before);
  });

  it("follows a changed clock when every later answer is slow", () => {
    answer({ aheadMs: 3_600_000 });
    answer({ tookMs: 2500 });
    expect(errorMs()).toBe(0);
  });

  it("does not jump for the second a header is cut by", () => {
    answer({ aheadMs: 300_000 });
    const before = errorMs(300_000);
    for (const fraction of [250, 500, 999]) {
      vi.setSystemTime(DEVICE + 5000 + fraction);
      answer({ aheadMs: 300_000 });
      expect(errorMs(300_000)).toBe(before);
    }
  });

  it("keeps the last time without a usable answer", () => {
    answer({ aheadMs: 300_000 });
    const before = errorMs(300_000);
    clock.noteServerDate(null, Date.now());
    clock.noteServerDate("not a date", Date.now());
    clock.noteServerDate(new Date(DEVICE).toUTCString(), Date.now() + 1);
    expect(errorMs(300_000)).toBe(before);
  });
});
