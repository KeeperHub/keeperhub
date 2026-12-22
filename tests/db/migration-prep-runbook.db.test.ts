// The db-prep runbook for 0172 to 0181, end to end on scratch databases: a database at 0171 that runs the
// prep statements from specs/bundle-sends-operations.md then migrates with no lock on a hot table and ends
// with the same schema as a fresh migrate; a prep index left INVALID fails the migrate.

import "dotenv/config";
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const HOT_TABLES = [
  "chains",
  "pending_transactions",
  "org_value_reservations",
  "payg_payments",
  "wallet_locks",
  "workflow_executions",
];
const LAST_BEFORE_PREP = 171;
// Prep for later @requires-db-prep migrations on hot tables, as their headers give it.
const LATER_PREP = [
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_workflow_executions_triggered_by_user_api_key_id ON workflow_executions USING btree (triggered_by_user_api_key_id) WHERE triggered_by_user_api_key_id IS NOT NULL",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_workflow_executions_triggered_by_org_api_key_id ON workflow_executions USING btree (triggered_by_org_api_key_id) WHERE triggered_by_org_api_key_id IS NOT NULL",
  "SET lock_timeout = '3s'; CREATE TRIGGER queue_alert_check_system_error AFTER INSERT OR UPDATE OF status ON workflow_executions FOR EACH ROW WHEN (NEW.status = 'system_error') EXECUTE FUNCTION public.queue_alert_check(); RESET lock_timeout",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_workflow_executions_workflow_started_counted_v2 ON workflow_executions USING btree (workflow_id, (CASE WHEN status <> 'skipped' THEN started_at END) DESC) WHERE (status <> 'skipped' AND completed_at IS NOT NULL AND deleted_at IS NULL AND (status <> 'error' OR error_category IS DISTINCT FROM 'billing' OR billable))",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_workflow_executions_workflow_started_landed_v2 ON workflow_executions USING btree (workflow_id, (CASE WHEN status <> 'skipped' THEN started_at END) DESC) WHERE (status <> 'skipped' AND completed_at IS NOT NULL AND deleted_at IS NULL AND (status <> 'error' OR error_category IS DISTINCT FROM 'billing' OR billable)) AND status <> 'not_landed'",
  // 0189: the run's wallet columns, nullable with no default.
  'ALTER TABLE "workflow_executions" ADD COLUMN IF NOT EXISTS "wallet_id" text',
  'ALTER TABLE "workflow_executions" ADD COLUMN IF NOT EXISTS "wallet_address" text',
  'ALTER TABLE "workflow_executions" ADD COLUMN IF NOT EXISTS "fallback_wallet_id" text',
  'ALTER TABLE "workflow_executions" ADD COLUMN IF NOT EXISTS "fallback_wallet_address" text',
  'ALTER TABLE "workflow_executions" ADD COLUMN IF NOT EXISTS "wallet_fallback_chain_ids" integer[]',
];
const BREAKPOINT = "--> statement-breakpoint";
const SQL_COMMENT_RE = /^\s*--.*$/gm;
const RUNBOOK = path.join(process.cwd(), "specs/bundle-sends-operations.md");
const DRIZZLE_DIR = path.join(process.cwd(), "drizzle");
const SCHEMA_SQL = `
  SELECT 'col ' || table_name || '.' || column_name || ' ' || data_type || ' ' || coalesce(column_default, '') || ' ' || is_nullable AS v
    FROM information_schema.columns WHERE table_schema = 'public'
  UNION ALL SELECT 'idx ' || indexdef FROM pg_indexes WHERE schemaname = 'public'
  UNION ALL SELECT 'trg ' || pg_get_triggerdef(oid) FROM pg_trigger WHERE NOT tgisinternal
  UNION ALL SELECT 'con ' || conname || ' ' || pg_get_constraintdef(oid) FROM pg_constraint WHERE connamespace = 'public'::regnamespace
  ORDER BY 1`;

