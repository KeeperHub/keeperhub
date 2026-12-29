import "server-only";

import { and, eq, inArray, isNull, or } from "drizzle-orm";
import { hasLiveSubscription } from "@/lib/billing/constants";
import {
  addMonthsUtc,
  monthStartUtc,
} from "@/lib/billing/execution-usage-periods";
import { isBillingEnabled } from "@/lib/billing/feature-flag";
import {
  PAYG_PAYMENT_STATUS,
  type PaygPaymentStatus,
} from "@/lib/billing/payg/constants";
import { db } from "@/lib/db";
import {
  executionDebt,
  executionUsagePeriods,
  organizationSubscriptions,
  overageBillingRecords,
  paygPayments,
} from "@/lib/db/schema";
import { shorterKeptMs } from "@/lib/org/delete-settings";
import { DAY_MS } from "@/lib/utils/duration";

// The job that counts a closed month runs twice a day; this leaves it retries.
const COUNTED_WITHIN_MS = 2 * DAY_MS;

export type OpenBill =
  | "month not counted yet"
  | "paid period not over yet"
  | "last period not counted yet"
  | "subscription still open"
  | "extra usage not charged yet"
  | "debt not paid"
  | "payment not settled"
  | "credit owed";

/** Whether the usage of the paid period that began then was written down. */
async function isCounted(
  organizationId: string,
  periodStart: Date
): Promise<boolean> {
  const [usage] = await db
    .select({ id: executionUsagePeriods.id })
    .from(executionUsagePeriods)
    .where(
      and(
        eq(executionUsagePeriods.organizationId, organizationId),
        eq(executionUsagePeriods.periodStart, periodStart)
      )
    )
    .limit(1);
  if (usage) {
    return true;
  }
  const [charge] = await db
    .select({ id: overageBillingRecords.id })
    .from(overageBillingRecords)
    .where(
      and(
        eq(overageBillingRecords.organizationId, organizationId),
        eq(overageBillingRecords.periodStart, periodStart)
      )
    )
    .limit(1);
  return charge !== undefined;
}

/**
 * Why the runs of a deleted organization are still needed for a bill, or null.
 * Usage is counted from them, so nothing may be erased before that.
 */
export async function findOpenBill(
  organizationId: string,
  deletedAt: Date,
  now: Date
): Promise<OpenBill | null> {
  // A test environment does not keep it until the end of the month.
  const monthEnd = addMonthsUtc(monthStartUtc(deletedAt), 1);
  if (
    shorterKeptMs() === null &&
    now.getTime() < monthEnd.getTime() + COUNTED_WITHIN_MS
  ) {
    return "month not counted yet";
  }
  if (await hasPayment(organizationId, PAYG_PAYMENT_STATUS.pending)) {
    return "payment not settled";
  }
  const bill = isBillingEnabled()
    ? await openPlanBill(organizationId, deletedAt, now)
    : null;
  if (bill) {
    return bill;
  }
  // Last: it is closed as soon as nothing else is open.
  return (await hasPayment(organizationId, PAYG_PAYMENT_STATUS.refundDue))
    ? "credit owed"
    : null;
}

async function hasPayment(
  organizationId: string,
  status: PaygPaymentStatus
): Promise<boolean> {
  const rows = await db
    .select({ id: paygPayments.id })
    .from(paygPayments)
    .where(
      and(
        eq(paygPayments.organizationId, organizationId),
        eq(paygPayments.status, status)
      )
    )
    .limit(1);
  return rows.length > 0;
}

async function openPlanBill(
  organizationId: string,
  deletedAt: Date,
  now: Date
): Promise<OpenBill | null> {
  const [subscription] = await db
    .select({
      providerSubscriptionId: organizationSubscriptions.providerSubscriptionId,
      status: organizationSubscriptions.status,
      periodStart: organizationSubscriptions.currentPeriodStart,
      periodEnd: organizationSubscriptions.currentPeriodEnd,
    })
    .from(organizationSubscriptions)
    .where(eq(organizationSubscriptions.organizationId, organizationId))
    .limit(1);
  if (hasLiveSubscription(subscription)) {
    return subscription?.periodEnd && subscription.periodEnd > now
      ? "paid period not over yet"
      : "subscription still open";
  }
  if (
    subscription?.periodStart &&
    subscription.periodEnd &&
    subscription.periodEnd > deletedAt &&
    !(await isCounted(organizationId, subscription.periodStart))
  ) {
    return "last period not counted yet";
  }
  const [charge] = await db
    .select({ id: overageBillingRecords.id })
    .from(overageBillingRecords)
    .where(
      and(
        eq(overageBillingRecords.organizationId, organizationId),
        or(
          inArray(overageBillingRecords.status, ["pending", "failed"]),
          // Charged, but on no invoice that was paid yet.
          and(
            eq(overageBillingRecords.status, "billed"),
            isNull(overageBillingRecords.providerInvoiceId)
          )
        )
      )
    )
    .limit(1);
  if (charge) {
    return "extra usage not charged yet";
  }
  const [debt] = await db
    .select({ id: executionDebt.id })
    .from(executionDebt)
    .where(
      and(
        eq(executionDebt.organizationId, organizationId),
        eq(executionDebt.status, "active")
      )
    )
    .limit(1);
  return debt ? "debt not paid" : null;
}
