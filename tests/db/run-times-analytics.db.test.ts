import "dotenv/config";
import { type SQL, sql } from "drizzle-orm";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

vi.mock("server-only", () => ({}));
// tests/setup.ts globally mocks @/lib/db; these queries need the real one.
vi.unmock("@/lib/db");

const { auth, warn } = vi.hoisted(() => ({ auth: vi.fn(), warn: vi.fn() }));
vi.mock("@/lib/middleware/auth-helpers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/middleware/auth-helpers")>()),
  resolveOrganizationId: auth,
}));
vi.mock("@/lib/logging", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/logging")>()),
  logSystemWarn: warn,
}));

import { eq, inArray, like } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { NextRequest } from "next/server";
import type { Sql } from "postgres";
import { GET as getFacets } from "@/app/api/analytics/facets/route";
import { GET as getRunTimesRoute } from "@/app/api/analytics/run-times/route";
import { GET as listRuns } from "@/app/api/analytics/runs/route";
import { __resetAnalyticsCacheForTest } from "@/lib/analytics/cache";
import { bucketSkeleton, getStepLogs } from "@/lib/analytics/queries";
import {
  __resetRecordedSinceForTest,
  getRunTimes,
} from "@/lib/analytics/run-times";
import { timeLimitResponse, withTimeLimit } from "@/lib/analytics/time-limit";
import type { RunTimesResponse } from "@/lib/analytics/types";
import { db } from "@/lib/db";
import {
  organization,
  projects,
  users,
  workflowExecutionLogs,
  workflowExecutions,
  workflows,
} from "@/lib/db/schema";
import { directExecutions } from "@/lib/db/schema-extensions";
import type { WorkflowExecutionStatus } from "@/lib/errors/execution-status";
import { isRefusedRun } from "@/lib/notifications/failure-alerts/streak";
import { type RunTimesRow, runTimesOf } from "@/lib/workflow/startup-times";
import { assertTestDatabase } from "../utils/assert-test-database";

const ID = "test_run_times_analytics";
const OTHER = `${ID}_other`;
const HOUR = 60 * 60 * 1000;
const NOW = Date.now();

type Stored = typeof workflowExecutions.$inferInsert & { id: string };

function pick<T>(values: readonly T[], seed: number): T {
  return values[seed % values.length] as T;
}

const STATUSES: WorkflowExecutionStatus[] = [
  "success",
  "error",
  "system_error",
  "cancelled",
  "skipped",
  "pending",
  "running",
  "phantom",
  "unconfirmed",
  "not_landed",
];

/** Rows with every kind of state, latency and odd clock, different on each run of the same seed. */
function randomRuns(count: number): Stored[] {
  let state = 20_261;
  const next = (): number => {
    state = (state * 48_271) % 2_147_483_647;
    return state;
  };
  return Array.from({ length: count }, (_, i) => {
    // Pairs share a creation time, so a page can end between equal ones.
    const created = NOW - 10 * 60_000 - Math.floor(i / 2) * 7001;
    const at = (offset: number | null): Date | null =>
      offset === null ? null : new Date(created + offset);
    const started = next() % 3 !== 0;
    return {
      id: `${ID}_${String(i).padStart(4, "0")}`,
      workflowId: pick([`${ID}_a`, `${ID}_b`], next()),
      userId: ID,
      status: pick(STATUSES, next()),
      startedAt: new Date(created),
      completedAt: at(pick([null, 900, 5000, 15_000, 31_000, 90_000], next())),
      duration: pick([null, "0", "450", "2000", "14999.5", "70000"], next()),
      currentNodeId: pick([null, null, null, "", "node"], next()),
      completedSteps: pick([null, "0", "0", "3"], next()),
      errorCategory: pick([null, "billing", "validation"], next()),
      errorCode: pick([null, "P-0001"], next()),
      billable: next() % 2 === 0,
      triggerSource: pick(
        [null, "schedule", "event", "manual", "webhook", "mcp"],
        next()
      ),
      triggeredByCredentialType: pick(
        [null, null, null, "session", "org_api_key", "oauth", "webhook_key"],
        next()
      ),
      sourceAt: at(pick([null, -4000, -14_950, 0, 300], next())),
      pickedUpAt: at(pick([null, -20, 0, 1000, 40_000], next())),
      executionStartedAt: started
        ? at(pick([-50, 0, 40, 1000, 5000, 15_000, 15_050, 60_000], next()))
        : null,
      startType: started
        ? pick(
            ["low-latency", "standard", "standard", "in-process", null],
            next()
          )
        : null,
      startFallbackReason: pick(
        [null, "none_free", "not_entitled", "not_requested"],
        next()
      ),
      lowLatencySetting: pick([null, true, false], next()),
    } satisfies Stored;
  });
}

