// Migrates a scratch database to a chosen journal entry, for tests of one migration's backfill.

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

const DRIZZLE_DIR = path.join(process.cwd(), "drizzle");

type Journal = { entries: { idx: number; tag: string; when: number }[] };

export const skipMigrationTests =
  !process.env.DATABASE_URL || process.env.SKIP_INFRA_TESTS === "true";

export function urlOf(database: string): string {
  const url = new URL(process.env.DATABASE_URL ?? "");
  url.pathname = `/${database}`;
  return url.toString();
}

export async function withClient<T>(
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

/** The journal index of a migration, by its tag. */
export function migrationIdx(tag: string): number {
  const idx = journal().entries.find((e) => e.tag === tag)?.idx;
  if (idx === undefined) {
    throw new Error(`${tag} is not in the journal`);
  }
  return idx;
}

/** Migrates through the journal entry at `maxIdx`, from a copy of drizzle/ that stops there. */
export async function migrateTo(
  database: string,
  maxIdx: number
): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), "kh-migrate-"));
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

export async function addOrg(client: Client, id: string): Promise<void> {
  await client.query(
    `INSERT INTO "organization" ("id", "name", "slug", "created_at") VALUES ($1, $1, $1, now())`,
    [id]
  );
}
