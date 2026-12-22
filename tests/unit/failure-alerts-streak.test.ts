import { describe, expect, it } from "vitest";
import {
  COUNT_ALL_FAILURES,
  type CountedFailures,
} from "@/lib/notifications/failure-alerts/constants";
import {
  decide,
  failureKind,
  isAutomatedRun,
  isOutOfFunds,
  isPlatformSide,
  isRefusedRun,
  landedSince,
  type StreakRun,
  summarizeNotLanding,
  summarizeStreak,
} from "@/lib/notifications/failure-alerts/streak";
import {
  RUN_OUTCOME_REASON,
  SKIPPED_WHILE_RUNNING_REASON,
} from "@/lib/workflow/executor/run-outcome-keys";

const ALL = COUNT_ALL_FAILURES;
const NO_SYSTEM: CountedFailures = {
  external: true,
  system: false,
  provider: true,
};
const NO_EXTERNAL: CountedFailures = {
  external: false,
  system: true,
  provider: true,
};

const BASE = new Date("2026-10-28T12:00:00Z").getTime();

/** Build runs newest first: index 0 is the latest. */
function runs(spec: string[], source = "schedule"): StreakRun[] {
  return spec.map((status, index) => {
    const startedAt = new Date(BASE - index * 15 * 60 * 1000);
    const [plainStatus, override] = status.split(":");
    return {
      id: `run-${index}`,
      status: plainStatus,
      triggerSource: override === "manual" ? "manual" : source,
      credentialType: override === "manual" ? "session" : null,
      startedAt,
      completedAt: new Date(startedAt.getTime() + 1000),
      error: plainStatus === "error" ? `boom ${index}` : null,
      errorType:
        override === "system" ||
        override === "external" ||
        override === "provider"
          ? override
          : null,
      errorCategory: null,
      billable: null,
      skipSwitchOff: null,
    };
  });
}

describe("isAutomatedRun", () => {
  it.each([
    ["schedule", null, true],
    ["webhook", null, true],
    ["event", null, true],
    ["block", null, true],
    ["internal", null, true],
    ["manual", "session", false],
    ["manual", null, false],
    // An API call without a trigger header is recorded as manual, but it is
    // automation and must count.
    ["manual", "org_api_key", true],
    ["manual", "webhook_key", true],
  ])("trigger %s with credential %s -> %s", (source, credential, expected) => {
    expect(
      isAutomatedRun({ triggerSource: source, credentialType: credential })
    ).toBe(expected);
  });
});

