import { sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { db } from "@/lib/db";
import { workflowHistory } from "@/lib/db/schema";
import { SENDER_NOT_CHOSEN } from "@/lib/safe/sender-not-chosen";

// The app db handle, or a test's own drizzle handle.
type Executor = Pick<PostgresJsDatabase<Record<string, unknown>>, "execute">;

/**
 * Of `nodeIds`, those whose step held `needs-sender` in one of this workflow's
 * saved versions. Versions come only from checked saves, copies and imports,
 * so a mark found here was left by a copy or an import of this workflow.
 */
export async function stepIdsMarkedInHistory(
  workflowId: string,
  nodeIds: readonly string[],
  executor: Executor = db
): Promise<Set<string>> {
  if (nodeIds.length === 0) {
    return new Set();
  }
  const candidates = sql.join(
    nodeIds.map((id) => sql`(${id}::text)`),
    sql`, `
  );
  const rows = await executor.execute<{ id: string }>(sql`
    SELECT candidate.id
      FROM (VALUES ${candidates}) AS candidate(id)
     WHERE EXISTS (
       SELECT 1
         FROM ${workflowHistory}
        WHERE ${workflowHistory.workflowId} = ${workflowId}
          AND ${workflowHistory.snapshot}->'nodes' @> jsonb_build_array(
                jsonb_build_object(
                  'id', candidate.id,
                  'data', jsonb_build_object(
                    'config', jsonb_build_object('web3Connection', ${SENDER_NOT_CHOSEN}::text)
                  )
                )
              )
     )
  `);
  return new Set(rows.map((row) => row.id));
}
