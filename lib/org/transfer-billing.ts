import "server-only";

import { inArray } from "drizzle-orm";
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
 * Only an email still on the previous owner's address moves; one set on
 * purpose stays. Reads only, and throws when the provider cannot be read so
 * the transfer is refused rather than left half done.
 */
export async function planBillingEmailMove(params: {
  organizationId: string;
  previousOwnerUserId: string;
  newOwnerUserId: string;
}): Promise<BillingEmailMove | null> {
  const { organizationId, previousOwnerUserId, newOwnerUserId } = params;
  if (!isBillingEnabled()) {
    return null;
  }
  const customerId = (await getOrgSubscription(organizationId))
    ?.providerCustomerId;
  if (!customerId) {
    return null;
  }
  const people = await db
    .select({
      id: users.id,
      email: users.email,
      emailVerified: users.emailVerified,
      stepUpEmail: users.stepUpEmail,
      name: users.name,
    })
    .from(users)
    .where(inArray(users.id, [previousOwnerUserId, newOwnerUserId]));
  const previous = people.find((person) => person.id === previousOwnerUserId);
  const next = people.find((person) => person.id === newOwnerUserId);
  const to = next ? deliverableAddress(next) : null;
  if (!(previous && to)) {
    return null;
  }

  const { billingEmail } =
    await getBillingProvider().getBillingDetails(customerId);
  const previousAddresses = [previous.email, previous.stepUpEmail]
    .filter((address): address is string => Boolean(address))
    .map((address) => address.toLowerCase());
  if (
    !billingEmail ||
    billingEmail.toLowerCase() === to.toLowerCase() ||
    !previousAddresses.includes(billingEmail.toLowerCase())
  ) {
    return null;
  }
  return { organizationId, customerId, from: billingEmail, to };
}

export async function applyBillingEmailMove(
  move: BillingEmailMove
): Promise<void> {
  await getBillingProvider().updateCustomerEmail(move.customerId, move.to);
}

/** Put the previous owner's email back after the transfer failed. */
export async function revertBillingEmailMove(
  move: BillingEmailMove
): Promise<void> {
  try {
    await getBillingProvider().updateCustomerEmail(move.customerId, move.from);
  } catch (error) {
    logSystemError(
      ErrorCategory.EXTERNAL_SERVICE,
      "[Transfer ownership] Billing email rollback failed",
      error,
      { organization_id: move.organizationId }
    );
  }
}