const RUNS: Stored[] = [
  ...randomRuns(1500),
  // Failed before the first run that stored its start.
  {
    id: `${ID}_early`,
    workflowId: `${ID}_a`,
    userId: ID,
    status: "system_error",
    billable: true,
    startedAt: new Date(NOW - 8 * HOUR),
    completedAt: new Date(NOW - 8 * HOUR + 5000),
    lowLatencySetting: false,
  },
];

type Shown = {
  id: string;
  latency: string | null;
  missed: boolean;
  startupMs: number | null;
  executionMs: number | null;
};

/** What the columns of a run show, from the calculation the API uses. */
function shown(run: Stored): Shown {
  const row = { ...run, blockRunInput: null } as unknown as RunTimesRow;
  const times = runTimesOf(row, "run");
  const hasStartup =
    times.startState === "started" ||
    times.startState === "waiting" ||
    (times.startState === "never_started" && !isRefusedRun(row));
  // Known until now as it is known until a start: ask for a run that starts now.
  const now = new Date();
  const untilNow = runTimesOf({ ...row, executionStartedAt: now }, "run");
  const setting = { true: "low-latency", false: "standard" }[
    String(run.lowLatencySetting)
  ];
  const isStarted = times.startState === "started";
  return {
    id: run.id,
    latency: hasStartup
      ? ((isStarted ? times.startType : setting) ?? null)
      : null,
    missed:
      isStarted &&
      times.startType === "standard" &&
      ![null, "not_requested"].includes(times.lowLatencyFallbackReason),
    startupMs:
      times.startState === "waiting" ? untilNow.startupMs : times.startupMs,
    executionMs: times.executionMs,
  };
}

async function cleanup(): Promise<void> {
  const own = `${ID}_%`;
  await db
    .delete(workflowExecutions)
    .where(like(workflowExecutions.workflowId, own));
  await db
    .delete(directExecutions)
    .where(eq(directExecutions.organizationId, ID));
  await db.delete(workflows).where(like(workflows.id, own));
  await db.delete(projects).where(eq(projects.id, ID));
  await db.delete(organization).where(inArray(organization.id, [ID, OTHER]));
  await db.delete(users).where(eq(users.id, ID));
}

beforeAll(async () => {
  assertTestDatabase(process.env.DATABASE_URL ?? "");
  await cleanup();
  const now = new Date();
  await db
    .insert(users)
    .values({ id: ID, email: `${ID}@x.test`, createdAt: now, updatedAt: now });
  await db
    .insert(organization)
    .values(
      [ID, OTHER].map((id) => ({ id, name: id, slug: id, createdAt: now }))
    );
  await db
    .insert(projects)
    .values({ id: ID, name: ID, organizationId: ID, userId: ID });
  const workflow = { userId: ID, nodes: [], edges: [] };
  await db.insert(workflows).values([
    {
      ...workflow,
      id: `${ID}_a`,
      name: "Alpha",
      organizationId: ID,
      projectId: ID,
    },
    { ...workflow, id: `${ID}_b`, name: "Beta", organizationId: ID },
    { ...workflow, id: OTHER, name: "Other", organizationId: OTHER },
  ]);
  for (let i = 0; i < RUNS.length; i += 500) {
    await db.insert(workflowExecutions).values(RUNS.slice(i, i + 500));
  }
  const slow = {
    userId: ID,
    status: "success" as const,
    startedAt: new Date(NOW - HOUR),
    completedAt: new Date(NOW),
    executionStartedAt: new Date(NOW - 1000),
    startType: "standard" as const,
    triggerSource: "manual",
  };
  await db.insert(workflowExecutions).values([
    { ...slow, id: `${ID}_deleted`, workflowId: `${ID}_a`, deletedAt: now },
    { ...slow, id: `${ID}_foreign`, workflowId: OTHER },
  ]);
  await db.insert(directExecutions).values({
    id: `${ID}_direct`,
    organizationId: ID,
    apiKeyId: ID,
    type: "transfer",
    network: "1",
    status: "completed",
    rpcOrigin: "org",
    rpcConfigId: `${ID}_config`,
    input: {},
    createdAt: new Date(NOW - HOUR),
    completedAt: new Date(NOW - HOUR + 2000),
  });
  // As in production, where Postgres keeps its statistics up to date.
  await db.execute(
    sql`ANALYZE workflow_executions, workflow_execution_logs, workflows`
  );
});

