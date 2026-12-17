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
import { SCHEDULE_PROGRESS_ANNOTATION } from "../../schedule-dispatcher/schedule-progress.js";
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

// Fires every minute at :10.
const everyMinuteAt10s = {
  ...hourlySchedule,
  intervalSeconds: 60,
  anchorAt: "2024-01-15T08:00:10.000Z",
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

// Schedules fetch that fails every attempt while `down` is set.
function stubFlakySchedules(schedules: unknown[]): { down: boolean } {
  const api = { down: false };
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      if (api.down) {
        throw new Error("connection refused");
      }
      return { ok: true, json: async () => ({ schedules }) };
    }),
  );
  return api;
}

// Schedules fetch scripted by call number: `fail` calls reject, `slow` calls answer after 125 s.
function stubScriptedSchedules(
  schedules: unknown[],
  script: { fail: number[]; slow: number[] },
): void {
  let calls = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      calls += 1;
      if (script.fail.includes(calls)) {
        throw new Error("connection refused");
      }
      if (script.slow.includes(calls)) {
        await new Promise((resolve) => setTimeout(resolve, 125_000));
      }
      return { ok: true, json: async () => ({ schedules }) };
    }),
  );
}

function capWarned(): boolean {
  return warnSpy.mock.calls.some((call) =>
    String(call[0]).includes("Catch-up capped"),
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

  it("clamps handed-off progress older than the catch-up limit", async () => {
    stubSchedules([everyMinuteAt10s]);

    vi.setSystemTime(LAST_PASS);
    await leadOnePass({
      [SCHEDULE_PROGRESS_ANNOTATION]: "2024-01-15T08:57:02.000Z",
    });

    // Unclamped, 08:57:10 would fire too; the limit starts the window at 08:57:17.
    expect(sentTriggerTimes()).toEqual([
      "2024-01-15T08:58:10.000Z",
      "2024-01-15T08:59:10.000Z",
    ]);
    expect(capWarned()).toBe(true);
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

  it("retries one failed pass in full on the next tick", async () => {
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

  it("keeps the full window after a slow pass that succeeded", async () => {
    stubScriptedSchedules([everyMinuteAt10s], { slow: [2], fail: [] });

    vi.setSystemTime(LAST_PASS);
    const ticker = new ScheduleTicker(() => true);
    ticker.start({ [SCHEDULE_PROGRESS_ANNOTATION]: LAST_PASS.toISOString() });
    // Passes at 09:00:02, 09:01:02 (done at 09:03:07) and 09:04:02.
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    ticker.stop();

    expect(sentTriggerTimes()).toEqual([
      "2024-01-15T09:00:10.000Z",
      "2024-01-15T09:01:10.000Z",
      "2024-01-15T09:02:10.000Z",
      "2024-01-15T09:03:10.000Z",
    ]);
    expect(capWarned()).toBe(false);
  });

  it("retries one failed pass in full after a slow pass that succeeded", async () => {
    // The 09:04:02 pass fails all three attempts.
    stubScriptedSchedules([everyMinuteAt10s], { slow: [2], fail: [3, 4, 5] });

    vi.setSystemTime(LAST_PASS);
    const ticker = new ScheduleTicker(() => true);
    ticker.start({ [SCHEDULE_PROGRESS_ANNOTATION]: LAST_PASS.toISOString() });
    // Passes at 09:00:02, 09:01:02 (done at 09:03:07), 09:04:02 and 09:05:02.
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    ticker.stop();

    expect(sentTriggerTimes()).toEqual([
      "2024-01-15T09:00:10.000Z",
      "2024-01-15T09:01:10.000Z",
      "2024-01-15T09:02:10.000Z",
      "2024-01-15T09:03:10.000Z",
      "2024-01-15T09:04:10.000Z",
    ]);
    expect(capWarned()).toBe(false);
  });

  it("clamps after two failed passes in a row following a slow pass that succeeded", async () => {
    // The 09:04:02 and 09:05:02 passes fail all three attempts each.
    stubScriptedSchedules([everyMinuteAt10s], {
      slow: [2],
      fail: [3, 4, 5, 6, 7, 8],
    });

    vi.setSystemTime(LAST_PASS);
    const ticker = new ScheduleTicker(() => true);
    ticker.start({ [SCHEDULE_PROGRESS_ANNOTATION]: LAST_PASS.toISOString() });
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    ticker.stop();

    // The 09:06:02 pass reaches 165 s back from the 09:05:02 attempt, to 09:02:17.
    expect(sentTriggerTimes()).toEqual([
      "2024-01-15T09:00:10.000Z",
      "2024-01-15T09:03:10.000Z",
      "2024-01-15T09:04:10.000Z",
      "2024-01-15T09:05:10.000Z",
    ]);
    expect(capWarned()).toBe(true);
  });

  it("retries the lookback window of a failed first pass when no annotation was handed off", async () => {
    const api = stubFlakySchedules([hourlySchedule]);
    api.down = true;

    // The previous leader finished at 09:00:02 without handing off progress.
    vi.setSystemTime(new Date("2024-01-15T09:01:17.000Z"));
    const ticker = new ScheduleTicker(() => true);
    ticker.start({});
    await vi.advanceTimersByTimeAsync(1_500);
    expect(sentTriggerTimes()).toEqual([]);
    expect(ticker.progressAnnotations()).toEqual({});

    // The 09:02:02 tick still starts at 08:58:32, the takeover lookback.
    api.down = false;
    await vi.advanceTimersByTimeAsync(60_000);
    ticker.stop();

    expect(sentTriggerTimes()).toEqual([GAP_SLOT]);
    expect(ticker.progressAnnotations()).toEqual({
      [SCHEDULE_PROGRESS_ANNOTATION]: "2024-01-15T09:02:02.000Z",
    });
  });

  it("sends at most four runs of a per-minute schedule after a long fetch outage", async () => {
    const api = stubFlakySchedules([
      {
        id: "sched-minute",
        workflowId: "wf-minute",
        cronExpression: "* * * * *",
        timezone: "UTC",
        createdAt: "2024-01-14T00:00:00.000Z",
      },
    ]);

    vi.setSystemTime(LAST_PASS);
    const ticker = new ScheduleTicker(() => true);
    ticker.start({ [SCHEDULE_PROGRESS_ANNOTATION]: LAST_PASS.toISOString() });
    await vi.advanceTimersByTimeAsync(0);
    expect(sentTriggerTimes()).toEqual([]);

    // Ten passes, 09:01:02 through 09:10:02, fail every attempt.
    api.down = true;
    await vi.advanceTimersByTimeAsync(10 * 60_000 + 2_000);
    expect(sentTriggerTimes()).toEqual([]);

    api.down = false;
    await vi.advanceTimersByTimeAsync(60_000);
    ticker.stop();

    // The 09:11:02 pass reaches 165 s back from the 09:10:02 attempt, to 09:07:17.
    expect(sentTriggerTimes()).toEqual([
      "2024-01-15T09:08:00.000Z",
      "2024-01-15T09:09:00.000Z",
      "2024-01-15T09:10:00.000Z",
      "2024-01-15T09:11:00.000Z",
    ]);
    expect(capWarned()).toBe(true);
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
