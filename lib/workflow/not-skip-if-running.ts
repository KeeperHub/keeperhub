import { type SQL, sql } from "drizzle-orm";
import { SOLANA_CHAIN_ID_LIST } from "@/lib/rpc/solana-chains";

// Networks the switch is ignored on, as isSkipIfRunningSupported reads them.
const SOLANA_NETWORK = SOLANA_CHAIN_ID_LIST.flatMap((id) => [
  `@ == ${id}`,
  `@ == "${id}"`,
]).join(" || ");
// On is true or "true", as resolveSwitch and the scheduler's isOn read it.
const SKIP_IF_RUNNING_ON = `$[*] ? (@.data.type == "trigger" && @.data.config.triggerType == "Block" && !exists(@.data.config.network ? (${SOLANA_NETWORK}))) .data.config.skipIfRunning ? (@ == true || @ == "true")`;

/**
 * A reaped run of a skip-if-running Block Trigger stays dead: a newer dispatch
 * may already be running, and starting this one late would overlap it.
 * Built per call: modules that import this file must not need drizzle at load.
 */
export function notSkipIfRunningWorkflow(): SQL {
  return sql`NOT EXISTS (
    SELECT 1 FROM "workflows" AS "w"
    WHERE "w"."id" = "workflow_executions"."workflow_id"
      AND jsonb_path_exists("w"."nodes", ${SKIP_IF_RUNNING_ON}::jsonpath)
  )`;
}