describe("summarizeStreak", () => {
  it("counts consecutive failures up to the last success", () => {
    const summary = summarizeStreak(
      runs(["error", "error", "error", "success", "error"]),
      null,
      10,
      ALL
    );
    expect(summary.failures).toBe(3);
    expect(summary.lastFailedRunId).toBe("run-0");
    expect(summary.lastError).toBe("boom 0");
    expect(summary.firstFailedAt?.getTime()).toBe(BASE - 2 * 15 * 60 * 1000);
    expect(summary.latestSuccessRunId).toBeNull();
  });

  it("steps over refused, cancelled, unsettled and uncounted System runs", () => {
    const summary = summarizeStreak(
      runs([
        "error",
        "skipped",
        "error",
        "cancelled",
        "system_error",
        "unconfirmed",
        "error",
        "success",
      ]),
      null,
      10,
      NO_SYSTEM
    );
    expect(summary.failures).toBe(3);
  });

  it("steps over not landed runs: they neither count nor end the streak", () => {
    const summary = summarizeStreak(
      runs(["error", "not_landed", "error", "not_landed", "error", "success"]),
      null,
      10,
      ALL
    );
    expect(summary.failures).toBe(3);
  });

  it("a not landed run re-settled to success mid-streak ends the count there but resolves nothing", () => {
    // Newest first: R3 error, R2 error, R1 not_landed later settled to success, R0 error.
    const summary = summarizeStreak(
      runs(["error", "error", "success", "error"]),
      null,
      10,
      ALL
    );
    expect(summary).toMatchObject({ failures: 2, latestSuccessRunId: null });
    expect(
      decide({
        summary,
        threshold: 5,
        timeLimitMinutes: null,
        hasOpenIncident: true,
        now: new Date(BASE),
      })
    ).toEqual({ kind: "none" });
  });

  it("ignores manual runs in both directions", () => {
    const summary = summarizeStreak(
      runs(["success:manual", "error", "error:manual", "error"]),
      null,
      10,
      ALL
    );
    expect(summary.failures).toBe(2);
    expect(summary.latestSuccessRunId).toBeNull();
  });

  it("reports the success that ended a streak", () => {
    const summary = summarizeStreak(runs(["success", "error"]), null, 10, ALL);
    expect(summary.failures).toBe(0);
    expect(summary.latestSuccessRunId).toBe("run-0");
  });

  it("drops runs that finished before counting started", () => {
    const countingSince = new Date(BASE - 20 * 60 * 1000);
    const summary = summarizeStreak(
      runs(["error", "error", "error", "error", "error"]),
      countingSince,
      10,
      ALL
    );
    expect(summary.failures).toBe(2);
  });

  it("with System off, steps over KeeperHub's errors: they neither count nor end the streak", () => {
    for (const system of ["system_error"]) {
      const summary = summarizeStreak(
        runs(["error", system, "error", system, "error"]),
        null,
        10,
        NO_SYSTEM
      );
      expect(summary.failures).toBe(3);
      expect(summary.lastFailedRunId).toBe("run-0");
      const onlyPlatform = summarizeStreak(
        runs([system, system, "success"]),
        null,
        10,
        NO_SYSTEM
      );
      expect(onlyPlatform.failures).toBe(0);
      expect(onlyPlatform.latestSuccessRunId).toBe("run-2");
    }
  });

  it("counts every kind by default: User, External and System", () => {
    const summary = summarizeStreak(
      runs([
        "system_error",
        "error:external",
        "error:system",
        "error",
        "success",
      ]),
      null,
      10,
      ALL
    );
    expect(summary).toMatchObject({
      failures: 4,
      lastFailedRunId: "run-0",
      latestSuccessRunId: null,
    });
    expect(summary.firstFailedAt?.getTime()).toBe(BASE - 3 * 15 * 60 * 1000);
  });

  it("with External off, steps over External errors and keeps counting the rest", () => {
    const summary = summarizeStreak(
      runs([
        "error:external",
        "error",
        "error:external",
        "system_error",
        "success",
      ]),
      null,
      10,
      NO_EXTERNAL
    );
    expect(summary).toMatchObject({ failures: 2, lastFailedRunId: "run-1" });
    // Only External errors since the last success: nothing to count, nothing resolved.
    const onlyExternal = summarizeStreak(
      runs(["error:external", "error:external", "success"]),
      null,
      10,
      NO_EXTERNAL
    );
    expect(onlyExternal).toMatchObject({
      failures: 0,
      latestSuccessRunId: "run-2",
    });
  });

  it("never steps over User errors, whatever is turned off", () => {
    const summary = summarizeStreak(
      runs(["error", "error:external", "system_error", "error"]),
      null,
      10,
      { external: false, system: false, provider: false }
    );
    expect(summary.failures).toBe(2);
  });

  it("counts a provider failure as Provider, from either failure status, apart from System", () => {
    expect(failureKind({ status: "error", errorType: "provider" })).toBe(
      "provider"
    );
    expect(failureKind({ status: "system_error", errorType: "provider" })).toBe(
      "provider"
    );
    expect(isPlatformSide({ status: "error", errorType: "provider" })).toBe(
      true
    );
    const spec = [
      "error:provider",
      "system_error:provider",
      "system_error",
      "error",
    ];
    const noProvider = summarizeStreak(runs(spec), null, 10, {
      external: true,
      system: true,
      provider: false,
    });
    expect(noProvider.failures).toBe(2);
    const noSystem = summarizeStreak(runs(spec), null, 10, {
      external: true,
      system: false,
      provider: true,
    });
    expect(noSystem.failures).toBe(3);
    const neither = summarizeStreak(runs(spec), null, 10, {
      external: true,
      system: false,
      provider: false,
    });
    expect(neither.failures).toBe(1);
  });

  it("counts an error KeeperHub does not recognise (status error, type system) as User, as Analytics shows it", () => {
    expect(failureKind({ status: "error", errorType: "system" })).toBe("user");
    const summary = summarizeStreak(
      runs(["error:system", "error:system", "error:system"]),
      null,
      10,
      { external: false, system: false, provider: false }
    );
    expect(summary.failures).toBe(3);
  });

  it("steps over System and unrecognised failures from before the release that counts them", () => {
    // Runs 0-1 finished after the release; 2-4 before it.
    const newKindsSince = new Date(BASE - 20 * 60 * 1000);
    const counted: CountedFailures = { ...ALL, newKindsSince };
    const summary = summarizeStreak(
      runs([
        "system_error",
        "error:system",
        "system_error",
        "error:system",
        "error",
      ]),
      null,
      10,
      counted
    );
    // The old System and unrecognised runs neither count nor end it; the old User error counts.
    expect(summary).toMatchObject({ failures: 3, lastFailedRunId: "run-0" });
    expect(summary.firstFailedAt?.getTime()).toBe(BASE - 4 * 15 * 60 * 1000);
  });

  it("a platform-side failure (System or unrecognised) neither adds to nor breaks an out-of-funds run", () => {
    const funds = "insufficient funds for gas * price + value";
    for (const platform of ["system_error", "error:system"]) {
      const list = runs(["error", platform, "error"]);
      list[0].error = funds;
      list[2].error = funds;
      const summary = summarizeStreak(list, null, 10, ALL);
      expect(summary).toMatchObject({ failures: 3, outOfFunds: 2 });
    }
  });

  it("for turning a workflow off, steps over platform-side failures but keeps the workflow's own", () => {
    const list = runs([
      "error",
      "system_error",
      "error:system",
      "error:external",
      "success",
    ]);
    expect(summarizeStreak(list, null, 10, ALL).failures).toBe(4);
    expect(
      summarizeStreak(list, null, 10, ALL, { skipPlatformSide: true })
    ).toMatchObject({ failures: 2, lastFailedRunId: "run-0" });
  });

  it("quotes a System failure as the run page words it, never its internal text", () => {
    const list = runs(["system_error", "error"]);
    list[0].error = "Failed query: select secret from internal_table";
    list[0].errorCode = "C-0002";
    const summary = summarizeStreak(list, null, 10, ALL);
    expect(summary.lastError).not.toContain("Failed query");
    expect(summary.lastError).toBeTruthy();
    // An unrecognised error (C-0001) is worded as the run page words it too.
    const unknown = runs(["error:system"]);
    unknown[0].error = "TypeError: cannot read properties of undefined";
    unknown[0].errorCode = "C-0001";
    expect(summarizeStreak(unknown, null, 10, ALL).lastError).not.toContain(
      "TypeError"
    );
    // A User error keeps its own text.
    expect(summarizeStreak(runs(["error"]), null, 10, ALL).lastError).toBe(
      "boom 0"
    );
  });

  it("flags a window full of failures as possibly longer", () => {
    const summary = summarizeStreak(
      runs(["error", "error", "error"]),
      null,
      3,
      ALL
    );
    expect(summary.truncated).toBe(true);
  });
});

