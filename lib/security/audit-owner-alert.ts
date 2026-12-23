import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { users } from "@/lib/db/schema";
import { sendSecurityAlertEmail } from "@/lib/email";
import { ErrorCategory, logSystemWarn } from "@/lib/logging";
import { describeAuditAction } from "@/lib/security/audit-actions";
import { isHighRiskAuditAction } from "@/lib/security/audit-alerts";

export type OwnerAlertInput = {
  action: string;
  organizationId: string | null;
  actorUserId: string | null;
  actorLabel: string | null;
  resourceType?: string | null;
  when: Date;
};

/** Active owners only, at an address that reaches them (a wallet login is not an inbox). */
async function resolveOwnerEmails(organizationId: string): Promise<string[]> {
  // Loaded when needed: it is server-only, and everything that writes the audit
  // log would otherwise pull it in.
  const { loadOrgMembers, reachableEmails } = await import(
    "@/lib/notifications/org-recipients"
  );
  return reachableEmails(await loadOrgMembers(organizationId, ["owner"]));
}

async function resolveActorLabel(
  actorUserId: string | null,
  actorLabel: string | null
): Promise<string> {
  if (actorLabel) {
    return actorLabel;
  }
  if (!actorUserId) {
    return "Someone";
  }
  const [actor] = await db
    .select({ name: users.name, email: users.email })
    .from(users)
    .where(eq(users.id, actorUserId))
    .limit(1);
  return actor?.name || actor?.email || "Someone";
}

async function emailOwners(
  orgId: string,
  input: OwnerAlertInput
): Promise<void> {
  const [emails, actorLabel] = await Promise.all([
    resolveOwnerEmails(orgId),
    resolveActorLabel(input.actorUserId, input.actorLabel),
  ]);
  if (emails.length === 0) {
    logSystemWarn(
      ErrorCategory.EXTERNAL_SERVICE,
      "[Security alert] No owner can be emailed",
      new Error("No active owner with a verified address"),
      { organization_id: orgId, action: input.action }
    );
    return;
  }
  const { phrase } = describeAuditAction(input.action);
  await Promise.all(
    emails.map((email) =>
      sendSecurityAlertEmail({
        email,
        actionPhrase: phrase,
        actorLabel,
        when: input.when,
        resourceType: input.resourceType ?? null,
      })
    )
  );
}

/**
 * Email organization owners when a high-risk action is recorded. Fire-and-
 * forget and fully self-contained: resolves owners + the actor's name, sends
 * one alert each, and swallows all errors so it can never break the audited
 * action. No-op for non-high-risk actions or events with no org context.
 */
export function notifyOwnersOfHighRiskAction(input: OwnerAlertInput): void {
  const orgId = input.organizationId;
  if (!(orgId && isHighRiskAuditAction(input.action))) {
    return;
  }
  emailOwners(orgId, input).catch(() => {
    // best-effort; sendSecurityAlertEmail logs delivery failures itself
  });
}
