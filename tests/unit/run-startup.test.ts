import { describe, expect, it } from "vitest";
import { measuredDuration } from "@/lib/workflow/run-line";
import {
  causedAtText,
  executionValue,
  hasStartup,
  latencyOf,
  type RunWithTimes,
  runCause,
  runLineOf,
  scheduleTimeNote,
  shownRunStatus,
  shownStartupMs,
  showsOfferClosed,
  startupOffer,
  startupPartHelp,
  startupParts,
  startupSentence,
} from "@/lib/workflow/run-startup";

const SOURCE = Date.parse("2026-12-22T21:00:00.000Z");
const at = (ms: number): string => new Date(SOURCE + ms).toISOString();

// Due at 21:00:00, created +2s, picked up +3s, started +33s, ran 900ms.
function run(overrides: Partial<RunWithTimes> = {}): RunWithTimes {
  return {
    status: "success",
    startState: "started",
    trigger: "schedule",
    blockNumber: null,
    sourceAt: at(0),
    startedAt: at(2000),
    pickedUpAt: at(3000),
    executionStartedAt: at(33_000),
    completedAt: at(33_900),
    startupMs: 33_000,
    triggerDelayMs: 2000,
    queueMs: 1000,
    runnerStartMs: 30_000,
    executionMs: 900,
    startType: "standard",
    lowLatencyFallbackReason: "not_requested",
    lowLatencySetting: false,
    ...overrides,
  };
}

const WAITING: Partial<RunWithTimes> = {
  status: "running",
  startState: "waiting",
  completedAt: null,
  executionStartedAt: null,
  startupMs: null,
  runnerStartMs: null,
  executionMs: null,
  startType: null,
  lowLatencyFallbackReason: null,
};
const QUEUED: Partial<RunWithTimes> = {
  ...WAITING,
  pickedUpAt: null,
  queueMs: null,
};
const NEVER: Partial<RunWithTimes> = {
  ...WAITING,
  status: "system_error",
  startState: "never_started",
  completedAt: at(340_000),
  startupMs: 340_000,
  runnerStartMs: 337_000,
};
const REFUSED: Partial<RunWithTimes> = {
  ...NEVER,
  status: "skipped",
  startupMs: null,
  triggerDelayMs: null,
  queueMs: null,
  runnerStartMs: null,
  pickedUpAt: null,
  lowLatencySetting: null,
};
/** An event whose block has no usable time. */
const NO_SOURCE: Partial<RunWithTimes> = {
  trigger: "event",
  sourceAt: null,
  triggerDelayMs: null,
  startupMs: null,
};
const OLD: Partial<RunWithTimes> = {
  ...WAITING,
  status: "success",
  startState: "not_recorded",
  completedAt: at(3000),
  executionMs: 900,
};

/** "Queue 1s" or "Queue Not yet", with the state when it is not done. */
function partTexts(r: RunWithTimes, now = SOURCE): string[] {
  return startupParts(r, now).map((part) =>
    "word" in part
      ? `${part.name}: ${part.word}`
      : `${part.name}: ${part.lengthMs}${part.state === "done" ? "" : ` ${part.state}`}`
  );
}

