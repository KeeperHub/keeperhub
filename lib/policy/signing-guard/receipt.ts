import { and, eq, gt } from "drizzle-orm";
import { db } from "@/lib/db";
import { policyDecisions } from "@/lib/db/schema";

/**
 * Consume a receipt the node check left for this exact action.
 *
 * A match means policy already permitted this transaction, with the workflow
 * context this layer does not have: who triggered the run, and which rule
 * allowed it. Deciding again here without that context would refuse actions
 * that were legitimately allowed. The receipt is consumed, so it cannot
 * authorise a second transaction.
 */
export async function consumeReceipt(
  organizationId: string,
  digest: string
): Promise<boolean> {
  // A receipt that cannot be read is not a receipt. Falling through judges the
  // call in full, and that path refuses when the store is unreachable, so an
  // error here permits nothing.
  let row: { id: string } | undefined;
  try {
    [row] = await db
      .select({ id: policyDecisions.id })
      .from(policyDecisions)
      .where(
        and(
          eq(policyDecisions.organizationId, organizationId),
          eq(policyDecisions.intentDigest, digest),
          eq(policyDecisions.receiptStatus, "pending"),
          gt(policyDecisions.receiptExpiresAt, new Date())
        )
      )
      .limit(1);
  } catch {
    return false;
  }

  if (!row) {
    return false;
  }

  await db
    .update(policyDecisions)
    .set({ receiptStatus: "consumed" })
    .where(eq(policyDecisions.id, row.id));
  return true;
}