describe("decide", () => {
  const now = new Date(BASE);
  const failing = (failures: number, firstMinutesAgo: number) =>
    ({
      failures,
      firstFailedAt: new Date(BASE - firstMinutesAgo * 60 * 1000),
      lastFailedAt: now,
      lastFailedRunId: "run-0",
      lastError: "boom",
      latestSuccessRunId: null,
      truncated: false,
      outOfFunds: 0,
    }) as const;

  it("opens at the threshold", () => {
    expect(
      decide({
        summary: failing(5, 75),
        threshold: 5,
        timeLimitMinutes: null,
        hasOpenIncident: false,
        now,
      })
    ).toEqual({ kind: "open", by: "count" });
  });

  it("stays quiet below the threshold with no time limit", () => {
    expect(
      decide({
        summary: failing(4, 600),
        threshold: 5,
        timeLimitMinutes: null,
        hasOpenIncident: false,
        now,
      })
    ).toEqual({ kind: "none" });
  });

  it("opens on the time limit for a slow schedule", () => {
    expect(
      decide({
        summary: failing(2, 361),
        threshold: 5,
        timeLimitMinutes: 360,
        hasOpenIncident: false,
        now,
      })
    ).toEqual({ kind: "open", by: "time" });
  });

  it("never opens the time rule on a single failure", () => {
    expect(
      decide({
        summary: failing(1, 600),
        threshold: 5,
        timeLimitMinutes: 360,
        hasOpenIncident: false,
        now,
      })
    ).toEqual({ kind: "none" });
  });

  it("asks to be looked at again when the time limit falls due", () => {
    expect(
      decide({
        summary: failing(2, 60),
        threshold: 5,
        timeLimitMinutes: 360,
        hasOpenIncident: false,
        now,
      })
    ).toEqual({ kind: "recheck", at: new Date(BASE + 300 * 60 * 1000) });
  });

  it("never opens a second incident for the same streak", () => {
    expect(
      decide({
        summary: failing(9, 200),
        threshold: 5,
        timeLimitMinutes: null,
        hasOpenIncident: true,
        now,
      })
    ).toEqual({ kind: "none" });
  });

  it("resolves an open incident on an automated success", () => {
    expect(
      decide({
        summary: {
          ...failing(0, 0),
          failures: 0,
          firstFailedAt: null,
          latestSuccessRunId: "run-0",
        },
        threshold: 5,
        timeLimitMinutes: null,
        hasOpenIncident: true,
        now,
      })
    ).toEqual({ kind: "resolve" });
  });
});

