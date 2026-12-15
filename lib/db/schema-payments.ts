import { sql } from "drizzle-orm";
import {
  bigint,
  date,
  index,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  varchar,
} from "drizzle-orm/pg-core";
import { organization } from "@/lib/db/schema";
import { generateId } from "@/lib/utils/id";

/**
 * The artifact a payment bought. Populated only for `kind: "calldata"` sales,
 * where the caller pays for unsigned transaction data rather than an
 * execution. Storing it is what makes an idempotent replay honest: the payment
 * hash covers the credential alone, not the request body, so a replay must be
 * answered with the bytes originally sold rather than regenerated from a body
 * that could since have changed.
 */
export type PaymentDeliverable = {
  type: "calldata";
  to: string;
  data: string;
  value: string;
};

/**
 * Workflow Payments table
 *
 * Records payment events for x402 pay-per-call workflow invocations.
 * The paymentHash column enforces idempotency at the DB level -- a duplicate
 * PAYMENT-SIGNATURE header is rejected before a second execution is created.
 *
 * NOTE: No FK to workflows -- the payment record must survive workflow deletion
 * for audit and billing reconciliation purposes.
 */
export const workflowPayments = pgTable(
  "workflow_payments",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => generateId()),
    workflowId: text("workflow_id").notNull(),
    paymentHash: text("payment_hash").notNull(),
    // NULL for calldata-only sales: a paid write workflow returns unsigned
    // calldata and runs no executor, so there is no workflow_executions row
    // to point at.
    executionId: text("execution_id"),
    kind: varchar("kind", { length: 16 }).notNull().default("execution"),
    deliverable: jsonb("deliverable").$type<PaymentDeliverable | null>(),
    amountUsdc: numeric("amount_usdc").notNull(),
    payerAddress: text("payer_address"),
    creatorWalletAddress: text("creator_wallet_address").notNull(),
    settledAt: timestamp("settled_at").notNull().defaultNow(),
    protocol: varchar("protocol", { length: 10 }).notNull().default("x402"),
    chain: text("chain").notNull().default("base"),
  },
  (table) => [
    uniqueIndex("idx_workflow_payments_hash").on(table.paymentHash),
    index("idx_workflow_payments_workflow").on(table.workflowId),
  ]
);

export type WorkflowPayment = typeof workflowPayments.$inferSelect;
export type NewWorkflowPayment = typeof workflowPayments.$inferInsert;

/**
 * Paid Request (x402) daily spend counter.
 *
 * Bounds the web3 paid-request step's total daily drain per organization:
 * without it, a copied or scheduled step could pay just under the 100 USDC
 * per-payment ceiling on every run, indefinitely. The step reserves the
 * quoted amount against this counter before signing (see
 * lib/payments/x402/daily-cap.ts); the reservation becomes final once the
 * authorization is signed, and is released when a run ends without one.
 *
 * Composite PK (organization_id, day_utc) serializes concurrent runs on the
 * row lock, the same shape as agentic_wallet_daily_spend. spent_raw is
 * bigint in the rail's asset raw units, so the counter shares the buyer's
 * units exactly. Rows for past days are never read again (the bucket is
 * always today, UTC); the day index exists so the agentic-wallet sweeper
 * can prune them on the same 2-day retention as its own counter.
 */
export const paidRequestDailySpend = pgTable(
  "paid_request_daily_spend",
  {
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    dayUtc: date("day_utc").notNull(),
    spentRaw: bigint("spent_raw", { mode: "bigint" }).notNull().default(sql`0`),
  },
  (table) => [
    primaryKey({ columns: [table.organizationId, table.dayUtc] }),
    index("idx_paid_request_daily_spend_day").on(table.dayUtc),
  ]
);

export type PaidRequestDailySpend = typeof paidRequestDailySpend.$inferSelect;
export type NewPaidRequestDailySpend =
  typeof paidRequestDailySpend.$inferInsert;
