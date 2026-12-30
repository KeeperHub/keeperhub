import { sql } from "drizzle-orm";
import {
  bigint,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
} from "drizzle-orm/pg-core";

// One row per one-transaction bundle sent beside a next-block raw send to a
// builder that reports bundle status, read back by the reconciler.
export const builderBundleTraces = pgTable(
  "builder_bundle_traces",
  {
    builder: text("builder").notNull(),
    bundleHash: text("bundle_hash").notNull(),
    chainId: integer("chain_id").notNull(),
    txHash: text("tx_hash").notNull(),
    targetBlock: bigint("target_block", { mode: "number" }).notNull(),
    sentAt: timestamp("sent_at").notNull().defaultNow(),
    // Null until the builder gave a status or the reads ran out.
    checkedAt: timestamp("checked_at"),
    attempts: integer("attempts").notNull().default(0),
    status: text("status"),
    error: text("error"),
  },
  (table) => [
    primaryKey({ columns: [table.builder, table.bundleHash] }),
    index("idx_builder_bundle_traces_pending")
      .on(table.sentAt)
      .where(sql`${table.checkedAt} IS NULL`),
    index("idx_builder_bundle_traces_tx").on(table.txHash),
  ]
);
