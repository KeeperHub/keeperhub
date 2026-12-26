import { describe, expect, it } from "vitest";
import {
  directRunTimes,
  type RunTimes,
  type RunTimesRow,
  runTimesOf,
  withRunTimes,
} from "@/lib/workflow/startup-times";

const T0 = Date.parse("2026-01-01T23:00:00.000Z");
const at = (ms: number) => new Date(T0 + ms);

/** The example of the API reference: caused at 0, created at 2 s, picked up at 3 s, started at 33 s. */
const STARTED: RunTimesRow = {
  status: "success",
  startedAt: at(2000),
  completedAt: at(34_000),
  duration: "900",
  currentNodeId: "a",
  completedSteps: "3",
  errorCategory: null,
  errorCode: null,
  billable: true,
  triggerSource: "schedule",
  triggeredByCredentialType: null,
  sourceAt: at(0),
  pickedUpAt: at(3000),
  executionStartedAt: at(33_000),
  startType: "standard",
  startFallbackReason: "none_free",
  lowLatencySetting: true,
  blockRunInput: null,
};

/** Nothing has begun: still in the queue. */
const QUEUED: Partial<RunTimesRow> = {
  status: "phantom",
  completedAt: null,
  duration: null,
  currentNodeId: null,
  completedSteps: "0",
  pickedUpAt: null,
  executionStartedAt: null,
  startType: null,
  startFallbackReason: null,
};

const times = (over: Partial<RunTimesRow> = {}) =>
  runTimesOf({ ...STARTED, ...over }, "run");

/** startupMs, triggerDelayMs, queueMs, runnerStartMs */
const parts = (over: Partial<RunTimesRow> = {}) => {
  const t = times(over);
  return [t.startupMs, t.triggerDelayMs, t.queueMs, t.runnerStartMs];
};