describe("what a run used", () => {
  it("shows what it really used once it has started", () => {
    expect(latencyOf(run({ lowLatencySetting: true }), false)).toBe("standard");
    expect(latencyOf(run({ startType: "low-latency" }), false)).toBe("low");
    expect(latencyOf(run({ startType: "in-process" }), false)).toBeNull();
    expect(latencyOf(run({ startType: null }), false)).toBeNull();
  });

  it("shows the setting until then, and when it never started", () => {
    expect(latencyOf(run({ ...WAITING, lowLatencySetting: true }), false)).toBe(
      "low"
    );
    expect(latencyOf(run(NEVER), false)).toBe("standard");
    expect(
      latencyOf(run({ ...WAITING, lowLatencySetting: null }), false)
    ).toBeNull();
  });

  it("shows Standard for a waiting run whose plan lacks Low latency", () => {
    const on = { lowLatencySetting: true };
    expect(latencyOf(run({ ...WAITING, ...on }), true)).toBe("standard");
    expect(latencyOf(run({ ...NEVER, ...on }), true)).toBe("low");
  });

  it("shows nothing for a refused run or one from before", () => {
    expect(latencyOf(run(REFUSED), false)).toBeNull();
    expect(latencyOf(run(OLD), false)).toBeNull();
    expect(hasStartup(run(REFUSED))).toBe(false);
    // An expired price signal keeps its times.
    const expired = {
      ...REFUSED,
      trigger: "price",
      pickedUpAt: at(3000),
      lowLatencySetting: true,
    } satisfies Partial<RunWithTimes>;
    expect(hasStartup(run(expired))).toBe(false);
    // Refused by the plan before such runs were stored as skipped.
    expect(hasStartup(run({ ...REFUSED, status: "error" }))).toBe(false);
    expect(hasStartup(run(OLD))).toBe(false);
  });

  it.each([
    ["its pickup", { lowLatencySetting: null, queueMs: null }],
    ["its queue", { lowLatencySetting: null, pickedUpAt: null }],
    ["its setting", { queueMs: null, pickedUpAt: null }],
  ])(
    "keeps the Startup of a failed run of which only %s is known",
    (_, over) => {
      expect(hasStartup(run({ ...NEVER, ...NO_SOURCE, ...over }))).toBe(true);
    }
  );

  it("is Pending until it starts", () => {
    expect(shownRunStatus(run(WAITING))).toBe("pending");
    expect(shownRunStatus(run())).toBe("success");
  });
});

describe("the sentence", () => {
  const byApi = { trigger: "api", sourceAt: null } as const;
  it.each([
    [
      { startType: "low-latency" },
      "Low latency was on, so this run used a warm runner.",
    ],
    [{}, "Low latency was off, so this run used a new runner."],
    [
      { ...byApi, lowLatencyFallbackReason: null, lowLatencySetting: null },
      "Runs started by hand, by a webhook or through the API do not use Low latency.",
    ],
    [{ lowLatencyFallbackReason: null }, "This run used a new runner."],
    [
      { startType: "in-process" },
      "This run did not need a runner, so Low latency does not apply.",
    ],
    [{ startType: null }, null],
    [WAITING, "Low latency was off, so this run will use a new runner."],
    [
      { ...WAITING, lowLatencySetting: true },
      "Low latency was on. This run uses a warm runner if one is available.",
    ],
    [NEVER, "Low latency was off, and this run stopped before it started."],
    [
      { ...NEVER, lowLatencySetting: true },
      "Low latency was on, but this run stopped before it started.",
    ],
    [OLD, null],
  ] satisfies [Partial<RunWithTimes>, string | null][])(
    "%o",
    (overrides, expected) => {
      expect(startupSentence(run(overrides), false)).toBe(expected);
    }
  );

  it.each([
    ["none_free", "no warm runner was available."],
    [
      "org_limited",
      "the organization had used all its Low latency runs for that minute.",
    ],
    ["not_entitled", "the plan did not include it."],
    ["unavailable", "this KeeperHub has no warm runners."],
    ["other", "it was not possible for this run."],
  ] as const)("says why Low latency was not used: %s", (reason, expected) => {
    expect(
      startupSentence(run({ lowLatencyFallbackReason: reason }), false)
    ).toBe(`Low latency was on, but ${expected}`);
  });

  it("says when the plan does not include a setting that is on", () => {
    expect(
      startupSentence(run({ ...WAITING, lowLatencySetting: true }), true)
    ).toBe("Low latency was on, but the plan does not include it.");
  });
});