afterAll(cleanup);

beforeEach(() => {
  auth.mockResolvedValue({ organizationId: ID, authMethod: "session" });
  warn.mockClear();
  __resetAnalyticsCacheForTest();
  __resetRecordedSinceForTest();
});

type Page = {
  runs: { id: string }[];
  total: number | null;
  nextCursor: string | null;
  page: number;
};

async function get(
  route: (request: NextRequest) => Promise<Response>,
  query: string
): Promise<Response> {
  return await route(new NextRequest(`http://localhost/x?${query}`));
}

async function list(query: string): Promise<Page> {
  return await (await get(listRuns, `range=24h&${query}`)).json();
}

async function allPages(
  query: string
): Promise<{ ids: string[]; total: number | null }> {
  const first = await list(`limit=100&${query}`);
  const ids = first.runs.map((run) => run.id);
  let cursor = first.nextCursor;
  while (cursor) {
    const page = await list(`limit=100&${query}&cursor=${cursor}`);
    ids.push(...page.runs.map((run) => run.id));
    cursor = page.nextCursor;
  }
  return { ids, total: first.total };
}

const FILTERS: [string, (run: Shown) => boolean][] = [
  ["startType=low-latency", (r) => r.latency === "low-latency"],
  ["startType=standard", (r) => r.latency === "standard"],
  ["startType=in-process", (r) => r.latency === "in-process"],
  ["lowLatencyMissed=true", (r) => r.missed],
  [
    "startType=low-latency&lowLatencyMissed=true",
    (r) => r.latency === "low-latency" || r.missed,
  ],
  ["startupMin=15001", (r) => (r.startupMs ?? -1) >= 15_001],
  ["startupMin=15000", (r) => (r.startupMs ?? -1) >= 15_000],
  [
    "startupMin=4000&startupMax=19000",
    (r) => r.startupMs !== null && r.startupMs >= 4000 && r.startupMs < 19_000,
  ],
  [
    "startType=standard&startupMin=5001",
    (r) => r.latency === "standard" && (r.startupMs ?? -1) > 5000,
  ],
  [
    "lowLatencyMissed=true&startupMin=60001",
    (r) => r.missed && (r.startupMs ?? -1) > 60_000,
  ],
  [
    "startupMin=1001&executionMax=2001",
    (r) =>
      (r.startupMs ?? -1) > 1000 &&
      r.executionMs !== null &&
      r.executionMs < 2001,
  ],
];

const SHOWN = RUNS.map(shown);

