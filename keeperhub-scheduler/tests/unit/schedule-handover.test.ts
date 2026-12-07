import type {
  SendMessageCommand,
  SendMessageCommandOutput,
} from "@aws-sdk/client-sqs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../lib/sqs-client.js", () => ({
  sqs: {
    send: vi.fn(),
  },
}));

const { createPhantomExecution, failPhantomExecution } = vi.hoisted(() => ({
  createPhantomExecution: vi.fn(),
  failPhantomExecution: vi.fn(),
}));
vi.mock("../../lib/phantom.js", () => ({
  createPhantomExecution,
  failPhantomExecution,
}));

import { sqs } from "../../lib/sqs-client.js";
import {
  FALLBACK_LOOKBACK_MS,
  MAX_CATCH_UP_MS,
  SCHEDULE_PROGRESS_ANNOTATION,
} from "../../schedule-dispatcher/schedule-progress.js";
import { ScheduleTicker } from "../../schedule-dispatcher/ticker.js";

const mockedSqsSend = vi.mocked(sqs.send);

// The previous leader's last pass, on a :02 tick.
const LAST_PASS = new Date("2024-01-15T09:00:02.000Z");
// The next leader's first pass, 73 s later.
const TAKEOVER = new Date(LAST_PASS.getTime() + 73_000);
// Due one second after the previous leader's last pass.
const GAP_SLOT = "2024-01-15T09:00:03.000Z";

const hourlySchedule = {
  id: "sched-gap",
  workflowId: "wf-gap",
  cronExpression: "0 0 1 1 *",
  timezone: "UTC",
  intervalSeconds: 3600,
  anchorAt: "2024-01-15T08:00:03.000Z",
  createdAt: "2024-01-14T00:00:00.000Z",
};

let warnSpy: ReturnType<typeof vi.spyOn>;

function stubSchedules(schedules: unknown[]): void {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ schedules }),
    }),
  );
}

function sentTriggerTimes(): string[] {
  return mockedSqsSend.mock.calls.map(
    (call) =>
      JSON.parse((call[0] as SendMessageCommand).input.MessageBody ?? "")
        .triggerTime,
  );
}

function phantomKeys(): string[] {
  return createPhantomExecution.mock.calls.map((call) => String(call[3]));
}

