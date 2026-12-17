import {
  bigint,
  integer,
  jsonb,
  pgTable,
  real,
  text,
  timestamp,
} from "drizzle-orm/pg-core";

// Builder block shares, one row per chain, from the daily builder-coverage job: the latest
// accepted run, the last run and the alert state. Only measured_at and shares leave the server.
export const builderCoverage = pgTable("builder_coverage", {
  chainId: integer("chain_id").primaryKey(),
  // The latest accepted run.
  measuredAt: timestamp("measured_at"),
  fromBlock: bigint("from_block", { mode: "number" }),
  toBlock: bigint("to_block", { mode: "number" }),
  blocksRead: integer("blocks_read"),
  shares: jsonb("shares").$type<Record<string, number>>(),
  coverage: real("coverage"),
  unattributed: integer("unattributed"),
  // Ops only: extraData matches without the builder's fee recipient, and the commonest unknown tags.
  tagOnly: jsonb("tag_only").$type<Record<string, number>>(),
  topUnattributed:
    jsonb("top_unattributed").$type<{ tag: string; count: number }[]>(),
  // The latest run: claimed at last_run_at; running, ok or failed.
  lastRunAt: timestamp("last_run_at").notNull(),
  lastStatus: text("last_status").notNull(),
  lastError: text("last_error"),
  // Alert state: run_state is null until the first run finishes.
  runState: text("run_state"),
  coverageState: text("coverage_state").notNull().default("ok"),
  lowRuns: integer("low_runs").notNull().default(0),
  stateChangedAt: timestamp("state_changed_at"),
  // The first claim, and the last stale-shares alert (at most one a day).
  firstRunAt: timestamp("first_run_at").notNull().defaultNow(),
  staleAlertedAt: timestamp("stale_alerted_at"),
});
