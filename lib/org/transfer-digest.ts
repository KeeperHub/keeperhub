import "server-only";

import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { workflowExecutionDigestSettings } from "@/lib/db/schema";
import type { Tx } from "@/lib/db/tx";
import type { DigestOutcome } from "@/lib/email";
import { isFeatureEnabledForOrg } from "@/lib/features/server";
import {
  DIGEST_FEATURE_ID,
  digestPeople,
} from "@/lib/notifications/digest-recipients";
import type { DigestCadence } from "@/lib/notifications/execution-digest";

type People = {
  organizationId: string;
  previousOwnerUserId: string;
  newOwnerUserId: string;
};

type Settings = {
  enabled: boolean;
  cadences: DigestCadence[];
  subscriberUserIds: string[];
};

type DigestChange = {
  outcome: DigestOutcome;
  /** Absent when the choice no longer applied and nothing changed. */
  audit?: { before: Settings; after: Settings };
};

const settingsOf = (executor: typeof db | Tx, organizationId: string) =>
  executor
    .select({
      enabled: workflowExecutionDigestSettings.enabled,
      cadences: workflowExecutionDigestSettings.cadences,
      subscriberUserIds: workflowExecutionDigestSettings.subscriberUserIds,
    })
    .from(workflowExecutionDigestSettings)
    .where(eq(workflowExecutionDigestSettings.organizationId, organizationId));

/**
 * The other people who get the digest, when the new Owner can take the
 * previous Owner's place in it; null when there is nothing to offer.
 */
async function otherRecipients(
  settings: Settings | undefined,
  people: People,
  executor: typeof db | Tx
): Promise<string[] | null> {
  const { organizationId, previousOwnerUserId, newOwnerUserId } = people;
  if (
    !settings?.enabled ||
    settings.subscriberUserIds.includes(newOwnerUserId)
  ) {
    return null;
  }
  const { members, recipients } = await digestPeople(
    organizationId,
    settings.subscriberUserIds,
    executor
  );
  const ids = recipients.map((m) => m.userId);
  const reachable = members.some(
    (m) => m.userId === newOwnerUserId && m.deliverable
  );
  return reachable && ids.includes(previousOwnerUserId)
    ? ids.filter((id) => id !== previousOwnerUserId)
    : null;
}

export const planIncludesDigest = (organizationId: string): Promise<boolean> =>
  isFeatureEnabledForOrg(DIGEST_FEATURE_ID, organizationId);

/** Whether the accept page asks the new Owner about the digest. */
export async function offersDigest(people: People): Promise<boolean> {
  const [settings] = await settingsOf(db, people.organizationId);
  return (
    (await otherRecipients(settings, people, db)) !== null &&
    (await planIncludesDigest(people.organizationId))
  );
}

/** Applies the new Owner's choice in the transfer's transaction, after the role swap. */
export async function applyDigestChoice(
  tx: Tx,
  params: People & { takeOver: boolean; planIncluded: boolean }
): Promise<DigestChange> {
  const { organizationId, previousOwnerUserId, newOwnerUserId, takeOver } =
    params;
  const [before] = params.planIncluded
    ? await settingsOf(tx, organizationId).for("update")
    : [];
  const others = await otherRecipients(before, params, tx);
  if (!before || others === null) {
    return { outcome: "ignored" };
  }
  const after: Settings = {
    enabled: takeOver || others.length > 0,
    cadences: before.cadences,
    subscriberUserIds: takeOver
      ? before.subscriberUserIds.map((id) =>
          id === previousOwnerUserId ? newOwnerUserId : id
        )
      : before.subscriberUserIds.filter((id) => id !== previousOwnerUserId),
  };
  await tx
    .update(workflowExecutionDigestSettings)
    .set({ ...after, updatedAt: new Date() })
    .where(eq(workflowExecutionDigestSettings.organizationId, organizationId));
  if (takeOver) {
    return { outcome: "taken_over", audit: { before, after } };
  }
  return {
    outcome: after.enabled ? "left_to_others" : "turned_off",
    audit: { before, after },
  };
}
