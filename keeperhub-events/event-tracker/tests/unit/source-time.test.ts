import { describe, expect, it } from "vitest";
import { BlockArrivals } from "../../src/chains/block-arrivals";
import { eventSourceAt } from "../../src/listener/source-time";

const NOW = Date.parse("2026-01-10T12:00:00Z");
const ARRIVED = NOW - 1500;
const arrivedIso = new Date(ARRIVED).toISOString();
const hexSeconds = (ms: number): string =>
  `0x${Math.floor(ms / 1000).toString(16)}`;

describe("eventSourceAt", () => {
  it("prefers the log's own block time", () => {
    const at = NOW - 12_000;
    expect(
      eventSourceAt({ blockTimestamp: hexSeconds(at) }, ARRIVED, NOW),
    ).toBe(new Date(at).toISOString());
  });

  it.each([
    ["absent", {}],
    ["zero", { blockTimestamp: "0x0" }],
    ["null", { blockTimestamp: null }],
    ["not a number", { blockTimestamp: "soon" }],
    ["8 days old", { blockTimestamp: hexSeconds(NOW - 8 * 86_400_000) }],
    ["2 minutes ahead", { blockTimestamp: hexSeconds(NOW + 120_000) }],
  ])("falls back to the arrival when the log's time is %s", (_label, log) => {
    expect(eventSourceAt(log, ARRIVED, NOW)).toBe(arrivedIso);
  });

  it("says nothing when neither is known", () => {
    expect(eventSourceAt({}, undefined, NOW)).toBeUndefined();
  });
});

describe("BlockArrivals", () => {
  it("keeps the first arrival of a block still owed", () => {
    const arrivals = new BlockArrivals(10);
    arrivals.record(5, 100, false);
    arrivals.record(5, 200, false);
    expect(arrivals.get(5)).toBe(100);
  });

  it("takes the newer arrival of a served block announced again", () => {
    const arrivals = new BlockArrivals(10);
    arrivals.record(5, 100, false);
    arrivals.record(5, 200, true);
    expect(arrivals.get(5)).toBe(200);
  });

  it("holds no more than its capacity", () => {
    const arrivals = new BlockArrivals(2);
    for (const block of [1, 2, 3]) {
      arrivals.record(block, block * 10, false);
    }
    expect([1, 2, 3].map((block) => arrivals.get(block))).toEqual([
      undefined,
      20,
      30,
    ]);
  });
});