describe("wallet out of funds", () => {
  const at = (minutesAgo: number) => new Date(BASE - minutesAgo * 60 * 1000);
  const failed = (minutesAgo: number, error: string) => ({
    id: `r${minutesAgo}`,
    status: "error",
    triggerSource: "schedule",
    credentialType: null,
    startedAt: at(minutesAgo),
    completedAt: at(minutesAgo),
    error,
    errorType: null,
    errorCategory: null,
    billable: null,
    skipSwitchOff: null,
  });
  const shortfall = "insufficient funds for gas * price + value: have 4 want 6";

  it("recognises the chain's and our pre-send shortfall messages", () => {
    expect(isOutOfFunds(shortfall)).toBe(true);
    expect(
      isOutOfFunds("Insufficient ETH balance. Have: 0.0004, Need: 0.0006")
    ).toBe(true);
    expect(isOutOfFunds("execution reverted")).toBe(false);
    expect(
      isOutOfFunds(
        'RPC failed on all endpoints: {"error":{"message":"Insufficient ETH balance. Have: 0.1, Need: 0.2"}}'
      )
    ).toBe(false);
    expect(isOutOfFunds(null)).toBe(false);
  });

  it("alerts after two shortfalls in a row, below the normal limit", () => {
    const summary = summarizeStreak(
      [failed(1, shortfall), failed(2, shortfall)],
      null,
      20,
      ALL
    );
    expect(summary.outOfFunds).toBe(2);
    expect(
      decide({
        summary,
        threshold: 5,
        timeLimitMinutes: null,
        hasOpenIncident: false,
        now: new Date(BASE),
      })
    ).toEqual({ kind: "open", by: "funding" });
  });

  it("needs the newest failures to be shortfalls, in a row", () => {
    const summary = summarizeStreak(
      [
        failed(1, "execution reverted"),
        failed(2, shortfall),
        failed(3, shortfall),
      ],
      null,
      20,
      ALL
    );
    expect(summary.outOfFunds).toBe(0);
    expect(
      decide({
        summary,
        threshold: 5,
        timeLimitMinutes: null,
        hasOpenIncident: false,
        now: new Date(BASE),
      }).kind
    ).toBe("none");
  });
});