// One leadership term covering a single pass at the current fake time.
async function leadOnePass(
  annotations: Record<string, string>,
): Promise<Record<string, string>> {
  const ticker = new ScheduleTicker(() => true);
  ticker.start(annotations);
  await vi.advanceTimersByTimeAsync(0);
  ticker.stop();
  return ticker.progressAnnotations();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "log").mockImplementation((): void => {
    // suppress dispatch output
  });
  vi.spyOn(console, "error").mockImplementation((): void => {
    // suppress dispatch output
  });
  warnSpy = vi.spyOn(console, "warn").mockImplementation((): void => {
    // asserted per test
  });
  mockedSqsSend.mockReset();
  mockedSqsSend.mockResolvedValue({} as SendMessageCommandOutput);
  // Mirrors the unique index on the dispatch key: a second create is a no-op.
  const created = new Set<string>();
  createPhantomExecution.mockReset();
  createPhantomExecution.mockImplementation(
    async (
      _workflowId: string,
      _source: string,
      _userId: string | undefined,
      dispatchKey: string,
    ) => {
      const alreadyExisted = created.has(dispatchKey);
      created.add(dispatchKey);
      return { executionId: `exec:${dispatchKey}`, alreadyExisted };
    },
  );
  failPhantomExecution.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("schedule dispatcher leader handover", () => {
  it("dispatches a slot due in the handover gap exactly once when the next leader resumes from the annotation", async () => {
    stubSchedules([hourlySchedule]);

    vi.setSystemTime(LAST_PASS);
    const handoff = await leadOnePass({});
    expect(handoff).toEqual({
      [SCHEDULE_PROGRESS_ANNOTATION]: LAST_PASS.toISOString(),
    });

    vi.setSystemTime(TAKEOVER);
    await leadOnePass(handoff);

    expect(sentTriggerTimes()).toEqual([GAP_SLOT]);
    expect(phantomKeys()).toEqual([`schedule:sched-gap:${GAP_SLOT}`]);
  });

  it("covers the handover gap with the fallback lookback when no annotation was handed off", async () => {
    expect(FALLBACK_LOOKBACK_MS).toBeGreaterThan(
      TAKEOVER.getTime() - LAST_PASS.getTime(),
    );
    stubSchedules([hourlySchedule]);

    vi.setSystemTime(TAKEOVER);
    await leadOnePass({});

    expect(sentTriggerTimes()).toEqual([GAP_SLOT]);
  });

  it("does not enqueue again a slot the previous leader already sent", async () => {
    stubSchedules([hourlySchedule]);

    // The previous leader's pass lands just after the slot and sends it.
    vi.setSystemTime(new Date("2024-01-15T09:00:04.000Z"));
    await leadOnePass({});
    expect(sentTriggerTimes()).toEqual([GAP_SLOT]);

    // Without a handoff the fallback window sees the same slot again.
    vi.setSystemTime(TAKEOVER);
    await leadOnePass({});

    expect(phantomKeys()).toEqual([
      `schedule:sched-gap:${GAP_SLOT}`,
      `schedule:sched-gap:${GAP_SLOT}`,
    ]);
    await expect(
      createPhantomExecution.mock.results[1].value,
    ).resolves.toMatchObject({ alreadyExisted: true });
    expect(sentTriggerTimes()).toEqual([GAP_SLOT]);
  });

  it("caps the catch-up when the handed-off progress is older than the cap", async () => {
    stubSchedules([
      {
        ...hourlySchedule,
        intervalSeconds: 300,
        anchorAt: "2024-01-15T08:00:30.000Z",
      },
    ]);
    const stale = new Date(LAST_PASS.getTime() - 20 * 60_000);

    vi.setSystemTime(LAST_PASS);
    await leadOnePass({
      [SCHEDULE_PROGRESS_ANNOTATION]: stale.toISOString(),
    });

    // Uncapped, 08:40:30 would fire too; the cap starts the window at 08:45:02.
    expect(MAX_CATCH_UP_MS).toBe(15 * 60_000);
    expect(sentTriggerTimes()).toEqual([
      "2024-01-15T08:45:30.000Z",
      "2024-01-15T08:50:30.000Z",
      "2024-01-15T08:55:30.000Z",
    ]);
    expect(
      warnSpy.mock.calls.some((call) =>
        String(call[0]).includes("Catch-up capped"),
      ),
    ).toBe(true);
  });

  it.each([
    ["malformed", "not-a-date"],
    ["future", "2024-01-15T09:05:00.000Z"],
  ])(
    "ignores a %s annotation and falls back to the lookback",
    async (_label, raw) => {
      stubSchedules([hourlySchedule]);

      vi.setSystemTime(TAKEOVER);
      await leadOnePass({ [SCHEDULE_PROGRESS_ANNOTATION]: raw });

      expect(sentTriggerTimes()).toEqual([GAP_SLOT]);
      expect(
        warnSpy.mock.calls.some((call) => String(call[0]).includes("Ignoring")),
      ).toBe(true);
    },
  );

  it("hands off progress only after the pass finishes", async () => {
    let answer: (value: unknown) => void = (): void => {
      // replaced below
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () =>
          new Promise((resolve) => {
            answer = resolve;
          }),
      ),
    );
    const handoff = {
      [SCHEDULE_PROGRESS_ANNOTATION]: LAST_PASS.toISOString(),
    };

    vi.setSystemTime(TAKEOVER);
    const ticker = new ScheduleTicker(() => true);
    ticker.start(handoff);
    await vi.advanceTimersByTimeAsync(0);

    // Mid-pass, the previous leader's progress is still the one handed on.
    expect(ticker.progressAnnotations()).toEqual(handoff);

    answer({ ok: true, json: async () => ({ schedules: [hourlySchedule] }) });
    await vi.advanceTimersByTimeAsync(0);
    ticker.stop();

    expect(ticker.progressAnnotations()).toEqual({
      [SCHEDULE_PROGRESS_ANNOTATION]: TAKEOVER.toISOString(),
    });
    expect(sentTriggerTimes()).toEqual([GAP_SLOT]);
  });

  it("keeps the window of a failed pass for the next tick", async () => {
    const handoff = {
      [SCHEDULE_PROGRESS_ANNOTATION]: LAST_PASS.toISOString(),
    };
    // Every attempt of the first pass's schedules fetch fails.
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockRejectedValueOnce(new Error("connection refused"))
        .mockRejectedValueOnce(new Error("connection refused"))
        .mockRejectedValueOnce(new Error("connection refused"))
        .mockResolvedValue({
          ok: true,
          json: async () => ({ schedules: [hourlySchedule] }),
        }),
    );

    vi.setSystemTime(TAKEOVER);
    const ticker = new ScheduleTicker(() => true);
    ticker.start(handoff);
    await vi.advanceTimersByTimeAsync(1_500);

    expect(sentTriggerTimes()).toEqual([]);
    expect(ticker.progressAnnotations()).toEqual(handoff);

    // The next tick at 09:02:02 still starts from the handed-off progress.
    await vi.advanceTimersByTimeAsync(60_000);
    ticker.stop();

    expect(sentTriggerTimes()).toEqual([GAP_SLOT]);
    expect(ticker.progressAnnotations()).toEqual({
      [SCHEDULE_PROGRESS_ANNOTATION]: "2024-01-15T09:02:02.000Z",
    });
  });

  it("caps the retried window of a failed pass at the catch-up limit", async () => {
    // 14.5 min before the first pass, 15.5 min before the retry at 09:01:02.
    const handoff = {
      [SCHEDULE_PROGRESS_ANNOTATION]: "2024-01-15T08:45:32.000Z",
    };
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockRejectedValueOnce(new Error("connection refused"))
        .mockRejectedValueOnce(new Error("connection refused"))
        .mockRejectedValueOnce(new Error("connection refused"))
        .mockResolvedValue({
          ok: true,
          json: async () => ({
            schedules: [
              {
                ...hourlySchedule,
                intervalSeconds: 300,
                anchorAt: "2024-01-15T08:00:45.000Z",
              },
            ],
          }),
        }),
    );

    vi.setSystemTime(LAST_PASS);
    const ticker = new ScheduleTicker(() => true);
    ticker.start(handoff);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(ticker.progressAnnotations()).toEqual(handoff);

    await vi.advanceTimersByTimeAsync(60_000);
    ticker.stop();

    // 08:45:45 is inside the handed-off window but before the cap at 08:46:02.
    expect(sentTriggerTimes()).toEqual([
      "2024-01-15T08:50:45.000Z",
      "2024-01-15T08:55:45.000Z",
      "2024-01-15T09:00:45.000Z",
    ]);
    expect(
      warnSpy.mock.calls.some((call) =>
        String(call[0]).includes("Catch-up capped"),
      ),
    ).toBe(true);
  });

  it("ignores a pass from an earlier leadership term that finishes after a restart", async () => {
    let releaseStalePass: (value: unknown) => void = (): void => {
      // replaced below
    };
    const answer = {
      ok: true,
      json: async () => ({ schedules: [hourlySchedule] }),
    };
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              releaseStalePass = resolve;
            }),
        )
        .mockResolvedValue(answer),
    );
    const handoff = {
      [SCHEDULE_PROGRESS_ANNOTATION]: LAST_PASS.toISOString(),
    };
    const restartedAt = new Date(TAKEOVER.getTime() + 10_000);

    vi.setSystemTime(TAKEOVER);
    const ticker = new ScheduleTicker(() => true);
    ticker.start(handoff);
    await vi.advanceTimersByTimeAsync(0);
    ticker.stop();

    vi.setSystemTime(restartedAt);
    ticker.start(handoff);
    await vi.advanceTimersByTimeAsync(0);

    releaseStalePass(answer);
    await vi.advanceTimersByTimeAsync(0);

    expect(vi.getTimerCount()).toBe(1);
    expect(ticker.progressAnnotations()).toEqual({
      [SCHEDULE_PROGRESS_ANNOTATION]: restartedAt.toISOString(),
    });
    expect(sentTriggerTimes()).toEqual([GAP_SLOT]);
    ticker.stop();
  });
});
