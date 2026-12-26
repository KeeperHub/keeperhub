import { describe, expect, it } from "vitest";
import { eventSourceAt } from "../../src/listener/source-time";

const NOW = Date.parse("2026-01-10T12:00:00Z");
const hexSeconds = (ms: number): string =>
  `0x${Math.floor(ms / 1000).toString(16)}`;

describe("eventSourceAt", () => {
  it("uses the log's own block time", () => {
    const at = NOW - 12_000;
    expect(eventSourceAt({ blockTimestamp: hexSeconds(at) }, NOW)).toBe(
      new Date(at).toISOString(),
    );
  });

  it.each([
    ["absent", {}],
    ["zero", { blockTimestamp: "0x0" }],
    ["null", { blockTimestamp: null }],
    ["not a number", { blockTimestamp: "soon" }],
    ["8 days old", { blockTimestamp: hexSeconds(NOW - 8 * 86_400_000) }],
    ["2 minutes ahead", { blockTimestamp: hexSeconds(NOW + 120_000) }],
  ])("says nothing when the log's time is %s", (_label, log) => {
    expect(eventSourceAt(log, NOW)).toBeUndefined();
  });
});