describe("refused runs", () => {
  it("steps over an unpaid refusal and a skipped run: neither counts nor ends the streak", () => {
    const list = runs(["error", "error", "error", "success"]);
    const unpaid = { errorCategory: "billing", billable: false };
    const withRefusals: StreakRun[] = [
      { ...list[0], ...unpaid, status: "error" },
      { ...list[1], status: "skipped" },
      { ...list[2], ...unpaid, status: "error" },
      list[3],
    ];
    const summary = summarizeStreak(withRefusals, null, 10, ALL);
    expect(summary.failures).toBe(0);
    expect(
      isRefusedRun({
        status: "error",
        errorCategory: "billing",
        billable: true,
      })
    ).toBe(false);
    expect(
      isRefusedRun({ status: "error", errorCategory: null, billable: false })
    ).toBe(false);
  });
});

describe("waiting runs (Not before)", () => {
  // As finalize stores them: Skipped and billed like any other run.
  const waiting = (run: StreakRun): StreakRun => ({
    ...run,
    status: "skipped",
    error: RUN_OUTCOME_REASON.waiting,
    billable: true,
  });

  it("neither counts nor resets the failure streak", () => {
    const list = runs(["error", "error", "error", "error", "success"]);
    const withWaiting: StreakRun[] = [
      list[0],
      waiting(list[1]),
      list[1],
      waiting(list[2]),
      list[2],
      list[3],
      list[4],
    ];
    const summary = summarizeStreak(withWaiting, null, 20, ALL);
    expect(summary.failures).toBe(4);
    expect(summary.latestSuccessRunId).toBeNull();
    // A waiting run newest: still the same streak, nothing resolved.
    const newest = summarizeStreak(
      [waiting(list[0]), ...withWaiting.slice(1)],
      null,
      20,
      ALL
    );
    expect(newest.failures).toBe(3);
    expect(newest.latestSuccessRunId).toBeNull();
  });

  it("neither counts nor ends a not-landing streak", () => {
    const list = runs(["not_landed", "not_landed", "not_landed", "success"]);
    const streak = summarizeNotLanding(
      [
        waiting(list[0]),
        list[0],
        waiting(list[1]),
        { ...list[1], status: "skipped", error: SKIPPED_WHILE_RUNNING_REASON },
        list[1],
        list[2],
        list[3],
      ],
      null,
      3,
      ALL
    );
    expect(streak).toMatchObject({ count: 3, lastRunId: "run-0" });
  });
});

