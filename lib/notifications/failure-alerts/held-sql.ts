import type { SQL } from "drizzle-orm";
import { sql } from "drizzle-orm";
import { workflowFailureIncidents } from "@/lib/db/schema";

/** isHeld for queries that pick incidents to close. A function, so the table is read when a query is built, not on import. */
export function heldSql(): SQL {
  return sql`(${workflowFailureIncidents.workflowDisabledAt} IS NOT NULL
  AND (${workflowFailureIncidents.workflowReenabledAt} IS NULL
    OR ${workflowFailureIncidents.workflowReenabledAt} < ${workflowFailureIncidents.workflowDisabledAt}))`;
}
