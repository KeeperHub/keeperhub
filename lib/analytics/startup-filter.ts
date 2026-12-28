import "server-only";

import { type SQL, sql } from "drizzle-orm";
import { workflowExecutions } from "@/lib/db/schema";
import {
  lowLatencyMissedSql,
  neverStartedSql,
  neverStartedStartupMs,
  settingLatencySql,
  startedSql,
  startedStartupMs,
  waitingSql,
  waitingStartupMs,
} from "@/lib/workflow/startup-times-sql";
import type { RunQueryFilters } from "./types";

/** The three kinds of run with a Startup, each with an index of its own. */
type StartupArm = {
  state: SQL;
  startupMs: SQL;
  latency: SQL;
  /** Runs that asked for Low latency and got Standard latency. */
  missed: SQL;
};

function startupArms(now: Date): [StartupArm, ...StartupArm[]] {
  const notStarted = { latency: settingLatencySql, missed: sql`false` };
  return [
    {
      state: startedSql,
      startupMs: startedStartupMs,
      latency: sql`${workflowExecutions.startType}`,
      missed: lowLatencyMissedSql,
    },
    {
      state: neverStartedSql,
      startupMs: neverStartedStartupMs,
      ...notStarted,
    },
    { state: waitingSql, startupMs: waitingStartupMs(now), ...notStarted },
  ];
}

function latencyCondition(
  arm: StartupArm,
  { startTypes = [], lowLatencyMissed }: RunQueryFilters
): SQL[] {
  const choices = startTypes.map((type) => sql`${arm.latency} = ${type}`);
  if (lowLatencyMissed) {
    choices.push(arm.missed);
  }
  return choices.length > 0 ? [sql`(${sql.join(choices, sql` OR `)})`] : [];
}

/** One condition per arm: the runs the Startup filter finds, by what their column shows. */
export function startupFilterArms(filters: RunQueryFilters, now: Date): SQL[] {
  const { startupMinMs, startupMaxMs } = filters;
  return startupArms(now).map((arm) => {
    const conditions = [arm.state, ...latencyCondition(arm, filters)];
    if (startupMinMs !== undefined) {
      conditions.push(sql`${arm.startupMs} >= ${startupMinMs}`);
    }
    if (startupMaxMs !== undefined) {
      conditions.push(sql`${arm.startupMs} < ${startupMaxMs}`);
    }
    return sql.join(conditions, sql` AND `);
  });
}

/** The latency of every run with a Startup, as rows of `latency` and `missed`. */
export function startupLatencyRows(scope: SQL, now: Date): SQL {
  return sql.join(
    startupArms(now).map(
      (arm) =>
        sql`SELECT ${arm.latency} AS latency, ${arm.missed} AS missed FROM ${workflowExecutions} WHERE ${scope} AND ${arm.state}`
    ),
    sql` UNION ALL `
  );
}