type Journal = { entries: { idx: number; tag: string; when: number }[] };

const skip =
  !process.env.DATABASE_URL || process.env.SKIP_INFRA_TESTS === "true";

/** The runbook's first sql block in Migrations. */
function prepBlock(): string {
  const text = readFileSync(RUNBOOK, "utf8");
  const section = text.slice(text.indexOf("## Migrations"));
  const start = section.indexOf("```sql") + "```sql".length;
  return section.slice(start, section.indexOf("```", start));
}

/** The prep lines, each one query as an operator sends it; the checks after them are left out. */
function prepLines(): string[] {
  const block = prepBlock();
  return block
    .slice(0, block.indexOf("-- Lists every INVALID index"))
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("--"));
}

/** The definitions check and its expected output (the text block after the sql one). */
function definitionsCheck(): { query: string; expected: string[] } {
  const block = prepBlock();
  const query = block.slice(block.indexOf("SELECT 'index' AS kind"));
  const text = readFileSync(RUNBOOK, "utf8");
  const section = text.slice(text.indexOf("## Migrations"));
  const start = section.indexOf("```text") + "```text".length;
  const expected = section
    .slice(start, section.indexOf("```", start))
    .split("\n")
    .filter((line) => line.trim() !== "");
  return { query, expected };
}

function urlOf(database: string): string {
  const url = new URL(process.env.DATABASE_URL ?? "");
  url.pathname = `/${database}`;
  return url.toString();
}

