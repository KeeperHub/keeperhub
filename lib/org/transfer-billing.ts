import "server-only";

import { eq } from "drizzle-orm";
import { isBillingEnabled } from "@/lib/billing/feature-flag";
import { getBillingProvider } from "@/lib/billing/providers";
import { getOrgSubscription } from "@/lib/billing/subscription-read";
import { db } from "@/lib/db";
import { users } from "@/lib/db/schema";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import { deliverableAddress } from "@/lib/notifications/deliverable-address";

export type BillingEmailMove = {
  organizationId: string;
  customerId: string;
  from: string;
  to: string;
};

/**
 * The billing email change an ownership transfer makes, or null when it stays.
 * Billing receipts follow the owner, so the email moves to the new owner's
 * address whatever it was. Reads only, and throws when the provider cannot be
 * read so the transfer is refused rather than left half done.
 */
export async function planBillingEmailMove(params: {
  organizationId: string;
  newOwnerUserId: string;
}): Promise<BillingEmailMove | null> {
  const { organizationId, newOwnerUserId } = params;
  if (!isBillingEnabled()) {
    return null;
  }
  const customerId = (await getOrgSubscription(organizationId))
    ?.providerCustomerId;
  if (!customerId) {
    return null;
  }
  const [next] = await db
    .select({
      email: users.email,
      emailVerified: users.emailVerified,
      stepUpEmail: users.stepUpEmail,
      name: users.name,
    })
    .from(users)
    .where(eq(users.id, newOwnerUserId));
  const to = next ? deliverableAddress(next) : null;
  if (!to) {
    return null;
  }

  const { billingEmail } =
    await getBillingProvider().getBillingDetails(customerId);
  if (!billingEmail || billingEmail.toLowerCase() === to.toLowerCase()) {
    return null;
  }
  return { organizationId, customerId, from: billingEmail, to };
}

export async function applyBillingEmailMove(
  move: BillingEmailMove
): Promise<void> {
  await getBillingProvider().updateCustomerEmail(move.customerId, move.to);
}

/** Put the previous billing email back after the transfer failed. */
export async function revertBillingEmailMove(
  move: BillingEmailMove
): Promise<void> {
  try {
    await getBillingProvider().updateCustomerEmail(move.customerId, move.from);
  } catch (error) {
    logSystemError(
      ErrorCategory.PROVIDER,
      "[Transfer ownership] Billing email rollback failed",
      error,
      { organization_id: move.organizationId }
    );
  }
}
