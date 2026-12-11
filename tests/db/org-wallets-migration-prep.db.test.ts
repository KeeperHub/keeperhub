// The db-prep runbook for 0186, end to end on scratch databases: a database at
// 0185 with wallet rows takes the whole file in one transaction (twice), keeps
// working for the old app, then deploys with no table lock and ends with the
// same organization_wallets schema as a fresh migrate.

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

const LAST_BEFORE = 185;
const DRIZZLE_DIR = path.join(process.cwd(), "drizzle");
const FILE = path.join(DRIZZLE_DIR, "0186_org_wallets_primary_label.sql");
const BREAKPOINT = "--> statement-breakpoint";
const TABLE_SCHEMA_SQL = `
  SELECT 'col ' || column_name || ' ' || data_type || ' ' || coalesce(column_default, '') || ' ' || is_nullable || ' ' || coalesce(generation_expression, '') AS v
    FROM information_schema.columns WHERE table_name = 'organization_wallets'
  UNION ALL SELECT 'idx ' || indexdef FROM pg_indexes WHERE tablename = 'organization_wallets'
  UNION ALL SELECT 'con ' || conname || ' ' || pg_get_constraintdef(oid) FROM pg_constraint
    WHERE conrelid = 'organization_wallets'::regclass
  ORDER BY 1`;
// What a prepped deploy may take: plain reads and the backfill's row locks.
const ALLOWED_LOCKS = {
  organization_wallets: ["AccessShareLock", "RowExclusiveLock"],
  users: ["AccessShareLock", "RowShareLock"],
};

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
  const folder = mkdtempSync(path.join(tmpdir(), "kh-orgw-prep-"));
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

async function tableSchema(database: string): Promise<string[]> {
  return await withClient(database, async (client) => {
    const { rows } = await client.query<{ v: string }>(TABLE_SCHEMA_SQL);
    return rows.map((row) => row.v);
  });
}

describe.skipIf(skip)("db-prep runbook for 0186", () => {
  const suffix = `${process.pid}_${Date.now()}`;
  const prepped = `kh_orgw_prep_${suffix}`;
  const fresh = `kh_orgw_fresh_${suffix}`;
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
          VALUES ('u1', 'u1@x.test', true, now(), now()), ('u2', 'u2@x.test', true, now(), now());
        INSERT INTO organization (id, name, slug, created_at)
          VALUES ('o1', 'o1', 'o1', now()), ('o2', 'o2', 'o2', now());
        INSERT INTO organization_wallets (id, user_id, organization_id, email, wallet_address, turnkey_sub_org_id, turnkey_wallet_id, is_active)
          VALUES ('w1', 'u1', 'o1', 'Ops+Keepers@X.test', '0x01', 's1', 't1', true),
                 ('w0', 'u1', 'o1', 'ops@x.test', '0x09', 's0', 't0', false);
        -- Older names for the cascading key and the one-active index, as a
        -- long-lived database may have.
        ALTER TABLE organization_wallets
          RENAME CONSTRAINT organization_wallets_user_id_users_id_fk TO para_wallets_user_id_users_id_fk;
        ALTER INDEX organization_wallets_org_active_unique RENAME TO para_wallets_org_active_unique;`);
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

  it("backfills existing rows and leaves one set-null key on user_id", async () => {
    await withClient(prepped, async (client) => {
      const wallets = await client.query(
        "SELECT id, created_by_user_id, email_normalized, label, is_primary FROM organization_wallets ORDER BY id"
      );
      expect(wallets.rows).toEqual([
        {
          id: "w0",
          created_by_user_id: "u1",
          email_normalized: "ops@x.test",
          label: "Primary",
          is_primary: true,
        },
        {
          id: "w1",
          created_by_user_id: "u1",
          email_normalized: "ops@x.test",
          label: "Primary",
          is_primary: true,
        },
      ]);
      const keys = await client.query(`
        SELECT c.conname, c.confdeltype FROM pg_constraint c
        JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
        WHERE c.conrelid = 'organization_wallets'::regclass AND c.contype = 'f' AND a.attname = 'user_id'`);
      expect(keys.rows).toEqual([
        {
          conname: "organization_wallets_user_id_users_id_fk",
          confdeltype: "n",
        },
      ]);
    });
  });

  it("keeps the old app working: its inserts are primaries and a second one clashes", async () => {
    await withClient(prepped, async (client) => {
      await client.query(
        "INSERT INTO organization_wallets (id, user_id, organization_id, email, wallet_address, turnkey_sub_org_id, turnkey_wallet_id) VALUES ('w2', 'u2', 'o2', 'b@x.test', '0x02', 's2', 't2')"
      );
      const second = await client
        .query(
          "INSERT INTO organization_wallets (id, user_id, organization_id, email, wallet_address, turnkey_sub_org_id, turnkey_wallet_id) VALUES ('w3', 'u2', 'o2', 'c@x.test', '0x03', 's3', 't3')"
        )
        .then(
          () => null,
          (error: { code?: string; constraint?: string }) => error
        );
      expect(second).toMatchObject({
        code: "23505",
        constraint: "organization_wallets_org_primary_unique",
      });
    });
  });

  it("deploys on the prepped database with no table lock, filling the old app's rows", async () => {
    const held = await withClient(prepped, async (client) => {
      await client.query("BEGIN");
      for (const statement of file.split(BREAKPOINT)) {
        if (statement.trim()) {
          await client.query(statement);
        }
      }
      const { rows } = await client.query<{ relname: string; mode: string }>(
        `SELECT c.relname, l.mode FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
         WHERE l.pid = pg_backend_pid() AND c.relname IN ('organization_wallets', 'users')`
      );
      await client.query("ROLLBACK");
      return rows;
    });
    expect(held.length).toBeGreaterThan(0);
    for (const { relname, mode } of held) {
      expect(ALLOWED_LOCKS[relname as keyof typeof ALLOWED_LOCKS]).toContain(
        mode
      );
    }

    await migrateTo(prepped, Number.MAX_SAFE_INTEGER);
    await withClient(prepped, async (client) => {
      const { rows } = await client.query(
        "SELECT created_by_user_id FROM organization_wallets WHERE id = 'w2'"
      );
      expect(rows).toEqual([{ created_by_user_id: "u2" }]);
    });
  });

  it("ends with the same organization_wallets schema as a fresh migrate", async () => {
    expect(await tableSchema(prepped)).toEqual(await tableSchema(fresh));
  });
});