describe("the Startup and Execution filters", () => {
  it.each(FILTERS)("%s finds what the columns show", async (query, matches) => {
    const expected = SHOWN.filter(matches).map((run) => run.id);
    const { ids, total } = await allPages(query);
    expect(expected.length).toBeGreaterThan(0);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.toSorted()).toEqual(expected.toSorted());
    expect(total).toBe(expected.length);
  });

  it("compares Execution, also for direct runs", async () => {
    const expected = SHOWN.filter(
      (r) => r.executionMs !== null && r.executionMs >= 2000
    ).map((r) => r.id);
    const direct = `${ID}_direct`;
    const { total } = await list("executionMin=2000&limit=1");
    expect(total).toBe(expected.length + 1);
    expect((await list("executionMin=2000&source=direct")).runs).toMatchObject([
      { id: direct },
    ]);
    expect((await list("executionMin=2001&source=direct")).runs).toEqual([]);
  });

  it("goes with the other filters, and finds no direct run", async () => {
    const byId = new Map(SHOWN.map((run) => [run.id, run]));
    const expected = RUNS.filter(
      (run) =>
        run.status === "success" &&
        run.workflowId === `${ID}_a` &&
        byId.get(run.id)?.latency === "standard"
    ).map((run) => run.id);
    const { ids } = await allPages(
      `startType=standard&status=success&projectId=${ID}`
    );
    expect(ids.toSorted()).toEqual(expected.toSorted());
    expect(await list("startupMin=0&source=direct")).toMatchObject({
      runs: [],
      total: 0,
    });
  });

  it("gives the same pages by number and by cursor", async () => {
    const { ids } = await allPages("startType=standard");
    const pages: string[] = [];
    for (const page of [1, 2, 3]) {
      const { runs } = await list(`startType=standard&limit=33&page=${page}`);
      pages.push(...runs.map((run) => run.id));
    }
    expect(pages).toEqual(ids.slice(0, 99));
  });

  it("answers a page past the newest 2,000 runs with the last allowed one", async () => {
    expect((await list("startType=standard&limit=100&page=21")).page).toBe(20);
    expect((await list("startType=standard&limit=50&page=200")).page).toBe(40);
    expect((await list("limit=100&page=21")).page).toBe(21);
  });

  it("leaves the total uncounted when asked", async () => {
    expect((await list("total=false&limit=1")).total).toBeNull();
    expect(
      (await list("total=false&limit=1&startType=standard")).total
    ).toBeNull();
  });
});

describe("the counts beside the filters", () => {
  const facets = async (query: string) =>
    await (await get(getFacets, `range=24h&${query}`)).json();

  it("counts each latency, whatever the Startup filter chose", async () => {
    const count = (latency: string) =>
      SHOWN.filter((run) => run.latency === latency).length;
    const expected = {
      startTypeCounts: {
        "low-latency": count("low-latency"),
        standard: count("standard"),
        "in-process": count("in-process"),
      },
      lowLatencyMissedCount: SHOWN.filter((run) => run.missed).length,
    };
    expect(await facets("dimension=startup")).toMatchObject(expected);
    expect(
      await facets("dimension=startup&startType=standard&startupMin=15001")
    ).toMatchObject(expected);
    expect((await facets("")).startTypeCounts).toEqual({});
  });

  it("counts statuses, networks, gas and endpoints of the found runs only", async () => {
    const byId = new Map(SHOWN.map((run) => [run.id, run]));
    const found = RUNS.filter((run) => byId.get(run.id)?.missed);
    const counts = await facets(
      "lowLatencyMissed=true&dimension=status&dimension=gas&dimension=network&dimension=rpc&status=success"
    );
    const total = Object.values<number>(counts.statusCounts).reduce(
      (a, b) => a + b,
      0
    );
    expect(total).toBe(found.length);
    const succeeded = found.filter((run) => run.status === "success").length;
    expect(counts.statusCounts.success).toBe(succeeded);
    expect(counts.gasCounts).toMatchObject({ free: succeeded, wallet: 0 });
    expect(counts.networkCounts).toEqual({});
  });
});

