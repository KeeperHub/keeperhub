import "server-only";

import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { organization, organizationSubscriptions } from "@/lib/db/schema";
import { sendCancelledEmail } from "@/lib/org/delete-emails";
import { type DeleteRequest, endDeleteRequest } from "@/lib/org/delete-request";
import type { AuditActor } from "@/lib/security/audit-log";

/** Until when a plan is valid that was cancelled; a delete does not undo it. */
async function cancelledPlanUntil(
  organizationId: string
): Promise<Date | null> {
  const [plan] = await db
    .select({
      ends: organizationSubscriptions.cancelAtPeriodEnd,
      until: organizationSubscriptions.currentPeriodEnd,
    })
    .from(organizationSubscriptions)
    .where(eq(organizationSubscriptions.organizationId, organizationId))
    .limit(1);
  return plan?.ends && plan.until && plan.until > new Date()
    ? plan.until
    : null;
}

/** Cancels an open request and tells the Owner; null when it was not open. */
export async function cancelDelete(
  request: DeleteRequest,
  actor: Omit<AuditActor, "organizationId">,
  /** "in the app", "with the link in the email" or "by KeeperHub support" */
  how: string,
  metadata: Record<string, unknown>
): Promise<{ planUntil: Date | null } | null> {
  const ended = await endDeleteRequest(request.id, {
    status: "cancelled",
    actor,
    metadata: { ...metadata, how },
  });
  if (!ended) {
    return null;
  }
  const { organizationId } = ended;
  const [org] = await db
    .select({ name: organization.name })
    .from(organization)
    .where(eq(organization.id, organizationId))
    .limit(1);
  const planUntil = await cancelledPlanUntil(organizationId);
  await sendCancelledEmail(
    { request: ended, organizationName: org?.name ?? "" },
    how,
    planUntil
  );
  return { planUntil };
}
