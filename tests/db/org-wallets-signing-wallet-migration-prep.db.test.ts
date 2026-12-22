// The db-prep runbook for 0197 on scratch databases: a database at 0196 takes
// the whole file in one transaction (twice), keeps the old app's step logs
// working, then deploys with no table lock and matches a fresh migrate.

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

const LAST_BEFORE = 196;
const DRIZZLE_DIR = path.join(process.cwd(), "drizzle");
const FILE = path.join(DRIZZLE_DIR, "0197_signing_wallet.sql");
const BREAKPOINT = "--> statement-breakpoint";
const TABLES = ["workflow_execution_logs"];
const SCHEMA_SQL = `
  SELECT table_name || ' col ' || column_name || ' ' || data_type || ' ' || coalesce(column_default, '') || ' ' || is_nullable AS v
    FROM information_schema.columns WHERE table_name = ANY($1)
  UNION ALL SELECT tablename || ' idx ' || indexdef FROM pg_indexes WHERE tablename = ANY($1)
  UNION ALL SELECT conrelid::regclass::text || ' con ' || conname || ' ' || pg_get_constraintdef(oid) FROM pg_constraint
    WHERE conrelid::regclass::text = ANY($1)
  ORDER BY 1`;
// Tables the old app uses: a prepped deploy may only read them.
const BUSY_TABLES = [
  "workflow_execution_logs",
  "workflow_executions",
  "workflows",
  "organization_wallets",
  "organization",
  "users",
];

type Journal = { entries: { idx: number; tag: string; when: number }[] };

const skip =
  !process.env.DATABASE_URL || process.env.SKIP_INFRA_TESTS === "true";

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

async function migrateTo(database: string, maxIdx: number): Promise<void> {
  const folder = mkdtempSync(path.join(tmpdir(), "kh-orgw-sw-prep-"));
  try {
    cpSync(DRIZZLE_DIR, folder, { recursive: true });
    const journalPath = path.join(folder, "meta/_journal.json");
    const journal = JSON.parse(readFileSync(journalPath, "utf8")) as Journal;
    journal.entries = journal.entries.filter((entry) => entry.idx <= maxIdx);
    writeFileSync(journalPath, JSON.stringify(journal));
    await withClient(database, (client) =>
      migrate(drizzle(client), { migrationsFolder: folder })
    );
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

async function schemaOf(database: string): Promise<string[]> {
  return await withClient(database, async (client) => {
    const { rows } = await client.query<{ v: string }>(SCHEMA_SQL, [TABLES]);
    return rows.map((row) => row.v);
  });
}

describe.skipIf(skip)("db-prep runbook for 0197", () => {
  const suffix = `${process.pid}_${Date.now()}`;
  const prepped = `kh_orgw_sw_prep_${suffix}`;
  const fresh = `kh_orgw_sw_fresh_${suffix}`;
  const admin = new Client({ connectionString: process.env.DATABASE_URL });
  const file = readFileSync(FILE, "utf8");

  beforeAll(async () => {
    await admin.connect();
    await admin.query(`CREATE DATABASE "${prepped}"`);
    await admin.query(`CREATE DATABASE "${fresh}"`);
    await migrateTo(prepped, LAST_BEFORE);
    await migrateTo(fresh, Number.MAX_SAFE_INTEGER);
    await withClient(prepped, async (client) => {
      await client.query(`
        INSERT INTO users (id, email, email_verified, created_at, updated_at)
          VALUES ('u1', 'u1@x.test', true, now(), now());
        INSERT INTO organization (id, name, slug, created_at) VALUES ('o1', 'o1', 'o1', now());
        INSERT INTO workflows (id, name, user_id, organization_id, nodes, edges, created_at, updated_at)
          VALUES ('wf1', 'wf1', 'u1', 'o1', '[]', '[]', now(), now());
        INSERT INTO workflow_executions (id, workflow_id, user_id, organization_id, status)
          VALUES ('run1', 'wf1', 'u1', 'o1', 'success');
        INSERT INTO workflow_execution_logs (id, execution_id, node_id, node_name, node_type, status)
          VALUES ('log1', 'run1', 'n1', 'Send', 'web3/transfer-funds', 'success');`);
      // The operator run, twice: psql -1 -f sends the file as one transaction.
      for (const _ of [1, 2]) {
        await client.query("BEGIN");
        await client.query(file);
        await client.query("COMMIT");
      }
    });
  }, 180_000);

  afterAll(async () => {
    for (const database of [prepped, fresh]) {
      await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
    }
    await admin.end();
  });

  it("keeps the old app's step logs: inserts without the new column still work", async () => {
    await withClient(prepped, async (client) => {
      await client.query(
        "INSERT INTO workflow_execution_logs (id, execution_id, node_id, node_name, node_type, status) VALUES ('log2', 'run1', 'n2', 'Send', 'web3/transfer-funds', 'running')"
      );
      const { rows } = await client.query(
        "SELECT id, signing_wallet FROM workflow_execution_logs ORDER BY id"
      );
      expect(rows).toEqual([
        { id: "log1", signing_wallet: null },
        { id: "log2", signing_wallet: null },
      ]);
    });
  });

  it("deploys on the prepped database without locking a table the old app uses", async () => {
    const held = await withClient(prepped, async (client) => {
      await client.query("BEGIN");
      for (const statement of file.split(BREAKPOINT)) {
        if (statement.trim()) {
          await client.query(statement);
        }
      }
      const { rows } = await client.query<{ relname: string; mode: string }>(
        `SELECT c.relname, l.mode FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
         WHERE l.pid = pg_backend_pid() AND c.relname = ANY($1)`,
        [BUSY_TABLES]
      );
      await client.query("ROLLBACK");
      return rows;
    });
    for (const { mode } of held) {
      expect(mode).toBe("AccessShareLock");
    }
    await migrateTo(prepped, Number.MAX_SAFE_INTEGER);
  });

  it("ends with the same schema as a fresh migrate", async () => {
    expect(await schemaOf(prepped)).toEqual(await schemaOf(fresh));
  });
});
