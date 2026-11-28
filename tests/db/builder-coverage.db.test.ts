// The builder coverage claim and result write on a real Postgres: the 20 h skip, the single
// flight, a crashed run, and each alert state change going to exactly one of two racing writers.

import "dotenv/config";
import { inArray } from "drizzle-orm";
import postgres from "postgres";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
// tests/setup.ts globally stubs @/lib/db. The whole point here is the SQL.
vi.unmock("@/lib/db");

const { db } = await import("@/lib/db");
const { builderCoverage } = await import("@/lib/db/schema");
const { claimBuilderCoverageRun, finishBuilderCoverageRun } = await import(
  "@/lib/web3/bundles/builder-coverage-store"
);

// Chain ids no real chain uses, so a shared database is safe.
const CHAIN = 990_001;
const RACE = 990_002;
const HOUR = 60 * 60 * 1000;
const T0 = new Date("2026-11-20T03:17:00Z");
const at = (hours: number): Date => new Date(T0.getTime() + hours * HOUR);

const summary = (coverage: number, tagOnly: Record<string, number>) => ({
  blocksRead: 600,
  shares: { titan: 0.5, buildernet: coverage - 0.5 },
  coverage,
  unattributed: 100,
  tagOnly,
  topUnattributed: [{ tag: "geth", count: 9 }],
  unmappedLabels: [],
});
const ok = (coverage: number, tagOnly: Record<string, number> = {}) => ({
  status: "ok" as const,
  fromBlock: 100,
  toBlock: 7288,
  summary: summary(coverage, tagOnly),
});
const failed = {
  status: "failed" as const,
  error: "9 of 84 block reads failed",
};

// Waits until `count` backends are blocked by this holder (directly or behind another
// waiter), so a race test releases only then.
async function waitForLockWaiters(
  sql: postgres.TransactionSql,
  count: number
): Promise<void> {
  const [{ holder }] = await sql<{ holder: number }[]>`
    SELECT pg_backend_pid() AS holder`;
  for (let attempt = 0; attempt < 200; attempt++) {
    const [{ waiting }] = await sql<{ waiting: number }[]>`
      WITH RECURSIVE blocked(pid) AS (
        SELECT pid FROM pg_stat_activity
        WHERE ${holder}::int = ANY(pg_blocking_pids(pid))
        UNION
        SELECT waiter.pid FROM pg_stat_activity waiter
        JOIN blocked ON blocked.pid = ANY(pg_blocking_pids(waiter.pid))
      )
      SELECT count(*)::int AS waiting FROM blocked`;
    if (waiting >= count) {
      return;
    }
    await new Promise((done) => setTimeout(done, 25));
  }
  throw new Error(`no ${count} lock waiters after 5 s`);
}

async function row(chainId: number) {
  const [found] = await db
    .select()
    .from(builderCoverage)
    .where(inArray(builderCoverage.chainId, [chainId]));
  return found;
}

beforeEach(async () => {
  await db
    .delete(builderCoverage)
    .where(inArray(builderCoverage.chainId, [CHAIN, RACE]));
});

afterAll(async () => {
  await db
    .delete(builderCoverage)
    .where(inArray(builderCoverage.chainId, [CHAIN, RACE]));
});

