import { type SQL, sql } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import {
  MAX_STORED_OUTPUT_BYTES,
  TRUNCATED_PREVIEW_CHARS,
} from "@/lib/workflow/output-limits";

const KEPT_VALUE_MAX_BYTES = 256;

/**
 * Select a JSONB column with a size guard applied by the database.
 *
 * A value larger than `maxBytes` comes back as the truncated marker instead of
 * the value, so the row never crosses the wire and is never parsed or
 * re-serialised by the app. Use it through `extras` (with the real column
 * excluded from `columns`) or in a `select` list:
 *
 *   extras: { output: boundedJsonb(workflowExecutions.output).as("output") }
 *
 * Postgres evaluates `octet_length(col::text)` on the detoasted value, so the
 * database still reads the large row; it is the app process that is spared.
 */
export function boundedJsonb(
  column: PgColumn,
  maxBytes: number = MAX_STORED_OUTPUT_BYTES
): SQL<unknown> {
  return boundedWith(column, maxBytes, sql.empty());
}

/**
 * The same for a step's output, whose marker keeps the transaction it names.
 * A longer value there is no hash or chain id, and would defeat the limit.
 */
export function boundedStepOutput(column: PgColumn): SQL<unknown> {
  const kept = (key: string): SQL =>
    sql`CASE WHEN octet_length((${column}->${key}::text)::text) <= ${KEPT_VALUE_MAX_BYTES} THEN ${column}->${key}::text END`;
  return boundedWith(
    column,
    MAX_STORED_OUTPUT_BYTES,
    sql` || jsonb_strip_nulls(jsonb_build_object('transactionHash', ${kept("transactionHash")}, 'chainId', ${kept("chainId")}))`
  );
}

function boundedWith(
  column: PgColumn,
  maxBytes: number,
  kept: SQL
): SQL<unknown> {
  return sql`CASE WHEN octet_length(${column}::text) > ${maxBytes} THEN jsonb_build_object('_truncated', true, 'originalSize', octet_length(${column}::text), 'preview', left(${column}::text, ${TRUNCATED_PREVIEW_CHARS}))${kept} ELSE ${column} END`;
}
