/**
 * Fills a local test database with runs and measures what the run-times
 * indexes (drizzle/0198_run_times_indexes.sql) give and cost.
 * `writes` needs a copy of the database, named with _without at the end.
 *
 *   DATABASE_URL=postgresql://.../keeperhub_test_perf pnpm tsx scripts/runtime/run-times-measure.ts seed 500000
 *   DATABASE_URL=... pnpm tsx scripts/runtime/run-times-measure.ts writes [wait]
 *
 * `seed` adds that many runs of one organization over 30 days, and as many of
 * another one. One in ten is from before the start times were stored.
 */
import postgres from "postgres";
import { assertLocalDb } from "../lib/local-db";

function assertLocalTestDb(databaseUrl: string): void {
  assertLocalDb(databaseUrl, "run-times-measure");
  // The driver reads these parts in its own way, so the checks could see another database.
  if (databaseUrl.includes("?") || databaseUrl.split("@").length > 2) {
    throw new Error("Refusing a DATABASE_URL with parameters or a second @");
  }
  const name = new URL(databaseUrl).pathname.slice(1);
  if (!name.startsWith("keeperhub_test")) {
    throw new Error(`Refusing to run against database "${name}"`);
  }
}

const url = process.env.DATABASE_URL ?? "";
assertLocalTestDb(url);
const connect = (to: string) =>
  postgres(to, { max: 1, onnotice: () => undefined });
type Client = ReturnType<typeof connect>;
const db = connect(url);

const PREFIX = "perf_run_times";
const WORKFLOWS = 300;
const ROUNDS = 12;
const WARM_ROUNDS = 2;
const RUNS_PER_ROUND = 400;
const STEPS = 20;

const INDEXES = {
  idx_workflow_executions_started:
    "(workflow_id, started_at DESC) INCLUDE (id, status, error_type, duration, completed_at, source_at, picked_up_at, execution_started_at, start_type, start_fallback_reason, trigger_source, triggered_by_credential_type) WHERE deleted_at IS NULL AND execution_started_at IS NOT NULL",
  idx_workflow_executions_never_started:
    "(workflow_id, started_at DESC) WHERE deleted_at IS NULL AND execution_started_at IS NULL AND status IN ('error', 'system_error', 'cancelled')",
};

async function seed(count: number): Promise<void> {
  await db`INSERT INTO users (id, email, created_at, updated_at) VALUES (${PREFIX}, ${`${PREFIX}@x.test`}, now(), now()) ON CONFLICT DO NOTHING`;
  for (const org of ["large", "other"]) {
    const id = `${PREFIX}_${org}`;
    await db`INSERT INTO organization (id, name, slug, created_at) VALUES (${id}, ${id}, ${id}, now()) ON CONFLICT DO NOTHING`;
    await db`INSERT INTO workflows (id, name, user_id, organization_id, nodes, edges)
      SELECT ${id} || '_' || n, 'Workflow ' || n, ${PREFIX}, ${id}, '[]', '[]' FROM generate_series(1, ${WORKFLOWS}) n ON CONFLICT DO NOTHING`;
    await db`INSERT INTO workflow_executions (id, workflow_id, user_id, status, input, started_at, completed_at, duration, current_node_id, completed_steps,
        trigger_source, source_at, picked_up_at, execution_started_at, start_type, start_fallback_reason, low_latency_setting)
      SELECT gen_random_uuid()::text, ${id} || '_' || (1 + n % ${WORKFLOWS}), ${PREFIX}, status, jsonb_build_object('padding', repeat('x', 400)), t,
        CASE WHEN status <> 'pending' THEN t + interval '14 seconds' END, CASE WHEN has_start THEN 2000 END,
        CASE WHEN has_start THEN 'node' END, CASE WHEN has_start THEN '3' ELSE '0' END, 'schedule',
        CASE WHEN stored THEN t - interval '2 seconds' END, CASE WHEN stored THEN t + interval '1 second' END,
        CASE WHEN stored AND has_start THEN t + interval '11 seconds' + (n % 40) * interval '1 second' END,
        CASE WHEN stored AND has_start THEN CASE WHEN n % 5 = 0 THEN 'low-latency' ELSE 'standard' END END,
        CASE WHEN stored AND has_start AND n % 5 <> 0 THEN CASE WHEN n % 7 = 0 THEN 'none_free' ELSE 'not_requested' END END, n % 5 = 0
      FROM (SELECT n, now()::timestamp - (n::float8 / ${count}) * interval '30 days' AS t, n < ${count} * 0.9 AS stored, n % 50 <> 0 AS has_start,
              CASE WHEN n < 200 AND n % 50 = 0 THEN 'pending' WHEN n % 50 = 0 THEN 'system_error' WHEN n % 20 = 0 THEN 'error' ELSE 'success' END AS status
            FROM generate_series(1, ${count}::int) n) AS made`;
  }
  await db.unsafe("VACUUM (ANALYZE, PARALLEL 0) workflow_executions");
  await db.unsafe("ANALYZE workflows");
}

async function setIndexes(client: Client, present: boolean): Promise<void> {
  for (const [name, definition] of Object.entries(INDEXES)) {
    await client.unsafe(
      present
        ? `CREATE INDEX IF NOT EXISTS ${name} ON workflow_executions USING btree ${definition}`
        : `DROP INDEX IF EXISTS ${name}`
    );
  }
}