describe("claimBuilderCoverageRun", () => {
  it("claims a new chain, then skips it for 20 h", async () => {
    expect(await claimBuilderCoverageRun(CHAIN, T0)).toEqual({ claimed: true });
    expect(await row(CHAIN)).toMatchObject({
      lastStatus: "running",
      lastRunAt: T0,
      runState: null,
      measuredAt: null,
    });
    await finishBuilderCoverageRun(CHAIN, ok(0.9), at(0.1));
    expect(await claimBuilderCoverageRun(CHAIN, at(19.9))).toEqual({
      claimed: false,
    });
    expect(await claimBuilderCoverageRun(CHAIN, at(20))).toEqual({
      claimed: true,
    });
    expect((await row(CHAIN))?.lastRunAt).toEqual(at(20));
  });

  it("refuses a claim while another holds the chain's lock", async () => {
    const holder = postgres(process.env.DATABASE_URL ?? "", { max: 1 });
    try {
      const claim = await holder.begin(async (tx) => {
        await tx`SELECT pg_advisory_xact_lock(1650685489, ${CHAIN})`;
        return await claimBuilderCoverageRun(CHAIN, T0);
      });
      expect(claim).toEqual({ claimed: false });
      expect(await row(CHAIN)).toBeUndefined();
    } finally {
      await holder.end();
    }
  });

  it("gives one of two overlapping claims the run", async () => {
    // A finished day-old run, so both may take it; a row lock held here keeps the
    // first claim waiting, with the lock, until the second has answered.
    await claimBuilderCoverageRun(RACE, at(-24));
    await finishBuilderCoverageRun(RACE, ok(0.9), at(-23.9));
    const holder = postgres(process.env.DATABASE_URL ?? "", { max: 1 });
    try {
      const results = await holder.begin(async (tx) => {
        await tx`SELECT 1 FROM builder_coverage WHERE chain_id = ${RACE} FOR UPDATE`;
        let answered = 0;
        const claims = [
          claimBuilderCoverageRun(RACE, T0),
          claimBuilderCoverageRun(RACE, T0),
        ].map((claim) => claim.finally(() => (answered += 1)));
        await waitForLockWaiters(tx, 1);
        for (let attempt = 0; answered < 1; attempt++) {
          if (attempt >= 200) {
            throw new Error("no claim answered after 5 s");
          }
          await new Promise((done) => setTimeout(done, 25));
        }
        return claims;
      });
      const claims = await Promise.all(results);
      expect(claims.filter((claim) => claim.claimed)).toHaveLength(1);
    } finally {
      await holder.end();
    }
  });

  it("records a run that never finished as failed, and alerts once", async () => {
    await claimBuilderCoverageRun(CHAIN, T0);
    await finishBuilderCoverageRun(CHAIN, ok(0.9), at(0.1));
    await claimBuilderCoverageRun(CHAIN, at(24));
    // The run claimed at 24 h crashed; the next claim finds it still running.
    const error = `the run started at ${at(24).toISOString()} never finished`;
    expect(await claimBuilderCoverageRun(CHAIN, at(48))).toEqual({
      claimed: true,
      crashed: {
        error,
        transition: {
          next: { runState: "failed", coverageState: "ok", lowRuns: 0 },
          run: "failed",
        },
      },
    });
    expect(await row(CHAIN)).toMatchObject({
      lastStatus: "running",
      lastRunAt: at(48),
      lastError: error,
      runState: "failed",
      stateChangedAt: at(48),
      measuredAt: at(0.1),
    });
    // Failing again stays silent; the next ok run recovers.
    expect(
      (await finishBuilderCoverageRun(CHAIN, failed, at(48.1))).run
    ).toBeUndefined();
    await claimBuilderCoverageRun(CHAIN, at(72));
    expect((await finishBuilderCoverageRun(CHAIN, ok(0.9), at(72.1))).run).toBe(
      "recovered"
    );
  });

  it("records a first run that never finished as failed (run state null)", async () => {
    await claimBuilderCoverageRun(CHAIN, T0);
    const claim = await claimBuilderCoverageRun(CHAIN, at(24));
    expect(claim).toMatchObject({
      claimed: true,
      crashed: { transition: { run: "failed" } },
    });
    expect(await row(CHAIN)).toMatchObject({
      lastStatus: "running",
      lastRunAt: at(24),
      lastError: `the run started at ${T0.toISOString()} never finished`,
      runState: "failed",
      coverageState: "ok",
      lowRuns: 0,
      stateChangedAt: at(24),
      measuredAt: null,
    });
  });

  it("leaves the last error alone when a claim finds no crashed run", async () => {
    await claimBuilderCoverageRun(CHAIN, T0);
    await finishBuilderCoverageRun(CHAIN, failed, at(0.1));
    await claimBuilderCoverageRun(CHAIN, at(24));
    expect(await row(CHAIN)).toMatchObject({
      lastStatus: "running",
      lastError: "9 of 84 block reads failed",
    });
  });

  it("keeps the last measurement when a later claim starts", async () => {
    await claimBuilderCoverageRun(CHAIN, T0);
    await finishBuilderCoverageRun(CHAIN, ok(0.9), at(0.1));
    await claimBuilderCoverageRun(CHAIN, at(24));
    expect(await row(CHAIN)).toMatchObject({
      lastStatus: "running",
      measuredAt: at(0.1),
      coverage: 0.9,
    });
  });
});

