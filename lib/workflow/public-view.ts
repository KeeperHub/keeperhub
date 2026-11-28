import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { organization } from "@/lib/db/schema";
import { isWorkflowRetired } from "@/lib/workflow/executable";

type PublicViewWorkflow = {
  organizationId: string | null;
  deletedAt?: Date | null;
  deactivatedAt?: Date | null;
};

/**
 * Whether a workflow must be hidden from callers outside its org: it is
 * soft-deleted, deactivated, or its org is deactivated (which is what owner
 * deactivation cascades to). Org members keep their own view of it.
 */
export async function isRetiredFromPublicView(
  workflow: PublicViewWorkflow
): Promise<boolean> {
  if (isWorkflowRetired(workflow)) {
    return true;
  }
  if (!workflow.organizationId) {
    return false;
  }
  const [org] = await db
    .select({ deactivatedAt: organization.deactivatedAt })
    .from(organization)
    .where(eq(organization.id, workflow.organizationId))
    .limit(1);
  return isWorkflowRetired({ orgDeactivatedAt: org?.deactivatedAt ?? null });
}
