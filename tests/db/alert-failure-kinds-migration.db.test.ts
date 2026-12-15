// Migration 0186 makes System counting opt-in for organizations that exist when it runs: their settings
// rows, and a new row for each organization without one, start with it off; later rows default to on.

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

const DRIZZLE_DIR = path.join(process.cwd(), "drizzle");
const KINDS_TAG = "0186_alert_failure_kinds";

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

function journal(): Journal {
  return JSON.parse(
    readFileSync(path.join(DRIZZLE_DIR, "meta/_journal.json"), "utf8")
  ) as Journal;
}

/** Migrates through the journal entry at `maxIdx`, from a copy of drizzle/ that stops there. */
async function migrateTo(database: string, maxIdx: number): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), "kh-kinds-"));
  try {
    cpSync(DRIZZLE_DIR, dir, { recursive: true });
    const cut = journal();
    cut.entries = cut.entries.filter((entry) => entry.idx <= maxIdx);
    writeFileSync(path.join(dir, "meta/_journal.json"), JSON.stringify(cut));
    await withClient(database, (client) =>
      migrate(drizzle(client), { migrationsFolder: dir })
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function addOrg(client: Client, id: string): Promise<void> {
  await client.query(
    `INSERT INTO "organization" ("id", "name", "slug", "created_at") VALUES ($1, $1, $1, now())`,
    [id]
  );
}

describe.skipIf(skip)("migration 0186 failure kinds backfill", () => {
  const database = `kh_kinds_${process.pid}_${Date.now()}`;
  const admin = new Client({ connectionString: process.env.DATABASE_URL });
  type Row = {
    organization_id: string;
    count_system: boolean;
    count_external: boolean;
    counting_since: Date | null;
  };
  let rows: Row[] = [];

  beforeAll(async () => {
    const kindsIdx = journal().entries.find((e) => e.tag === KINDS_TAG)?.idx;
    // Connected first, so afterAll can always end it.
    await admin.connect();
    if (kindsIdx === undefined) {
      throw new Error(`${KINDS_TAG} is not in the journal`);
    }
    await admin.query(`CREATE DATABASE "${database}"`);
    await migrateTo(database, kindsIdx - 1);
    await withClient(database, async (client) => {
      await addOrg(client, "org_with_row");
      await client.query(
        `INSERT INTO "alert_settings" ("organization_id", "counting_since") VALUES ('org_with_row', now())`
      );
      await addOrg(client, "org_without_row");
    });
    await migrateTo(database, kindsIdx);
    await withClient(database, async (client) => {
      await addOrg(client, "org_after");
      await client.query(
        `INSERT INTO "alert_settings" ("organization_id") VALUES ('org_after')`
      );
      rows = (
        await client.query<Row>(
          `SELECT "organization_id", "count_system", "count_external", "counting_since"
             FROM "alert_settings" ORDER BY "organization_id"`
        )
      ).rows;
    });
  }, 180_000);

  afterAll(async () => {
    await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
    await admin.end();
  });

  const rowOf = (id: string): Row | undefined =>
    rows.find((r) => r.organization_id === id);

  it("turns System off on an existing settings row, and leaves the rest as it was", () => {
    expect(rowOf("org_with_row")).toMatchObject({
      count_system: false,
      count_external: true,
    });
    expect(rowOf("org_with_row")?.counting_since).not.toBeNull();
  });

  it("gives an existing org without a row one with System off and no counting start", () => {
    expect(rowOf("org_without_row")).toMatchObject({
      count_system: false,
      count_external: true,
      counting_since: null,
    });
  });

  it("keeps System on by default for a row added after the migration", () => {
    expect(rowOf("org_after")).toMatchObject({
      count_system: true,
      count_external: true,
    });
  });
});