describe("runTimesOf", () => {
  it("gives a started run all its fields", () => {
    expect(times()).toEqual({
      startState: "started",
      trigger: "schedule",
      blockNumber: null,
      sourceAt: "2026-01-01T23:00:00.000Z",
      pickedUpAt: "2026-01-01T23:00:03.000Z",
      executionStartedAt: "2026-01-01T23:00:33.000Z",
      startupMs: 33_000,
      triggerDelayMs: 2000,
      queueMs: 1000,
      runnerStartMs: 30_000,
      executionMs: 900,
      startType: "standard",
      lowLatencyFallbackReason: "none_free",
      lowLatencySetting: true,
    } satisfies RunTimes);
  });

  it.each<[string, Partial<RunTimesRow>, (number | null)[]]>([
    ["no source time", { sourceAt: null }, [null, null, 1000, 30_000]],
    [
      "no source time and no known trigger",
      { sourceAt: null, triggerSource: "internal" },
      [null, null, 1000, 30_000],
    ],
    ...["manual", "webhook", "mcp"].map(
      (triggerSource): [string, Partial<RunTimesRow>, (number | null)[]] => [
        `called, so it never has a source time (${triggerSource})`,
        { sourceAt: null, triggerSource },
        [31_000, null, 1000, 30_000],
      ]
    ),
    [
      "called, yet with a source time",
      { triggerSource: "manual" },
      [33_000, 2000, 1000, 30_000],
    ],
    [
      "called and started in the app within the same millisecond",
      {
        triggerSource: "manual",
        startType: "in-process",
        sourceAt: null,
        pickedUpAt: null,
        executionStartedAt: at(2000),
      },
      [0, null, 0, null],
    ],
    [
      "a source time stored as the run's own",
      { sourceAt: at(2000) },
      [null, null, 1000, 30_000],
    ],
    [
      "a source after the run",
      { sourceAt: at(9000) },
      [null, null, 1000, 30_000],
    ],
    [
      "picked up before it was created",
      { pickedUpAt: at(0) },
      [33_000, 2000, null, 31_000],
    ],
    [
      "created only when it was picked up",
      { pickedUpAt: at(2000) },
      [33_000, 2000, null, 31_000],
    ],
    [
      "picked up after it started",
      { pickedUpAt: at(50_000) },
      [33_000, 2000, 31_000, null],
    ],
    [
      "picked up when it started",
      { pickedUpAt: at(33_000) },
      [33_000, 2000, 31_000, null],
    ],
    [
      "started before it was created",
      { executionStartedAt: at(0) },
      [null, 2000, 1000, null],
    ],
    ["no pickup time", { pickedUpAt: null }, [33_000, 2000, null, null]],
    [
      "no own runner",
      { startType: "in-process" },
      [33_000, 2000, 31_000, null],
    ],
    ["waiting in the queue", QUEUED, [null, 2000, null, null]],
    [
      "waiting for its runner",
      { ...QUEUED, status: "pending", pickedUpAt: at(3000) },
      [null, 2000, 1000, null],
    ],
    [
      "stopped in the queue",
      { ...QUEUED, status: "system_error", completedAt: at(9000) },
      [9000, 2000, 7000, null],
    ],
    [
      "stopped in the queue, started by hand",
      {
        ...QUEUED,
        status: "error",
        sourceAt: null,
        triggeredByCredentialType: "session",
        completedAt: at(9000),
      },
      [7000, null, 7000, null],
    ],
    [
      "cancelled without a recorded pickup",
      {
        ...QUEUED,
        status: "cancelled",
        sourceAt: null,
        triggeredByCredentialType: "session",
        completedAt: at(9000),
      },
      [7000, null, null, null],
    ],
    [
      "never picked up, without a source time (P-0005)",
      {
        ...QUEUED,
        status: "system_error",
        errorCode: "P-0005",
        triggerSource: "event",
        sourceAt: null,
        completedAt: at(9000),
      },
      [null, null, 7000, null],
    ],
    [
      "never started, from before the times were recorded",
      {
        ...QUEUED,
        status: "system_error",
        sourceAt: null,
        completedAt: at(9000),
      },
      [null, null, null, null],
    ],
    ...["P-0001", "P-0002", "P-0003", "P-0004"].map(
      (errorCode): [string, Partial<RunTimesRow>, (number | null)[]] => [
        `picked up without a recorded time (${errorCode})`,
        {
          ...QUEUED,
          status: "system_error",
          errorCode,
          completedAt: at(9000),
        },
        [9000, 2000, null, null],
      ]
    ),
    [
      "stopped while its runner started",
      {
        ...QUEUED,
        status: "cancelled",
        pickedUpAt: at(3000),
        completedAt: at(9000),
      },
      [9000, 2000, 1000, 6000],
    ],
    [
      "never started, without an end time",
      { ...QUEUED, status: "error", pickedUpAt: at(3000) },
      [null, 2000, 1000, null],
    ],
    [
      "an expired price signal, which keeps its source time",
      {
        ...QUEUED,
        status: "skipped",
        triggerSource: "upstream",
        completedAt: at(2000),
      },
      [null, null, null, null],
    ],
    [
      "refused before it started",
      {
        ...QUEUED,
        status: "skipped",
        sourceAt: null,
        lowLatencySetting: null,
        completedAt: at(2000),
      },
      [null, null, null, null],
    ],
    [
      "refused by the plan, an older row",
      {
        ...QUEUED,
        status: "error",
        sourceAt: null,
        lowLatencySetting: null,
        errorCategory: "billing",
        billable: false,
        completedAt: at(2000),
      },
      [null, null, null, null],
    ],
    [
      "from before the times were recorded",
      { executionStartedAt: null },
      [null, null, null, null],
    ],
  ])("splits the startup of a run: %s", (_label, over, expected) => {
    expect(parts(over)).toEqual(expected);
  });

  it.each<[RunTimes["startState"], Partial<RunTimesRow>]>([
    ["started", { status: "running", completedAt: null }],
    // Closed as timed out, then its engine started after all.
    ["started", { status: "system_error" }],
    ["waiting", { ...QUEUED, status: "phantom" }],
    ["waiting", { ...QUEUED, status: "pending" }],
    // A marketplace call is stored as running from the start.
    ["waiting", { ...QUEUED, status: "running", completedSteps: null }],
    ["never_started", { ...QUEUED, status: "error" }],
    ["never_started", { ...QUEUED, status: "system_error" }],
    ["never_started", { ...QUEUED, status: "cancelled" }],
    ["never_started", { ...QUEUED, status: "skipped" }],
    ["not_recorded", { ...QUEUED, status: "success" }],
    ["not_recorded", { ...QUEUED, status: "not_landed" }],
    ["not_recorded", { ...QUEUED, status: "unconfirmed" }],
    ["not_recorded", { ...QUEUED, status: "running", currentNodeId: "a" }],
    ["not_recorded", { ...QUEUED, status: "error", completedSteps: "1" }],
  ])("is %s", (expected, over) => {
    expect(times(over).startState).toBe(expected);
  });

  it.each<[string, Partial<RunTimesRow>, number | null]>([
    ["the stored duration", {}, 900],
    // Cancelled or timed out: the stored duration includes the wait.
    ["no more than its own time", { duration: "32000" }, 1000],
    ["its own time without a stored one", { duration: null }, 1000],
    [
      "null when it was closed before it started",
      { completedAt: at(5000) },
      null,
    ],
    ["null while it runs", { completedAt: null, duration: null }, null],
    ["null while it waits", { ...QUEUED, duration: "5" }, null],
    [
      "null when it never started, though a timeout stored its wait",
      { ...QUEUED, status: "system_error", duration: "7000" },
      null,
    ],
    ["the stored one of an old run", { executionStartedAt: null }, 900],
    ["0 and not null", { duration: "0" }, 0],
  ])("executionMs is %s", (_label, over, expected) => {
    expect(times(over).executionMs).toBe(expected);
  });

  it.each<[RunTimes["trigger"], string | null, string | null]>([
    ["manual", "session", "block"],
    ["api", "org_api_key", "schedule"],
    ["api", "oauth", "manual"],
    ["webhook", "webhook_key", "webhook"],
    ["schedule", "internal", "scheduled"],
    ["schedule", null, "schedule"],
    ["event", null, "event"],
    ["price", null, "upstream"],
    ["api", null, "mcp"],
    ["manual", null, "manual"],
    [null, null, "internal"],
    [null, null, "constructor"],
    [null, null, null],
  ])(
    "trigger is %s for credential %s and source %s",
    (trigger, credential, source) => {
      const input = { blockNumber: 7, missedSlot: true };
      const t = times({
        triggeredByCredentialType: credential,
        triggerSource: source,
        blockRunInput: input,
      });
      expect([t.trigger, t.blockNumber]).toEqual([trigger, null]);
    }
  );

  it.each<[RunTimes["trigger"], number | null, unknown]>([
    ["block", 21, { blockNumber: 21, missedSlot: false }],
    ["block", null, { blockNumber: "21" }],
    ["block", null, { blockNumber: 2.5 }],
    ["block", null, null],
    ["missed-slot", null, { blockNumber: 21, missedSlot: true }],
    ["block", 21, { blockNumber: 21, missedSlot: "true" }],
    ["slot", 99, { chainType: "solana", slot: 99, blockNumber: null }],
  ])("a block run is %s %s", (trigger, blockNumber, blockRunInput) => {
    expect(times({ triggerSource: "block", blockRunInput })).toMatchObject({
      trigger,
      blockNumber,
    });
  });

  it("leaves the setting of a started run out of lists only", () => {
    expect(runTimesOf(STARTED, "list").lowLatencySetting).toBeNull();
    expect(
      runTimesOf({ ...STARTED, ...QUEUED }, "list").lowLatencySetting
    ).toBe(true);
    // It ran, only its start was not recorded.
    expect(
      runTimesOf({ ...STARTED, executionStartedAt: null }, "list")
        .lowLatencySetting
    ).toBeNull();
  });
});

describe("withRunTimes", () => {
  it("replaces the stored columns and keeps the rest of the row", () => {
    const row = withRunTimes({ ...STARTED, id: "run" }, "run");
    expect(row).toMatchObject({
      id: "run",
      duration: "900",
      startupMs: 33_000,
    });
    expect(row).not.toHaveProperty("startFallbackReason");
    expect(row).not.toHaveProperty("blockRunInput");
  });
});

it("gives a direct execution every field, with its duration as its execution", () => {
  const direct = directRunTimes(500);
  expect(Object.keys(direct).sort()).toEqual(Object.keys(times()).sort());
  expect(direct).toMatchObject({
    startState: "not_applicable",
    startupMs: null,
    executionMs: 500,
  });
});
