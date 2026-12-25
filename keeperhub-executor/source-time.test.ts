import { describe, expect, it, vi } from "vitest";

const count = vi.hoisted(() => vi.fn());

vi.mock("server-only", () => ({}));
vi.mock("../lib/metrics", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/metrics")>()),
  getMetricsCollector: () => ({ incrementCounter: count }),
}));

import { messageSourceTime } from "./source-time";
import type { ExecutorMessage } from "./types";

const seconds = Math.floor(Date.now() / 1000) - 30;
const iso = new Date(seconds * 1000).toISOString();

function sourceTime(message: Record<string, unknown>): Date | null {
  return messageSourceTime(message as unknown as ExecutorMessage);
}

describe("messageSourceTime", () => {
  it.each([
    [
      "an EVM block",
      { triggerType: "block", triggerData: { blockTimestamp: seconds } },
    ],
    [
      "a Solana block",
      { triggerType: "block", triggerData: { blockTime: seconds } },
    ],
    [
      "a missed slot, not the block before it",
      {
        triggerType: "block",
        triggerData: {
          missedSlot: true,
          blockTimestamp: seconds - 12,
          slotTimestamp: seconds,
        },
      },
    ],
    ["an event", { triggerType: "event", triggerData: {}, sourceAt: iso }],
    [
      "a price update",
      { triggerType: "upstream", triggerData: { publishTime: seconds } },
    ],
  ])("reads the time of %s", (_label, message) => {
    expect(sourceTime(message)).toEqual(new Date(seconds * 1000));
  });

  it("uses a schedule's next full minute", () => {
    const minute = Math.floor(Date.now() / 60_000) * 60_000;
    expect(
      sourceTime({
        triggerType: "schedule",
        triggerTime: new Date(minute - 100).toISOString(),
      })
    ).toEqual(new Date(minute));
    expect(
      sourceTime({
        triggerType: "schedule",
        triggerTime: new Date(minute).toISOString(),
      })
    ).toEqual(new Date(minute));
  });

  it.each([
    ["a manual run", { triggerType: "manual", triggerData: {} }],
    ["an event without a time", { triggerType: "event", triggerData: {} }],
    ["a zero", { triggerType: "block", triggerData: { blockTimestamp: 0 } }],
    [
      "a time over 7 days old",
      {
        triggerType: "block",
        triggerData: { blockTimestamp: seconds - 7 * 86_400 },
      },
    ],
    [
      "a time over a minute ahead",
      { triggerType: "block", triggerData: { blockTimestamp: seconds + 120 } },
    ],
    ["text", { triggerType: "event", triggerData: {}, sourceAt: "yesterday" }],
    ["a block without data", { triggerType: "block" }],
    ["a price update without data", { triggerType: "upstream" }],
  ])("is null for %s", (_label, message) => {
    expect(sourceTime(message)).toBeNull();
  });

  it.each([
    [
      "block_time",
      "too_old",
      { triggerType: "block", triggerData: { blockTimestamp: 0 } },
    ],
    [
      "publish_time",
      "too_far_ahead",
      { triggerType: "upstream", triggerData: { publishTime: seconds + 120 } },
    ],
    [
      "source_at",
      "not_a_time",
      { triggerType: "event", triggerData: {}, sourceAt: 5 },
    ],
    [
      "trigger_time",
      "not_a_time",
      { triggerType: "schedule", triggerTime: "soon" },
    ],
  ])("counts a dropped %s as %s", (field, reason, message) => {
    count.mockClear();
    sourceTime(message);
    expect(count.mock.calls).toEqual([
      ["workflow.run.source_time.dropped.total", { field, reason }],
    ]);
  });

  it("does not count a missing or a good time", () => {
    count.mockClear();
    sourceTime({ triggerType: "event", triggerData: {} });
    sourceTime({ triggerType: "block", triggerData: { blockTime: null } });
    sourceTime({ triggerType: "event", triggerData: {}, sourceAt: iso });
    expect(count).not.toHaveBeenCalled();
  });
});