describe("the steps of a run", () => {
  it("say which loops can have run their iterations at the same time", async () => {
    const executionId = `${ID}_0000`;
    const step = (nodeId: string, nodeType: string, input: unknown) => ({
      id: `${ID}_${nodeId}`,
      executionId,
      nodeId,
      nodeName: nodeId,
      nodeType,
      status: "success" as const,
      input,
    });
    const parallel = { concurrency: "parallel" };
    await db.insert(workflowExecutionLogs).values([
      step("parallel", "For Each", parallel),
      step("sequential", "For Each", { concurrency: "sequential" }),
      step("limited", "For Each", {
        concurrency: "custom",
        concurrencyLimit: 3,
      }),
      step("other", "action", parallel),
    ]);
    const steps = await getStepLogs(executionId, ID);
    await db
      .delete(workflowExecutionLogs)
      .where(eq(workflowExecutionLogs.executionId, executionId));
    expect(
      Object.fromEntries(steps.map((s) => [s.nodeId, s.canRunAtOnce]))
    ).toEqual({
      parallel: true,
      sequential: false,
      limited: true,
      other: false,
    });
    expect(steps[0]).not.toHaveProperty("input");
  });
});

describe("the indexes of the run times", () => {
  const MANY = `${OTHER}_many_`;
  const settle = () =>
    db.execute(sql`VACUUM (ANALYZE) workflow_executions, workflows`);

  // Enough workflows and runs of another organization that a scan over all is the slow way.
  beforeAll(async () => {
    await db.execute(sql`
      INSERT INTO workflows (id, name, user_id, organization_id, nodes, edges)
      SELECT ${MANY} || n, 'Many', ${ID}, ${OTHER}, '[]', '[]' FROM generate_series(0, 199) n`);
    await db.execute(sql`
      INSERT INTO workflow_executions (id, workflow_id, user_id, status, started_at, completed_at, duration, execution_started_at, start_type)
      SELECT ${MANY} || n, ${MANY} || n % 200, ${ID}, CASE WHEN n % 10 = 0 THEN 'error' ELSE 'success' END, t, t + interval '9 seconds', 900,
             CASE WHEN n % 10 > 0 THEN t + interval '8 seconds' END, 'standard'
        FROM (SELECT n, now()::timestamp - n * interval '4 seconds' AS t FROM generate_series(1, 20000) n) AS made`);
    await settle();
  }, 60_000);
  afterAll(async () => {
    const many = `${MANY}%`;
    await db.execute(
      sql`DELETE FROM workflow_executions WHERE workflow_id LIKE ${many}`
    );
    await db.execute(sql`DELETE FROM workflows WHERE id LIKE ${many}`);
    await settle();
  }, 60_000);

  /** The queries of one request, as they were sent. */
  async function sentQueries(): Promise<SQL[]> {
    const sent: SQL[] = [];
    const transaction = db.transaction.bind(db);
    const spy = vi.spyOn(db, "transaction").mockImplementation((work, config) =>
      transaction((tx) => {
        const execute = tx.execute.bind(tx);
        vi.spyOn(tx, "execute").mockImplementation((query) => {
          sent.push(query as SQL);
          return execute(query);
        });
        return work(tx);
      }, config)
    );
    try {
      const answer = await get(getRunTimesRoute, "metric=startup&range=24h");
      expect(answer.status).toBe(200);
    } finally {
      spy.mockRestore();
    }
    return sent;
  }

  async function planOf(query: SQL): Promise<string> {
    const rows = await db.transaction(async (tx) => {
      // Another connection's open snapshot could otherwise change the kind of scan.
      await tx.execute(sql`SET LOCAL enable_bitmapscan = off`);
      return await tx.execute(sql`EXPLAIN ${query}`);
    });
    return rows.map((row) => Object.values(row)[0]).join("\n");
  }

  it("are used by the graph and by the never started count", async () => {
    const sent = await sentQueries();
    const text = (query: SQL): string => new PgDialect().sqlToQuery(query).sql;
    const groups = sent.filter((q) =>
      text(q).includes("GROUPING SETS ((bucket)")
    );
    const neverStarted = sent.filter((q) =>
      text(q).includes("COUNT(*) AS value")
    );
    expect([groups.length, neverStarted.length]).toEqual([1, 1]);
    // With a column that is not in the index, this would not be index-only.
    expect(await planOf(groups[0])).toContain(
      "Index Only Scan using idx_workflow_executions_started "
    );
    expect(await planOf(neverStarted[0])).toContain(
      "Index Scan using idx_workflow_executions_never_started "
    );
  });
});

