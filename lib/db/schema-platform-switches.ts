import { sql } from "drizzle-orm";
import { boolean, check, pgTable, text, timestamp } from "drizzle-orm/pg-core";

/** The switch names (PLATFORM_SWITCHES in lib/platform-switches.ts); the table refuses others. */
export const PLATFORM_SWITCH_NAMES = [
  "bundle_send",
  "skip_if_running",
  "missed_slot_runs",
  "run_times",
] as const;

// Platform switches operators flip in SQL, read by the app with a short cache.
// A row with off = true turns that feature off; no row means on.
export const platformSwitches = pgTable(
  "platform_switches",
  {
    name: text("name").primaryKey(),
    off: boolean("off").notNull().default(false),
    // Why and by whom, for the audit trail; free text.
    note: text("note"),
    changedBy: text("changed_by"),
    changedAt: timestamp("changed_at").notNull().defaultNow(),
  },
  (table) => [
    check(
      "platform_switches_name_check",
      sql`${table.name} IN (${sql.raw(PLATFORM_SWITCH_NAMES.map((name) => `'${name}'`).join(", "))})`
    ),
  ]
);
