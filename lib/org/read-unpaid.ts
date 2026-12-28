import "server-only";

import { and, eq } from "drizzle-orm";
import { hasLiveSubscription } from "@/lib/billing/constants";
import { isBillingEnabled } from "@/lib/billing/feature-flag";
import { PAYG_PAYMENT_STATUS } from "@/lib/billing/payg/constants";
import { billsOverage, parsePlanName } from "@/lib/billing/plans";
import { getBillingProvider } from "@/lib/billing/providers";
import { db } from "@/lib/db";
import {
  executionDebt,
  organizationSubscriptions,
  paygPayments,
} from "@/lib/db/schema";
import { ErrorCategory, logSystemError } from "@/lib/logging";

export type UnpaidInvoice = {
  id: string;
  amountDue: number;
  currency: string;
  url: string | null;
};

export type Unpaid = {
  /**
   * live: must be cancelled first. unpaid: shows Free, but a subscription
   * nobody paid for is open. ending: cancelled, runs until periodEnd.
   */
  plan: "none" | "live" | "unpaid" | "ending";
  periodEnd: Date | null;
  /** Extra usage of this period is charged at its end, also after a delete. */
  chargesUsageLater: boolean;
  invoices: UnpaidInvoice[];
  /** Extra usage nobody paid, without an invoice that can still be paid. */
  debtForSupport: boolean;
  /** USDC (6 decimals) that KeeperHub owes; it does not stop a delete. */
  owedRaw: bigint;
  /** The payment provider did not answer, so the rest is not complete. */
  unreadable: boolean;
};

async function owedTo(organizationId: string): Promise<bigint> {
  const rows = await db
    .select({ amountRaw: paygPayments.amountRaw })
    .from(paygPayments)
    .where(
      and(
        eq(paygPayments.organizationId, organizationId),
        eq(paygPayments.status, PAYG_PAYMENT_STATUS.refundDue)
      )
    );
  return rows.reduce((sum, row) => sum + BigInt(row.amountRaw), BigInt(0));
}

/** The open invoices, without those of subscriptions nobody ever paid for. */
async function invoicesToPay(customerId: string): Promise<UnpaidInvoice[]> {
  const provider = getBillingProvider();
  const open = await provider.listOpenInvoices(customerId);
  const subscriptions = [
    ...new Set(open.flatMap(({ subscriptionId }) => subscriptionId ?? [])),
  ];
  const neverPaid = new Set(
    (
      await Promise.all(
        subscriptions.map(async (id) =>
          (await provider.hasPaidInvoice(id)) ? [] : [id]
        )
      )
    ).flat()
  );
  return open
    .filter(
      ({ amountDue, subscriptionId }) =>
        amountDue > 0 && !(subscriptionId && neverPaid.has(subscriptionId))
    )
    .map(({ id, amountDue, currency, url }) => ({
      id,
      amountDue,
      currency,
      url,
    }));
}

/** What the organization still has to end or pay before it can be deleted. */
export async function readUnpaid(organizationId: string): Promise<Unpaid> {
  const result: Unpaid = {
    plan: "none",
    periodEnd: null,
    chargesUsageLater: false,
    invoices: [],
    debtForSupport: false,
    owedRaw: await owedTo(organizationId),
    unreadable: false,
  };
  if (!isBillingEnabled()) {
    return result;
  }
  const [[sub], debts] = await Promise.all([
    db
      .select()
      .from(organizationSubscriptions)
      .where(eq(organizationSubscriptions.organizationId, organizationId))
      .limit(1),
    db
      .select({ invoiceId: executionDebt.providerInvoiceId })
      .from(executionDebt)
      .where(
        and(
          eq(executionDebt.organizationId, organizationId),
          eq(executionDebt.status, "active")
        )
      ),
  ]);
  const provider = getBillingProvider();
  try {
    if (sub?.providerSubscriptionId) {
      // Ended only when our record and the provider both say so.
      const theirs = await provider.getSubscriptionDetails(
        sub.providerSubscriptionId
      );
      const live = [sub, theirs].some(({ status }) =>
        hasLiveSubscription({
          providerSubscriptionId: sub.providerSubscriptionId,
          status,
        })
      );
      if (live) {
        const plan = parsePlanName(sub.plan);
        if (theirs.cancelAtPeriodEnd) {
          result.plan = "ending";
        } else {
          result.plan = plan === "free" ? "unpaid" : "live";
        }
        result.periodEnd = theirs.periodEnd;
        result.chargesUsageLater = billsOverage(plan);
      }
    }
    if (sub?.providerCustomerId) {
      result.invoices = await invoicesToPay(sub.providerCustomerId);
    }
  } catch (error) {
    logSystemError(
      ErrorCategory.EXTERNAL_SERVICE,
      "[Delete organization] Could not read what is unpaid",
      error,
      { organization_id: organizationId }
    );
    return { ...result, unreadable: true };
  }
  const payable = new Set(result.invoices.map(({ id }) => id));
  result.debtForSupport = debts.some(
    ({ invoiceId }) => !(invoiceId && payable.has(invoiceId))
  );
  return result;
}