describe("run times", () => {
  const ENDED = SHOWN.filter((run) => {
    const row = RUNS.find((r) => r.id === run.id) as Stored;
    return (
      row.executionStartedAt &&
      run.executionMs !== null &&
      !["phantom", "pending", "running", "unconfirmed"].includes(
        row.status as string
      )
    );
  });
  const average = (values: number[]): number =>
    values.reduce((a, b) => a + b, 0) / values.length;

  async function runTimes(query: string): Promise<RunTimesResponse> {
    const response = await get(getRunTimesRoute, query);
    expect(response.status).toBe(200);
    return await response.json();
  }

  // A run whose Startup is not known counts for Execution only.
  const countedBy = (metric: string): Shown[] =>
    metric === "execution"
      ? ENDED
      : ENDED.filter((run) => run.startupMs !== null);

  it.each(["startup", "execution", "total"] as const)(
    "%s equals a direct calculation",
    async (metric) => {
      const answer = await runTimes(`metric=${metric}&range=24h`);
      const value = (run: Shown): number =>
        ({
          startup: run.startupMs as number,
          execution: run.executionMs as number,
          total: (run.startupMs as number) + (run.executionMs as number),
        })[metric];
      const counted = countedBy(metric);
      expect(answer.runCount).toBe(counted.length);
      expect(answer.averageMs).toBeCloseTo(average(counted.map(value)), 3);
      const highest = Math.max(...counted.map(value));
      const newest = counted
        .filter((run) => value(run) === highest)
        .map((run) => RUNS.find((r) => r.id === run.id) as Stored)
        .sort(
          (a, b) =>
            Number(b.startedAt) - Number(a.startedAt) || (a.id < b.id ? 1 : -1)
        )[0];
      expect(answer.slowestRun).toMatchObject({
        executionId: newest.id,
        ms: highest,
        createdAt: (newest.startedAt as Date).toISOString(),
      });
      expect(answer.buckets.reduce((sum, b) => sum + b.runCount, 0)).toBe(
        counted.length
      );
      const empty = answer.buckets.find((bucket) => bucket.runCount === 0);
      expect(empty).toMatchObject({
        averageStartupMs: null,
        averageExecutionMs: null,
        slowestRun: null,
      });
      const alpha = counted.filter(
        (run) => RUNS.find((r) => r.id === run.id)?.workflowId === `${ID}_a`
      );
      const row = answer.slowestWorkflows.find(
        (w) => w.workflowName === "Alpha"
      );
      expect(row?.runCount).toBe(alpha.length);
      expect(row?.averageMs).toBeCloseTo(average(alpha.map(value)), 3);
      expect(row?.averageStartupMs).toBeCloseTo(
        average(alpha.flatMap((run) => run.startupMs ?? [])),
        3
      );
      expect(row?.averageExecutionMs).toBeCloseTo(
        average(alpha.map((run) => run.executionMs as number)),
        3
      );
      const averages = answer.slowestWorkflows.map((w) => w.averageMs);
      expect(averages).toEqual(averages.toSorted((a, b) => b - a));
    }
  );

  it("has the Low latency counts and never started runs for startup only", async () => {
    const started = new Map(RUNS.map((run) => [run.id, run]));
    const counted = countedBy("startup");
    expect(counted.length).toBeLessThan(ENDED.length);
    const could = counted.filter((run) => {
      const row = started.get(run.id) as Stored;
      return (
        row.startType === "standard" &&
        ["not_requested", "not_entitled"].includes(
          row.startFallbackReason ?? ""
        )
      );
    });
    const runner = could.flatMap((run) => {
      const row = {
        ...started.get(run.id),
        blockRunInput: null,
      } as unknown as RunTimesRow;
      return runTimesOf(row, "run").runnerStartMs ?? [];
    });
    const answer = await runTimes("metric=startup&range=24h");
    expect(answer.couldUseLowLatency?.runCount).toBe(could.length);
    expect(answer.couldUseLowLatency?.averageRunnerStartMs).toBeCloseTo(
      average(runner),
      3
    );
    const used = counted.filter((run) => run.latency === "low-latency").length;
    expect(answer.lowLatencyUsedCount).toBe(used);
    expect(answer.lowLatencyRequestedCount).toBe(
      used + counted.filter((run) => run.missed).length
    );
    // Only from the first recorded run on.
    const first = Math.min(
      ...RUNS.filter((run) => run.executionStartedAt).map((run) =>
        Number(run.startedAt)
      )
    );
    expect(answer.recordedSince).toBe(new Date(first).toISOString());
    const never = RUNS.filter((run) => {
      const row = { ...run, blockRunInput: null } as unknown as RunTimesRow;
      return (
        runTimesOf(row, "run").startState === "never_started" &&
        !isRefusedRun(row) &&
        Number(run.startedAt) >= first
      );
    });
    expect(answer.neverStartedCount).toBe(never.length);
    expect(await runTimes("metric=total&range=24h")).not.toHaveProperty(
      "neverStartedCount"
    );
  });

  it("compares with the previous period only once that is complete", async () => {
    const middle = NOW - 10 * 60_000 - 300 * 7001;
    const range = (from: number, to: number) =>
      `range=custom&customStart=${new Date(from).toISOString()}&customEnd=${new Date(to).toISOString()}`;
    const [now, before] = await Promise.all([
      runTimes(`metric=startup&${range(middle, middle + 100 * 7001)}`),
      runTimes(`metric=startup&${range(middle - 100 * 7001, middle)}`),
    ]);
    expect(now.previousAverageMs).toBeCloseTo(before.averageMs as number, 6);
    expect(now).toMatchObject({
      previousAverageStartupMs: before.averageStartupMs,
      previousAverageExecutionMs: before.averageExecutionMs,
    });
    const [first] = now.slowestWorkflows;
    const earlier = before.slowestWorkflows.find(
      (w) => w.workflowId === first?.workflowId
    );
    expect(first).toMatchObject({
      previousAverageMs: earlier?.averageMs,
      previousAverageStartupMs: earlier?.averageStartupMs,
      previousAverageExecutionMs: earlier?.averageExecutionMs,
    });
    // The period before this one has runs, but begins before the first recorded one.
    const oldest = NOW - 10 * 60_000 - 700 * 7001;
    const partly = await runTimes(
      `metric=startup&${range(oldest, oldest + HOUR)}`
    );
    expect(partly.runCount).toBeGreaterThan(0);
    expect(partly.previousAverageMs).toBeNull();
    expect(partly.slowestWorkflows[0]?.previousAverageMs).toBeNull();
  });

  it("gives an empty answer for an unknown project and another organization's", async () => {
    auth.mockResolvedValue({ organizationId: OTHER, authMethod: "session" });
    const foreign = await runTimes(`metric=total&range=24h&projectId=${ID}`);
    expect(foreign).toMatchObject({
      runCount: 0,
      averageMs: null,
      slowestRun: null,
      slowestWorkflows: [],
    });
    const unknown = await runTimes("metric=total&range=24h&projectId=nope");
    expect(unknown).toMatchObject({ runCount: 0, slowestWorkflows: [] });
    expect((await runTimes("metric=total&range=24h")).runCount).toBe(1);
  });

  it("follows the project", async () => {
    const answer = await runTimes(`metric=total&range=24h&projectId=${ID}`);
    expect(answer.slowestWorkflows.map((w) => w.workflowName)).toEqual([
      "Alpha",
    ]);
  });

  it("starts its time steps on the reader's clock", async () => {
    const answer = await runTimes("metric=total&range=24h&tz=Asia%2FKathmandu");
    // Kathmandu is 5:45 ahead of UTC.
    expect(answer.buckets.map((b) => b.timestamp.slice(14, 16))).toEqual(
      answer.buckets.map(() => "15")
    );
    const inBuckets = answer.buckets.reduce((sum, b) => sum + b.runCount, 0);
    expect(inBuckets).toBe(answer.runCount);
  });

  it("has every hour once on the days a clock changes", async () => {
    for (const [from, to] of [
      ["2026-10-03T06:00:00.000Z", "2026-10-04T06:00:00.000Z"],
      ["2026-04-04T06:00:00.000Z", "2026-04-05T06:00:00.000Z"],
    ]) {
      const steps = await bucketSkeleton(
        new Date(from),
        new Date(to),
        HOUR,
        "1 hour",
        "Australia/Sydney"
      );
      expect(new Set(steps).size).toBe(steps.length);
      expect(steps).toEqual(steps.toSorted());
    }
  });

  it("refuses an unknown metric", async () => {
    expect((await get(getRunTimesRoute, "metric=speed")).status).toBe(400);
  });

  it("calculates identical requests at the same moment once", async () => {
    const transaction = vi.spyOn(db, "transaction");
    const query = {
      organizationId: ID,
      metric: "total" as const,
      range: "custom" as const,
      customStart: new Date(NOW - HOUR).toISOString(),
      timeZone: "UTC",
    };
    await Promise.all([getRunTimes(query), getRunTimes(query)]);
    expect(transaction).toHaveBeenCalledTimes(1);
    // A custom range is not kept.
    await getRunTimes(query);
    expect(transaction).toHaveBeenCalledTimes(2);
    await getRunTimes({ ...query, range: "24h", customStart: undefined });
    await getRunTimes({
      ...query,
      range: "24h",
      customStart: undefined,
      timeZone: "utc",
    });
    expect(transaction).toHaveBeenCalledTimes(3);
    transaction.mockRestore();
  });
});

