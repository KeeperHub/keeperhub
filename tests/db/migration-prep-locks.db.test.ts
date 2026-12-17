// drizzle runs every pending migration in one transaction, so a lock one file takes is held until the
// last commits. On a prepped database (every object already there, as here) the bundle migrations must
// take no lock on a hot table, or the batch blocks the app and can deadlock with the value cap query.

import "dotenv/config";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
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
const HOT_RE = new RegExp(`"?\\b(${HOT_TABLES.join("|")})\\b"?`);
const DRIZZLE_DIR = path.join(process.cwd(), "drizzle");
const FIRST = 172;
const LAST = 181;
const BREAKPOINT = "--> statement-breakpoint";
const PREP_DIRECTIVE_RE = /^\s*--\s*@requires-db-prep(\s|$)/;
const SQL_COMMENT_RE = /^\s*--.*$/gm;

type Migration = { file: string; statements: string[]; prep: boolean };

function bundleMigrations(): Migration[] {
  return readdirSync(DRIZZLE_DIR)
    .filter((file) => {
      const number = Number(file.slice(0, 4));
      return file.endsWith(".sql") && number >= FIRST && number <= LAST;
    })
    .sort()
    .map((file) => {
      const text = readFileSync(path.join(DRIZZLE_DIR, file), "utf8");
      return {
        file,
        prep: text
          .split("\n")
          .filter((line) => line.trim())
          .slice(0, 5)
          .some((line) => PREP_DIRECTIVE_RE.test(line)),
        statements: text
          .split(BREAKPOINT)
          .map((part) => part.replace(SQL_COMMENT_RE, "").trim())
          .filter(Boolean),
      };
    });
}

const skip =
  !process.env.DATABASE_URL || process.env.SKIP_INFRA_TESTS === "true";

describe.skipIf(skip)("bundle migrations on a prepped database", () => {
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  const migrations = bundleMigrations();

  beforeAll(async () => {
    await client.connect();
  });

  afterAll(async () => {
    await client.end();
  });

  it("reads 0172 to 0181", () => {
    expect(migrations.map((m) => m.file.slice(0, 4))).toEqual(
      Array.from({ length: LAST - FIRST + 1 }, (_, i) => `0${FIRST + i}`)
    );
  });

  it("puts every statement on a hot table in a DO block, in a file marked for db-prep", () => {
    for (const { file, statements, prep } of migrations) {
      for (const statement of statements) {
        if (!HOT_RE.test(statement)) {
          continue;
        }
        expect(statement.startsWith("DO $$"), `${file}: ${statement}`).toBe(
          true
        );
        expect(prep, `${file} needs -- @requires-db-prep`).toBe(true);
      }
    }
  });

  it("takes no lock on a hot table when every object exists", async () => {
    await client.query("BEGIN");
    try {
      for (const { statements } of migrations) {
        for (const statement of statements.filter((s) => s.startsWith("DO"))) {
          await client.query(statement);
        }
      }
      const { rows } = await client.query<{ relname: string; mode: string }>(
        `SELECT c.relname, l.mode FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
         WHERE l.pid = pg_backend_pid() AND c.relname = ANY($1)`,
        [HOT_TABLES]
      );
      expect(rows).toEqual([]);
    } finally {
      await client.query("ROLLBACK");
    }
  });
});