async function withClient<T>(
  database: string,
  work: (client: Client) => Promise<T>
): Promise<T> {
  const client = new Client({ connectionString: urlOf(database) });
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

/** A copy of drizzle/ whose journal stops at `maxIdx`. */
function migrationsUpTo(maxIdx: number): string {
  const dir = mkdtempSync(path.join(tmpdir(), "kh-prep-"));
  cpSync(DRIZZLE_DIR, dir, { recursive: true });
  const journalPath = path.join(dir, "meta/_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as Journal;
  journal.entries = journal.entries.filter((entry) => entry.idx <= maxIdx);
  writeFileSync(journalPath, JSON.stringify(journal));
  return dir;
}

async function migrateTo(database: string, maxIdx: number): Promise<void> {
  const folder = migrationsUpTo(maxIdx);
  try {
    await withClient(database, (client) =>
      migrate(drizzle(client), { migrationsFolder: folder })
    );
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** The statements of every file after 0171, in order. */
function pendingStatements(): string[] {
  const journal = JSON.parse(
    readFileSync(path.join(DRIZZLE_DIR, "meta/_journal.json"), "utf8")
  ) as Journal;
  return journal.entries
    .filter((entry) => entry.idx > LAST_BEFORE_PREP)
    .flatMap((entry) =>
      readFileSync(path.join(DRIZZLE_DIR, `${entry.tag}.sql`), "utf8")
        .split(BREAKPOINT)
        .map((part) => part.replace(SQL_COMMENT_RE, "").trim())
        .filter(Boolean)
    );
}

describe.skipIf(skip)("db-prep runbook for 0172 to 0181", () => {
  const suffix = `${process.pid}_${Date.now()}`;
  const prepped = `kh_prep_${suffix}`;
  const invalid = `kh_prep_invalid_${suffix}`;
  const fresh = `kh_prep_fresh_${suffix}`;
  const admin = new Client({ connectionString: process.env.DATABASE_URL });
  // The session's timeouts after each CONCURRENTLY line, and after the block.
  const concurrentTimeouts: string[] = [];
  let afterBlock = "";

  beforeAll(async () => {
    await admin.connect();
    await admin.query(`CREATE DATABASE "${prepped}"`);
    await admin.query(`CREATE DATABASE "${fresh}"`);
    await migrateTo(prepped, LAST_BEFORE_PREP);
    await migrateTo(fresh, Number.MAX_SAFE_INTEGER);
    // A role or database default timeout, as some operators have: the CONCURRENTLY lines must not inherit it.
    await admin.query(
      `ALTER DATABASE "${prepped}" SET statement_timeout = '7s'`
    );
    await admin.query(`ALTER DATABASE "${prepped}" SET lock_timeout = '7s'`);
    // One session, each line sent as one query, as psql -f sends it.
    await withClient(prepped, async (client) => {
      for (const line of prepLines()) {
        await client.query(line);
        if (line.includes(" CONCURRENTLY ")) {
          const { rows } = await client.query<{ s: string; l: string }>(
            "SELECT current_setting('statement_timeout') AS s, current_setting('lock_timeout') AS l"
          );
          concurrentTimeouts.push(`${rows[0].s}/${rows[0].l}`);
        }
      }
      const { rows } = await client.query<{ s: string; l: string }>(
        "SELECT current_setting('statement_timeout') AS s, current_setting('lock_timeout') AS l"
      );
      afterBlock = `${rows[0].s}/${rows[0].l}`;
      await client.query("SET lock_timeout = 0");
      await client.query("SET statement_timeout = 0");
      for (const line of LATER_PREP) {
        await client.query(line);
      }
    });
    await admin.query(`CREATE DATABASE "${invalid}" TEMPLATE "${prepped}"`);
  }, 180_000);

  afterAll(async () => {
    for (const database of [prepped, invalid, fresh]) {
      await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
    }
    await admin.end();
  });

  it("reads the 19 prep lines from the runbook", () => {
    expect(prepLines()).toHaveLength(19);
  });

  it("runs every CONCURRENTLY line with no lock or statement timeout, and resets both after the block", () => {
    expect(concurrentTimeouts).toEqual(new Array(6).fill("0/0"));
    expect(afterBlock).toBe("7s/7s");
  });

  it("on a prepped database the batch takes no lock on a hot table, and the migrate ends like a fresh one", async () => {
    await withClient(prepped, async (client) => {
      await client.query("BEGIN");
      try {
        for (const statement of pendingStatements()) {
          await client.query(statement);
        }
        const { rows } = await client.query<{ relname: string }>(
          `SELECT c.relname FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
           WHERE l.pid = pg_backend_pid() AND c.relname = ANY($1)`,
          [HOT_TABLES]
        );
        expect(rows).toEqual([]);
      } finally {
        await client.query("ROLLBACK");
      }
    });
    await migrateTo(prepped, Number.MAX_SAFE_INTEGER);
    const schemaOf = async (database: string) =>
      await withClient(database, async (client) =>
        (await client.query<{ v: string }>(SCHEMA_SQL)).rows.map((r) => r.v)
      );
    expect(await schemaOf(prepped)).toEqual(await schemaOf(fresh));
  }, 120_000);

  it("the runbook's definitions check prints its expected output, one line per row", async () => {
    const { query, expected } = definitionsCheck();
    const rows = await withClient(prepped, async (client) =>
      (
        await client.query<{
          kind: string;
          name: string;
          definition: string;
          ok: string;
        }>(query)
      ).rows.map((r) => [r.kind, r.name, r.definition, r.ok].join(" | "))
    );
    expect(rows).toEqual(expected);
  });

  it("a prep index left INVALID fails the migrate and names it", async () => {
    await withClient(invalid, (client) =>
      client.query(
        "UPDATE pg_index SET indisvalid = false WHERE indexrelid = 'idx_payg_payments_status_created'::regclass"
      )
    );
    const failure = await migrateTo(invalid, Number.MAX_SAFE_INTEGER).then(
      () => undefined,
      (error: unknown) => error as Error & { cause?: { message?: string } }
    );
    // Postgres's own message (the cause), not the query text that quotes it.
    expect(failure?.cause?.message ?? failure?.message).toBe(
      "idx_payg_payments_status_created is INVALID: DROP INDEX CONCURRENTLY it, then create it again"
    );
  }, 120_000);
});