describe("the offer", () => {
  const paid = {
    isPlanKnown: true,
    hasBilling: true,
    planLacksIt: false,
    settingToday: "standard",
  } as const;
  const free = { ...paid, planLacksIt: true };
  const notEntitled = run({ lowLatencyFallbackReason: "not_entitled" });

  it("is the setting on a plan that has it, else the plan", () => {
    for (const r of [run(), run(WAITING), notEntitled]) {
      expect(startupOffer(r, paid)).toBe("turn-on");
      expect(startupOffer(r, free)).toBe("get");
    }
  });

  it("waits for a start where it is not known to help", () => {
    const byHand = run({
      ...WAITING,
      trigger: "manual",
      lowLatencySetting: null,
    });
    expect(startupOffer(byHand, paid)).toBeNull();
    expect(startupOffer(byHand, free)).toBeNull();
    const wasOn = run({ ...WAITING, lowLatencySetting: true });
    expect(startupOffer(wasOn, paid)).toBeNull();
    expect(startupOffer(wasOn, free)).toBe("get");
    const selfHosted = { ...paid, hasBilling: false };
    expect(startupOffer(run(WAITING), selfHosted)).toBeNull();
    expect(startupOffer(run(), selfHosted)).toBe("turn-on");
  });

  it("is only the plan while the setting is on", () => {
    expect(startupOffer(run(), { ...paid, settingToday: "low" })).toBeNull();
    expect(startupOffer(notEntitled, { ...free, settingToday: "low" })).toBe(
      "get"
    );
  });

  it("is there when the length of the runner start is not known", () => {
    expect(startupOffer(run({ runnerStartMs: null }), paid)).toBe("turn-on");
  });

  it("is not there without a setting to change or a known plan", () => {
    expect(startupOffer(run(), { ...free, settingToday: null })).toBeNull();
    expect(startupOffer(run(), { ...paid, isPlanKnown: false })).toBeNull();
  });

  it.each([
    ["Low latency was tried", { lowLatencyFallbackReason: "none_free" }],
    ["there are no warm runners", { lowLatencyFallbackReason: "unavailable" }],
    ["Low latency did not apply", { lowLatencyFallbackReason: null }],
    ["the runner was fast anyway", { runnerStartMs: 900 }],
    ["the run never started", NEVER],
  ] satisfies [string, Partial<RunWithTimes>][])(
    "is not there when %s",
    (_, overrides) => {
      expect(startupOffer(run(overrides), free)).toBeNull();
    }
  );

  it("shows under a closed Startup only on a slow run that succeeded", () => {
    expect(showsOfferClosed(run({ runnerStartMs: 5000 }))).toBe(true);
    expect(showsOfferClosed(run({ runnerStartMs: 4999 }))).toBe(false);
    expect(showsOfferClosed(run({ runnerStartMs: null }))).toBe(false);
    expect(showsOfferClosed(run({ status: "error" }))).toBe(false);
  });
});

