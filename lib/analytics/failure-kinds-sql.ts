import { type SQL, type SQLWrapper, sql } from "drizzle-orm";
import { FAILURE_KINDS, type FailureKindEntry } from "./failure-kinds";

/** The workflow_executions columns a kind is read from. */
export type KindColumns = Record<"status" | "errorType", SQLWrapper>;

/** failureKindOf in SQL: true for the rows of `kind`, never NULL. */
export function failureKindSql(kind: FailureKindEntry, runs: KindColumns): SQL {
  const inStatuses = sql`${runs.status} IN (${sql.join(
    kind.statuses.map((status) => sql`${status}`),
    sql`, `
  )})`;
  if (kind.errorType !== null) {
    return sql`(${inStatuses} AND ${runs.errorType} IS NOT DISTINCT FROM ${kind.errorType})`;
  }
  // The rest of its statuses: rows no kind with an error_type claims.
  const claimed = FAILURE_KINDS.filter(
    (other) =>
      other.errorType !== null &&
      other.statuses.some((s) =>
        (kind.statuses as readonly string[]).includes(s)
      )
  );
  const unclaimed = claimed.map(
    (other) =>
      sql`(${runs.status} NOT IN (${sql.join(
        other.statuses.map((status) => sql`${status}`),
        sql`, `
      )}) OR ${runs.errorType} IS DISTINCT FROM ${other.errorType})`
  );
  return sql`(${sql.join([inStatuses, ...unclaimed], sql` AND `)})`;
}

/** A row's kind as its Analytics status, or NULL when it did not fail. */
export function failureStatusSql(runs: KindColumns): SQL {
  return sql`CASE ${sql.join(
    FAILURE_KINDS.map(
      (kind) => sql`WHEN ${failureKindSql(kind, runs)} THEN ${kind.status}`
    ),
    sql` `
  )} END`;
}