describe("bundles not landing", () => {
  it("is a streak once the newest runs, threshold of them, all ended not landed", () => {
    const streak = summarizeNotLanding(
      runs(["not_landed", "not_landed", "not_landed", "success"]),
      null,
      3,
      ALL
    );
    expect(streak).toMatchObject({ count: 3, lastRunId: "run-0" });
    expect(streak?.firstFailedAt).toEqual(new Date(BASE - 2 * 15 * 60 * 1000));
  });

  it("is no streak below the threshold, or when a success or a failure is newer", () => {
    expect(
      summarizeNotLanding(
        runs(["not_landed", "not_landed", "success"]),
        null,
        3,
        ALL
      )
    ).toBeNull();
    expect(
      summarizeNotLanding(
        runs(["error", "not_landed", "not_landed", "not_landed"]),
        null,
        3,
        ALL
      )
    ).toBeNull();
  });

  it("steps over what the failure streak steps over: a person's run, a platform error, a skip", () => {
    expect(
      summarizeNotLanding(
        runs([
          "not_landed",
          "success:manual",
          "system_error",
          "skipped",
          "not_landed",
          "not_landed",
        ]),
        null,
        3,
        NO_SYSTEM
      )?.count
    ).toBe(3);
  });

  it("a counted failure of the workflow's own ends it; a platform-side or uncounted one is stepped over", () => {
    for (const platform of ["system_error", "error:system"]) {
      const list = ["not_landed", platform, "not_landed", "not_landed"];
      expect(summarizeNotLanding(runs(list), null, 1, ALL)?.count).toBe(3);
    }
    const user = ["not_landed", "error", "not_landed", "not_landed"];
    expect(summarizeNotLanding(runs(user), null, 1, ALL)?.count).toBe(1);
    const external = ["not_landed", "error:external", "not_landed"];
    expect(summarizeNotLanding(runs(external), null, 1, ALL)?.count).toBe(1);
    expect(
      summarizeNotLanding(runs(external), null, 1, NO_EXTERNAL)?.count
    ).toBe(2);
    // landedSince agrees: a platform failure does not end the misses.
    const misses = runs(["system_error", "not_landed", "not_landed"]);
    expect(landedSince(misses, misses[2].startedAt, ALL)).toBeNull();
  });

  it("counts only from countingSince", () => {
    const since = new Date(BASE - 20 * 60 * 1000);
    expect(
      summarizeNotLanding(
        runs(["not_landed", "not_landed", "not_landed"]),
        since,
        3,
        ALL
      )
    ).toBeNull();
  });

  it("never touches the failure streak: not landed runs neither count nor reset it", () => {
    const summary = summarizeStreak(
      runs(["not_landed", "error", "not_landed", "error", "success"]),
      null,
      10,
      ALL
    );
    expect(summary.failures).toBe(2);
  });

  it("ends only when the newest counted run since the streak began landed or failed", () => {
    const list = runs(["success", "not_landed", "not_landed", "not_landed"]);
    const since = list[3].startedAt;
    expect(landedSince(list, since, ALL)?.id).toBe("run-0");
    // Manual runs and uncounted failures are stepped over, as for the streak.
    expect(
      landedSince(
        runs(["system_error", "success:manual", "error"]),
        since,
        NO_SYSTEM
      )?.id
    ).toBe("run-2");
    // A KeeperHub error, counted or not, says nothing about the bundles: stepped over.
    expect(
      landedSince(runs(["system_error", "success:manual", "error"]), since, ALL)
        ?.id
    ).toBe("run-2");
    expect(
      landedSince(runs(["error:external", "error"]), since, NO_EXTERNAL)?.id
    ).toBe("run-1");
    expect(
      landedSince(runs(["not_landed", "not_landed"]), since, ALL)
    ).toBeNull();
    // An older run re-settled late, with newer misses after it: still open.
    expect(
      landedSince(
        runs(["not_landed", "success", "not_landed", "not_landed"]),
        since,
        ALL
      )
    ).toBeNull();
    // A run older than the streak never ends it.
    expect(
      landedSince(runs(["not_landed", "success"]), list[0].startedAt, ALL)
    ).toBeNull();
  });
});

describe("busy runs the skip_if_running switch let through", () => {
  const BUSY =
    "Wallet is busy: a run of this workflow already waits to send from 0xabc on chain 1 while a bundle step holds it, so nothing was sent.";
  const run = (
    minutesAgo: number,
    fields: { error: string; skipSwitchOff: boolean | null; billable: boolean }
  ) => ({
    id: `b${minutesAgo}`,
    status: "error",
    triggerSource: "block",
    credentialType: null,
    startedAt: new Date(BASE - minutesAgo * 60 * 1000),
    completedAt: new Date(BASE - minutesAgo * 60 * 1000),
    errorType: null,
    errorCategory: null,
    ...fields,
  });

  it("are stepped over, billed or free; an unmarked busy run or a marked real failure still counts", () => {
    const steppedOver = [
      run(1, { error: BUSY, skipSwitchOff: true, billable: true }),
      run(2, { error: BUSY, skipSwitchOff: true, billable: false }),
    ];
    expect(summarizeStreak(steppedOver, null, 10, ALL).failures).toBe(0);
    const counted = [
      run(1, { error: BUSY, skipSwitchOff: null, billable: true }),
      run(2, {
        error: "execution reverted",
        skipSwitchOff: true,
        billable: true,
      }),
    ];
    expect(summarizeStreak(counted, null, 10, ALL).failures).toBe(2);
  });
});
