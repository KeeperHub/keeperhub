import "dotenv/config";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  failureKindOf,
  isPlatformSideRun,
} from "../../../lib/analytics/failure-kinds";
import {
  failureStatusSql,
  platformSideSql,
} from "../../../lib/analytics/failure-kinds-sql";
import { ExecutionErrorType } from "../../../lib/errors/execution-error-type";
import { WORKFLOW_EXECUTION_STATUSES } from "../../../lib/errors/execution-status";

const SKIP =
  !process.env.DATABASE_URL || process.env.SKIP_INFRA_TESTS === "true";

const ERROR_TYPES = [...Object.values(ExecutionErrorType), "unknown", null];
const PAIRS = WORKFLOW_EXECUTION_STATUSES.flatMap((status) =>
  ERROR_TYPES.map((errorType) => ({ status, errorType }))
);

// The SQL and JS readings of a run's kind must agree on every row.
describe.skipIf(SKIP)("failure kinds in SQL", () => {
  let client: ReturnType<typeof postgres>;
  let db: ReturnType<typeof drizzle>;

  beforeAll(() => {
    client = postgres(process.env.DATABASE_URL ?? "");
    db = drizzle(client);
  });

  afterAll(async () => {
    await client.end();
  });

  it("gives each status and error type the kind failureKindOf gives", async () => {
    const runs = {
      status: sql.raw("runs.status"),
      errorType: sql.raw("runs.error_type"),
    };
    const rows = sql.join(
      PAIRS.map((p) => sql`(${p.status}::text, ${p.errorType}::text)`),
      sql`, `
    );
    const result = await db.execute<{
      status: string;
      error_type: string | null;
      kind: string | null;
      platform_side: boolean;
    }>(sql`SELECT runs.status, runs.error_type,
        ${failureStatusSql(runs)} AS kind,
        ${platformSideSql(runs)} AS platform_side
      FROM (VALUES ${rows}) AS runs(status, error_type)`);

    expect(result).toHaveLength(PAIRS.length);
    for (const row of result) {
      expect({ ...row }).toEqual({
        status: row.status,
        error_type: row.error_type,
        kind: failureKindOf(row.status, row.error_type)?.status ?? null,
        platform_side: isPlatformSideRun(row.status, row.error_type),
      });
    }
  });
});