async function hotUpdates(client: Client): Promise<number> {
  await client`SELECT pg_stat_force_next_flush()`;
  const [row] =
    await client`SELECT n_tup_hot_upd AS hot FROM pg_stat_user_tables WHERE relname = 'workflow_executions'`;
  return Number(row?.hot);
}

function median(values: number[]): number {
  return (
    values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)] ??
    Number.NaN
  );
}

type Round = {
  start: number;
  finish: number;
  /** Bytes written to the log per update. */
  startWal: number;
  finishWal: number;
  hotSteps: number;
};

async function walBytes(client: Client): Promise<number> {
  const [row] =
    await client`SELECT pg_wal_lsn_diff(pg_current_wal_insert_lsn(), '0/0') AS bytes`;
  return Number(row?.bytes);
}

/** Microseconds of a run's two writes, as the median over new runs. */
async function round(client: Client, name: string): Promise<Round> {
  const ids = Array.from(
    { length: RUNS_PER_ROUND },
    (_, i) => `${PREFIX}_${name}_${i}`
  );
  const workflow = `${PREFIX}_large_`;
  await client`INSERT INTO workflow_executions (id, workflow_id, user_id, status, input)
    SELECT id, ${workflow} || (1 + n % ${WORKFLOWS}), ${PREFIX}, 'pending', '{}' FROM unnest(${ids}::text[]) WITH ORDINALITY AS made(id, n)`;
  const timed = async (write: (id: string) => Promise<unknown>) => {
    const times: number[] = [];
    const wal = await walBytes(client);
    for (const id of ids) {
      const from = performance.now();
      await write(id);
      times.push((performance.now() - from) * 1000);
    }
    return {
      us: median(times),
      wal: ((await walBytes(client)) - wal) / ids.length,
    };
  };
  const start = await timed(
    (id) =>
      client`UPDATE workflow_executions SET status = 'running', source_at = now(), picked_up_at = now(), execution_started_at = now(), start_type = 'standard', start_fallback_reason = 'not_requested' WHERE id = ${id}`
  );
  const before = await hotUpdates(client);
  const [stepped] = ids;
  for (let step = 0; step < STEPS; step++) {
    await client`UPDATE workflow_executions SET current_node_id = ${`node_${step}`}, completed_steps = ${String(step)} WHERE id = ${stepped ?? ""}`;
  }
  const hotSteps = (await hotUpdates(client)) - before;
  const finish = await timed(
    (id) =>
      client`UPDATE workflow_executions SET status = 'success', completed_at = now(), duration = '900' WHERE id = ${id}`
  );
  await client`DELETE FROM workflow_executions WHERE id = ANY(${ids})`;
  return {
    start: start.us,
    finish: finish.us,
    startWal: start.wal,
    finishWal: finish.wal,
    hotSteps,
  };
}

/**
 * The same writes on this database and on a copy of it without the indexes, in
 * turns, so a slow moment of the machine hits both.
 */
async function writes(): Promise<void> {
  // Off, a commit does not wait for the disk, so a percentage is of the work alone.
  const commit = process.argv[3] === "wait" ? "on" : "off";
  const name = new URL(url).pathname.slice(1);
  const copyUrl = new URL(url);
  copyUrl.pathname = `/${name}_without`;
  assertLocalTestDb(copyUrl.href);
  const copy = connect(copyUrl.href);
  await setIndexes(db, true);
  await setIndexes(copy, false);
  const sides = { without: copy, with: db };
  const results: Record<keyof typeof sides, Round[]> = { without: [], with: [] };
  for (const client of Object.values(sides)) {
    await client.unsafe(`SET synchronous_commit = ${commit}`);
    await client`CHECKPOINT`;
  }
  for (let i = 0; i < WARM_ROUNDS + ROUNDS; i++) {
    const order: (keyof typeof sides)[] =
      i % 2 === 0 ? ["without", "with"] : ["with", "without"];
    for (const side of order) {
      const result = await round(sides[side], `${side}${i}`);
      if (i >= WARM_ROUNDS) {
        results[side].push(result);
      }
    }
  }
  for (const key of ["start", "finish", "startWal", "finishWal"] as const) {
    const old = median(results.without.map((r) => r[key]));
    const now = median(results.with.map((r) => r[key]));
    const unit = key.endsWith("Wal") ? "bytes" : "us";
    const each = (side: keyof typeof sides) =>
      results[side].map((r) => r[key].toFixed(0)).join(" ");
    console.log(
      `${key}: ${old.toFixed(0)} ${unit} without, ${now.toFixed(0)} with (${((now / old - 1) * 100).toFixed(1)}%)   ${each("without")} | ${each("with")}`
    );
  }
  const hot = (side: keyof typeof sides) => results[side].map((r) => r.hotSteps);
  console.log(
    `HOT updates of ${STEPS} steps: ${hot("without")} without, ${hot("with")} with`
  );
  await copy.end();
}

async function main(): Promise<void> {
  const [, , command, count] = process.argv;
  if (command === "seed") {
    await seed(Number(count ?? 500_000));
  } else if (command === "writes") {
    await writes();
  } else {
    throw new Error("Usage: run-times-measure.ts seed [runs] | writes");
  }
  await db.end();
}

main();