describe("the time limit", () => {
  // A request that needs a second connection waits here until the test ends it.
  it("needs one connection for every count, list and graph", async () => {
    const pool = (db as unknown as { $client: Sql }).$client;
    const held = await Promise.all(
      Array.from({ length: (pool.options.max as number) - 1 }, () =>
        pool.reserve()
      )
    );
    const all = ["startup", "status", "network", "gas", "rpc"]
      .map((dimension) => `dimension=${dimension}`)
      .join("&");
    const requests = (async () => [
      await get(getFacets, `range=24h&${all}`),
      await get(getFacets, `range=24h&${all}&startType=standard`),
      await get(listRuns, "range=24h&startType=standard"),
      await get(getRunTimesRoute, "metric=startup&range=24h"),
    ])();
    const answers = await Promise.race([
      requests,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 8000)),
    ]).finally(() => {
      for (const connection of held) {
        connection.release();
      }
    });
    await requests;
    expect(answers?.map((answer) => answer.status)).toEqual([
      200, 200, 200, 200,
    ]);
    const counts = await answers?.[0]?.json();
    expect(counts.networkCounts).toEqual({ "1": 1 });
    expect(counts.rpcEndpointCounts).toMatchObject({ org: 1 });
  }, 20_000);

  it("counts all queries together, and logs once", async () => {
    const started = performance.now();
    const error = await withTimeLimit(
      "Test",
      async (run) => {
        const nap = () =>
          run((client) => client.execute(sql`SELECT pg_sleep(0.2)`));
        await Promise.all([nap(), nap(), nap(), nap()]);
      },
      500
    ).catch((caught: unknown) => caught);
    expect(performance.now() - started).toBeLessThan(780);
    const response = timeLimitResponse(error);
    expect(response?.status).toBe(503);
    expect(await response?.json()).toEqual({
      error: "This took too long. Choose a shorter range.",
    });
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("stops one query that is too slow by itself", async () => {
    const started = performance.now();
    const error = await withTimeLimit(
      "Test",
      (run) => run((client) => client.execute(sql`SELECT pg_sleep(2)`)),
      500
    ).catch((caught: unknown) => caught);
    expect(performance.now() - started).toBeLessThan(1500);
    expect(timeLimitResponse(error)?.status).toBe(503);
  });

  it("only reads, and leaves other errors alone", async () => {
    const error = await withTimeLimit("Test", (run) =>
      run((client) => client.execute(sql`CREATE TABLE not_allowed (id int)`))
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(timeLimitResponse(error)).toBeNull();
    expect(warn).not.toHaveBeenCalled();
  });
});