describe("the three parts", () => {
  it("gives each its length", () => {
    expect(partTexts(run())).toEqual([
      "Trigger delay: 2000",
      "Queue: 1000",
      "Runner start: 30000",
    ]);
  });

  it("adds up to the total in whole seconds", () => {
    const r = run({
      sourceAt: at(700),
      startedAt: at(2600),
      pickedUpAt: at(3900),
      triggerDelayMs: 1900,
      queueMs: 1300,
      startupMs: 32_900,
    });
    const lengths = startupParts(r, SOURCE).map((part) =>
      "word" in part ? 0 : part.lengthMs
    );
    expect(lengths.every((ms) => ms % 1000 === 0)).toBe(true);
    expect(lengths[0] + lengths[1] + lengths[2]).toBe(
      shownStartupMs(r, SOURCE)
    );
  });

  it.each([
    // [trigger delay, queue, runner start], the total and the parts as shown.
    ["10 seconds from x.999 are not 11", [3000, 3000, 4001], "10s", "3s 3s 4s"],
    [
      "what cutting leaves goes to the longest",
      [1900, 1300, 29_700],
      "32s",
      "1s 1s 30s",
    ],
    [
      "so a quick runner start stays quick",
      [7900, 1900, 1200],
      "11s",
      "9s 1s 1s",
    ],
    [
      "a part under a second stays itself",
      [2000, 700, 30_300],
      "33s",
      "2s 700ms 30s",
    ],
    ["also when it is the last", [11_900, 1000, 300], "13s", "11s 1s 300ms"],
    [
      "under 10 seconds all keep a decimal",
      [3000, 3000, 3999],
      "9.9s",
      "3s 3s 3.9s",
    ],
  ] as const)("%s", (_label, [delay, queue, runner], total, parts) => {
    const start = 999;
    const r = run({
      sourceAt: at(start),
      startedAt: at(start + delay),
      pickedUpAt: at(start + delay + queue),
      executionStartedAt: at(start + delay + queue + runner),
      triggerDelayMs: delay,
      queueMs: queue,
      runnerStartMs: runner,
      startupMs: delay + queue + runner,
    });
    expect(measuredDuration(shownStartupMs(r, SOURCE) ?? 0)).toBe(total);
    expect(
      startupParts(r, SOURCE)
        .map((part) =>
          "word" in part ? part.word : measuredDuration(part.lengthMs)
        )
        .join(" ")
    ).toBe(parts);
  });

  it("counts across 10 seconds without a jump", () => {
    const r = run({ ...QUEUED, sourceAt: at(999), startedAt: at(2999) });
    const shown = [9900, 10_001, 10_900, 11_000].map((ms) => {
      const now = SOURCE + 999 + ms;
      const queue = startupParts(r, now)[1];
      return [
        shownStartupMs(r, now),
        "word" in queue ? queue.word : queue.lengthMs,
      ];
    });
    expect(shown).toEqual([
      [9900, 7900],
      [10_000, 8000],
      [10_000, 8000],
      [11_000, 9000],
    ]);
  });

  it("never changes a finished part while the next one counts", () => {
    const r = run({
      ...WAITING,
      startedAt: at(1900),
      pickedUpAt: at(31_600),
      triggerDelayMs: 1900,
      queueMs: 29_700,
    });
    expect(partTexts(r, SOURCE + 32_100)).toEqual([
      "Trigger delay: 1000",
      "Queue: 29000",
      "Runner start: 500 counting",
    ]);
    expect(partTexts(r, SOURCE + 32_700)).toEqual([
      "Trigger delay: 1000",
      "Queue: 29000",
      "Runner start: 1000 counting",
    ]);
  });

  it("counts the current part while waiting", () => {
    const now = SOURCE + 12_000;
    expect(partTexts(run(QUEUED), now)).toEqual([
      "Trigger delay: 2000",
      "Queue: 10000 counting",
      "Runner start: Not yet",
    ]);
    expect(partTexts(run(WAITING), now)).toEqual([
      "Trigger delay: 2000",
      "Queue: 1000",
      "Runner start: 9000 counting",
    ]);
    expect(shownStartupMs(run(WAITING), now)).toBe(12_000);
  });

  it("marks the part a run stopped in", () => {
    expect(partTexts(run(NEVER))[2]).toBe("Runner start: 337000 stopped");
    expect(
      partTexts(run({ ...NEVER, pickedUpAt: null, queueMs: 338_000 }))
    ).toEqual([
      "Trigger delay: 2000",
      "Queue: 338000 stopped",
      "Runner start: Never started",
    ]);
  });

  it("does not guess where a run stopped", () => {
    expect(
      partTexts(run({ ...NEVER, pickedUpAt: null, queueMs: null })).slice(1)
    ).toEqual(["Queue: Not recorded", "Runner start: Not recorded"]);
  });

  it.each(["manual", "webhook", "api"] as const)(
    "gives a run started by %s a total, from its creation",
    (trigger) => {
      const called = { trigger, sourceAt: null, triggerDelayMs: null };
      const now = SOURCE + 12_000;
      expect(shownStartupMs(run({ ...WAITING, ...called }), now)).toBe(10_000);
      expect(shownStartupMs(run({ ...called, startupMs: 31_000 }), now)).toBe(
        31_000
      );
    }
  );

  it("gives no total, only the other parts, without a source time", () => {
    const started = run(NO_SOURCE);
    expect(partTexts(started)).toEqual([
      "Trigger delay: Not recorded",
      "Queue: 1000",
      "Runner start: 30000",
    ]);
    expect(shownStartupMs(started, SOURCE)).toBeNull();
    const now = SOURCE + 12_000;
    const waiting = run({ ...WAITING, ...NO_SOURCE });
    expect(partTexts(waiting, now)[2]).toBe("Runner start: 9000 counting");
    expect(shownStartupMs(waiting, now)).toBeNull();
    const never = run({ ...NEVER, ...NO_SOURCE });
    expect(partTexts(never)[2]).toBe("Runner start: 337000 stopped");
    expect(shownStartupMs(never, SOURCE)).toBeNull();
  });

  it("starts the runner at the creation of a run created only at its pickup", () => {
    const late = { pickedUpAt: at(1500), queueMs: null, runnerStartMs: 31_000 };
    expect(partTexts(run(late))).toEqual([
      "Trigger delay: 2000",
      "Queue: Not recorded",
      "Runner start: 31000",
    ]);
    expect(
      partTexts(
        run({ ...WAITING, ...late, runnerStartMs: null }),
        SOURCE + 12_000
      )
    ).toEqual([
      "Trigger delay: 2000",
      "Queue: Not recorded",
      "Runner start: 10000 counting",
    ]);
  });

  it("gives no runner time when the pickup is later than the start", () => {
    const odd = {
      pickedUpAt: at(50_000),
      queueMs: 31_000,
      runnerStartMs: null,
    };
    expect(partTexts(run(odd))[2]).toBe("Runner start: Not recorded");
  });

  it("gives no length for a start before the creation", () => {
    const odd = {
      executionStartedAt: at(0),
      startupMs: null,
      runnerStartMs: null,
    };
    expect(shownStartupMs(run(odd), SOURCE)).toBeNull();
  });

  it("shows the queue of an event run nobody picked up, without a source time", () => {
    expect(
      partTexts(
        run({
          ...NEVER,
          trigger: "event",
          sourceAt: null,
          triggerDelayMs: null,
          pickedUpAt: null,
          startupMs: null,
          queueMs: 338_000,
        })
      )
    ).toEqual([
      "Trigger delay: Not recorded",
      "Queue: 338000 stopped",
      "Runner start: Never started",
    ]);
  });

  it("does not say when a picked-up run stopped without an end time", () => {
    const parts = partTexts(
      run({
        ...NEVER,
        status: "cancelled",
        completedAt: null,
        startupMs: null,
        runnerStartMs: null,
      })
    );
    expect(parts[2]).toBe("Runner start: Not recorded");
  });

  it("counts and stops a run by hand that a runner took", () => {
    const byHand = { trigger: "manual", sourceAt: null, triggerDelayMs: null };
    expect(
      partTexts(
        run({ ...WAITING, ...byHand } as Partial<RunWithTimes>),
        SOURCE + 12_000
      )
    ).toEqual([
      "Trigger delay: None",
      "Queue: 1000",
      "Runner start: 9000 counting",
    ]);
  });

  it("stops an in-process run in the queue", () => {
    expect(
      partTexts(run({ ...NEVER, startType: "in-process", queueMs: 338_000 }))
    ).toEqual([
      "Trigger delay: 2000",
      "Queue: 338000 stopped",
      "Runner start: Not needed",
    ]);
  });

  it("needs no trigger delay and no runner by hand", () => {
    expect(
      partTexts(
        run({
          trigger: "manual",
          sourceAt: null,
          triggerDelayMs: null,
          startType: "in-process",
          startupMs: 1500,
          queueMs: 1000,
        })
      )
    ).toEqual([
      "Trigger delay: None",
      "Queue: 1000",
      "Runner start: Not needed",
    ]);
  });
});

