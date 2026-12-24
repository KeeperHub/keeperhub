import "server-only";

import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { workflowExecutionDigestSettings } from "@/lib/db/schema";
import type { Tx } from "@/lib/db/tx";
import { isFeatureEnabledForOrg } from "@/lib/features/server";
import { SUBSCRIBABLE_ROLES } from "@/lib/notifications/execution-digest";
import { loadOrgMembers, type OrgMember } from "./org-recipients";

export const planIncludesDigest = (organizationId: string): Promise<boolean> =>
  isFeatureEnabledForOrg("notifications.execution-digest", organizationId);

export const digestSettings = (
  executor: typeof db | Tx,
  organizationId: string
) =>
  executor
    .select({
      enabled: workflowExecutionDigestSettings.enabled,
      cadences: workflowExecutionDigestSettings.cadences,
      subscriberUserIds: workflowExecutionDigestSettings.subscriberUserIds,
    })
    .from(workflowExecutionDigestSettings)
    .where(eq(workflowExecutionDigestSettings.organizationId, organizationId));

/**
 * Who can get the organization's digest now, and which of the stored
 * subscribers still can: an active owner or admin with an address we can email.
 * Stored ids stay when a role or account changes, so every reader and sender
 * goes through here.
 */
export async function digestPeople(
  organizationId: string,
  subscriberUserIds: string[],
  executor: typeof db | Tx = db
): Promise<{ members: OrgMember[]; recipients: OrgMember[] }> {
  const members = await loadOrgMembers(
    organizationId,
    SUBSCRIBABLE_ROLES,
    executor
  );
  const recipients = members.filter(
    (m) => m.deliverable && subscriberUserIds.includes(m.userId)
  );
  return { members, recipients };
}
