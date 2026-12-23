import "server-only";

import { db } from "@/lib/db";
import type { Tx } from "@/lib/db/tx";
import { isFeatureEnabledForOrg } from "@/lib/features/server";
import { SUBSCRIBABLE_ROLES } from "@/lib/notifications/execution-digest";
import { loadOrgMembers, type OrgMember } from "./org-recipients";

export const planIncludesDigest = (organizationId: string): Promise<boolean> =>
  isFeatureEnabledForOrg("notifications.execution-digest", organizationId);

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