describe("finishBuilderCoverageRun", () => {
  it("alerts when a job that never succeeded fails (run state null)", async () => {
    await claimBuilderCoverageRun(CHAIN, T0);
    expect((await row(CHAIN))?.runState).toBeNull();
    expect(await finishBuilderCoverageRun(CHAIN, failed, at(0.1))).toEqual({
      next: { runState: "failed", coverageState: "ok", lowRuns: 0 },
      run: "failed",
    });
    expect(await row(CHAIN)).toMatchObject({
      lastStatus: "failed",
      lastError: "9 of 84 block reads failed",
      runState: "failed",
      stateChangedAt: at(0.1),
      measuredAt: null,
      shares: null,
    });
    // Never ok, then ok: recovered.
    await claimBuilderCoverageRun(CHAIN, at(24));
    expect((await finishBuilderCoverageRun(CHAIN, ok(0.9), at(24.1))).run).toBe(
      "recovered"
    );
  });

  it("keeps a first ok run silent", async () => {
    await claimBuilderCoverageRun(CHAIN, T0);
    expect(await finishBuilderCoverageRun(CHAIN, ok(0.9), at(0.1))).toEqual({
      next: { runState: "ok", coverageState: "ok", lowRuns: 0 },
      run: undefined,
      coverage: undefined,
    });
  });

  it("stores an ok run's measurement and ops data, and keeps it through a failure", async () => {
    await claimBuilderCoverageRun(CHAIN, T0);
    await finishBuilderCoverageRun(CHAIN, ok(0.9), at(0.1));
    expect(await row(CHAIN)).toMatchObject({
      lastStatus: "ok",
      lastError: null,
      measuredAt: at(0.1),
      fromBlock: 100,
      toBlock: 7288,
      blocksRead: 600,
      shares: { titan: 0.5, buildernet: 0.4 },
      unattributed: 100,
      tagOnly: {},
      topUnattributed: [{ tag: "geth", count: 9 }],
      runState: "ok",
    });
    const transition = await finishBuilderCoverageRun(CHAIN, failed, at(24));
    expect(transition.run).toBe("failed");
    expect(await row(CHAIN)).toMatchObject({
      lastStatus: "failed",
      measuredAt: at(0.1),
      shares: { titan: 0.5, buildernet: 0.4 },
      runState: "failed",
      stateChangedAt: at(24),
    });
  });

  it("raises low after two low runs, once, and recovers at 0.78", async () => {
    await finishBuilderCoverageRun(CHAIN, ok(0.9), T0);
    expect(
      (await finishBuilderCoverageRun(CHAIN, ok(0.6), at(24))).coverage
    ).toBeUndefined();
    expect(
      (await finishBuilderCoverageRun(CHAIN, ok(0.6), at(48))).coverage
    ).toBe("low");
    expect(
      (await finishBuilderCoverageRun(CHAIN, ok(0.6), at(72))).coverage
    ).toBeUndefined();
    expect(await row(CHAIN)).toMatchObject({
      coverageState: "low",
      lowRuns: 3,
      stateChangedAt: at(48),
    });
    expect(
      (await finishBuilderCoverageRun(CHAIN, ok(0.77), at(96))).coverage
    ).toBeUndefined();
    expect(
      (await finishBuilderCoverageRun(CHAIN, ok(0.8), at(120))).coverage
    ).toBe("recovered");
  });

  it("raises low after two runs with a builder's tag beside an unknown fee recipient on 1%", async () => {
    await finishBuilderCoverageRun(CHAIN, ok(0.9), T0);
    expect(
      (await finishBuilderCoverageRun(CHAIN, ok(0.9, { quasar: 6 }), at(24)))
        .coverage
    ).toBeUndefined();
    expect(
      (await finishBuilderCoverageRun(CHAIN, ok(0.9, { quasar: 6 }), at(48)))
        .coverage
    ).toBe("low");
    // 5 of 600 is under the 1% low line, yet only no tag-only block recovers.
    expect(
      (await finishBuilderCoverageRun(CHAIN, ok(0.9, { quasar: 5 }), at(72)))
        .coverage
    ).toBeUndefined();
    expect(
      (await finishBuilderCoverageRun(CHAIN, ok(0.9, { quasar: 1 }), at(96)))
        .coverage
    ).toBeUndefined();
    expect(
      (await finishBuilderCoverageRun(CHAIN, ok(0.9), at(120))).coverage
    ).toBe("recovered");
  });

  it("gives a state change to exactly one of two overlapping writers", async () => {
    await finishBuilderCoverageRun(RACE, ok(0.9), T0);
    const holder = postgres(process.env.DATABASE_URL ?? "", { max: 1 });
    try {
      const writes = await holder.begin(async (tx) => {
        await tx`SELECT 1 FROM builder_coverage WHERE chain_id = ${RACE} FOR UPDATE`;
        const pending = [
          finishBuilderCoverageRun(RACE, failed, at(24)),
          finishBuilderCoverageRun(RACE, failed, at(24)),
        ];
        await waitForLockWaiters(tx, 2);
        return pending;
      });
      const results = await Promise.all(writes);
      expect(results.filter((result) => result.run === "failed")).toHaveLength(
        1
      );
    } finally {
      await holder.end();
    }
  });
});