describe("the help of a part", () => {
  it.each([
    [{}, "up to a minute"],
    [{ trigger: "event", sourceAt: null, triggerDelayMs: null }, "not known"],
  ] satisfies [Partial<RunWithTimes>, string][])(
    "explains the Trigger delay of %o",
    (overrides, expected) => {
      expect(startupPartHelp("Trigger delay", run(overrides))).toContain(
        expected
      );
      expect(startupPartHelp("Queue", run(overrides))).not.toContain(expected);
    }
  );

  it.each([
    { trigger: "event" },
    { trigger: "manual", sourceAt: null, triggerDelayMs: null },
  ] satisfies Partial<RunWithTimes>[])("adds nothing for %o", (overrides) => {
    expect(startupPartHelp("Trigger delay", run(overrides))).toBe(
      "Time until KeeperHub created the run."
    );
  });
});

describe("the moment in the hover text", () => {
  it.each([
    ["the source time", {}, run().sourceAt],
    [
      "none for an event without a source time",
      { trigger: "event", sourceAt: null, triggerDelayMs: null },
      null,
    ],
    [
      "the creation of a run started by hand",
      { trigger: "manual", sourceAt: null, triggerDelayMs: null },
      run().startedAt,
    ],
    [
      "the source time of an expired price signal",
      { ...REFUSED, trigger: "price" },
      run().sourceAt,
    ],
    ["none for a refused run", { ...REFUSED, sourceAt: null }, null],
  ] satisfies [
    string,
    Partial<RunWithTimes>,
    string | Date | null | undefined,
  ][])("is %s", (_label, overrides, expected) => {
    expect(runLineOf(run(overrides), 0).causedAt).toEqual(
      expected && new Date(expected)
    );
  });
});

