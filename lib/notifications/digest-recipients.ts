import "server-only";

import { db } from "@/lib/db";
import type { Tx } from "@/lib/db/tx";
import { SUBSCRIBABLE_ROLES } from "@/lib/notifications/execution-digest";
import { loadOrgMembers, type OrgMember } from "./org-recipients";

export const DIGEST_FEATURE_ID = "notifications.execution-digest" as const;

/**
 * Who can get the organization's digest now, and which of the stored
 * subscribers still can: an active owner or admin with an address we can email.
 * Stored ids are never cleaned up, so every reader and sender goes through here.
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
