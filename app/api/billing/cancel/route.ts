import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import {
  hasLiveSubscription,
  SUBSCRIPTION_STATUS,
} from "@/lib/billing/constants";
import { isBillingEnabled } from "@/lib/billing/feature-flag";
import { getOrgSubscription } from "@/lib/billing/plans-server";
import { getBillingProvider } from "@/lib/billing/providers";
import { requireOrgOwner } from "@/lib/billing/require-org-owner";
import { db } from "@/lib/db";
import { organizationSubscriptions } from "@/lib/db/schema";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import {
  AUDIT_ACTIONS,
  AUDIT_RESOURCE_TYPES,
} from "@/lib/security/audit-actions";
import { buildAuditMetadata, recordAuditEvent } from "@/lib/security/audit-log";

export async function POST(request: Request): Promise<NextResponse> {
  if (!isBillingEnabled()) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  try {
    const authResult = await requireOrgOwner();
    if ("error" in authResult) {
      return authResult.error;
    }
    const { orgId: activeOrgId, userId } = authResult;

    const sub = await getOrgSubscription(activeOrgId);

    if (!(sub && hasLiveSubscription(sub))) {
      return NextResponse.json(
        { error: "No active subscription to cancel" },
        { status: 400 }
      );
    }

    const provider = getBillingProvider();
    // A trial nobody paid for: there is no paid time to wait for.
    const endNow =
      sub.plan === "free" &&
      !(await provider.hasPaidInvoice(sub.providerSubscriptionId));
    let periodEnd: Date | null = null;
    if (endNow) {
      await provider.cancelSubscriptionNow(sub.providerSubscriptionId);
    } else {
      ({ periodEnd } = await provider.cancelSubscription(
        sub.providerSubscriptionId
      ));
    }

    const after = endNow
      ? { status: SUBSCRIPTION_STATUS.CANCELED, cancelAtPeriodEnd: false }
      : { cancelAtPeriodEnd: true };
    await db
      .update(organizationSubscriptions)
      .set({ ...after, updatedAt: new Date() })
      .where(
        and(
          eq(organizationSubscriptions.organizationId, activeOrgId),
          // Not a new subscription bought in the meantime.
          eq(
            organizationSubscriptions.providerSubscriptionId,
            sub.providerSubscriptionId
          )
        )
      );

    // Intent record: which user requested cancellation. The authoritative
    // subscription.canceled event is emitted by the Stripe webhook handler
    // when the subscription actually ends.
    await recordAuditEvent({
      actor: { userId, organizationId: activeOrgId, authMethod: "session" },
      action: AUDIT_ACTIONS.subscriptionCancelRequested,
      resourceType: AUDIT_RESOURCE_TYPES.subscription,
      resourceId: activeOrgId,
      before: {
        plan: sub.plan,
        status: sub.status,
        cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
      },
      after,
      metadata: buildAuditMetadata(request),
    });

    return NextResponse.json({
      canceled: true,
      periodEnd: periodEnd?.toISOString() ?? null,
    });
  } catch (error) {
    logSystemError(
      ErrorCategory.EXTERNAL_SERVICE,
      "[Billing] Cancel error",
      error,
      { endpoint: "/api/billing/cancel", operation: "post" }
    );
    return NextResponse.json(
      { error: "Failed to cancel subscription" },
      { status: 500 }
    );
  }
}