describe("the Execution heading", () => {
  it.each([
    [{}, "900ms"],
    [WAITING, "Not yet"],
    [NEVER, "Never started"],
    [REFUSED, "Never started"],
    [OLD, "900ms"],
    [{ ...OLD, executionMs: null }, "-"],
    [{ executionMs: 0 }, "<1ms"],
    [{ status: "running", executionMs: null, completedAt: null }, "4s"],
    [
      {
        status: "running",
        executionMs: null,
        completedAt: null,
        executionStartedAt: at(37_000),
      },
      "<1ms",
    ],
    [
      {
        status: "running",
        executionMs: null,
        completedAt: null,
        executionStartedAt: at(37_001),
      },
      "Not yet",
    ],
  ] satisfies [Partial<RunWithTimes>, string][])(
    "%o reads %s",
    (overrides, expected) => {
      expect(executionValue(run(overrides), SOURCE + 37_000)).toBe(expected);
    }
  );
});

describe("the first line", () => {
  it.each([
    [{}, "Triggered by schedule"],
    [
      { trigger: "block", blockNumber: 26_688_466 },
      "Triggered by block 26,688,466",
    ],
    [{ trigger: "block" }, "Triggered by block"],
    [{ trigger: "missed-slot", blockNumber: 7 }, "Triggered by missed block"],
    [{ trigger: "slot", blockNumber: 1234 }, "Triggered by slot 1,234"],
    [{ trigger: "event" }, "Triggered by event"],
    [{ trigger: "price" }, "Triggered by price update"],
    [{ trigger: "webhook" }, "Triggered by webhook"],
    [{ trigger: "api" }, "Triggered by API"],
    [{ trigger: "manual" }, "Triggered manually"],
    [{ trigger: null }, "Triggered"],
  ] satisfies [Partial<RunWithTimes>, string][])(
    "%o reads %s",
    (overrides, expected) => {
      expect(runCause(run(overrides))).toBe(expected);
    }
  );

  it("gives the moment that caused the run, else its creation", () => {
    const options = { timeZone: "Europe/Bucharest" };
    expect(causedAtText(run(), options)).toBe("Dec 22, 2026, 23:00:00 GMT+2");
    expect(causedAtText(run({ sourceAt: null }), options)).toBe(
      "created Dec 22, 2026, 23:00:02 GMT+2"
    );
    expect(
      causedAtText(run({ trigger: "manual", sourceAt: null }), options)
    ).toBe("Dec 22, 2026, 23:00:02 GMT+2");
  });
});

describe("the schedule's own time", () => {
  const READER = "Europe/Bucharest";
  const cron = (scheduleTimezone: string): Record<string, unknown> => ({
    triggerType: "Schedule",
    scheduleCron: "0 16 * * *",
    scheduleTimezone,
  });

  it("is given when the schedule's clock differed", () => {
    expect(scheduleTimeNote(run(), cron("America/New_York"), READER)).toBe(
      "In the schedule's current time zone: 16:00:00, New York"
    );
    expect(scheduleTimeNote(run(), cron("Asia/Tokyo"), READER)).toBe(
      "In the schedule's current time zone: Dec 23, 06:00:00, Tokyo"
    );
    expect(scheduleTimeNote(run(), cron(""), READER)).toBe(
      "In the schedule's current time zone: 21:00:00, UTC"
    );
  });

  it("compares the clocks, not the zone names", () => {
    expect(scheduleTimeNote(run(), cron("Europe/Athens"), READER)).toBeNull();
  });

  it("is not there for an interval, another trigger or an unknown zone", () => {
    const interval = { ...cron("Asia/Tokyo"), scheduleCron: "" };
    expect(scheduleTimeNote(run(), interval, READER)).toBeNull();
    const both = { ...cron("Asia/Tokyo"), scheduleIntervalSeconds: 300 };
    expect(scheduleTimeNote(run(), both, READER)).toBeNull();
    const broken = { ...cron(""), scheduleTimezone: { toString: 1 } };
    expect(scheduleTimeNote(run(), broken, READER)).toBeNull();
    expect(
      scheduleTimeNote(run({ trigger: "manual" }), cron("Asia/Tokyo"), READER)
    ).toBeNull();
    expect(scheduleTimeNote(run(), cron("Mars/Base"), READER)).toBeNull();
    expect(scheduleTimeNote(run(), undefined, READER)).toBeNull();
  });
});
