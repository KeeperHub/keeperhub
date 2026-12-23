/**
 * Scheduled workflow execution digest (paid-only email).
 *
 * Sends each opted-in org a summary of its workflow executions and failures to
 * the subscribed members, for each cadence the org subscribes to. Authenticated
 * as an internal service (HMAC) and invoked by the
 * `execution-digest` k8s CronJob, which runs daily at 14:00 UTC via
 * deploy/scripts/digest-cron.sh. Daily cadence sends every run; weekly sends
 * only on Tuesdays; monthly sends only on the 1st (reporting the previous
 * calendar month) -- so weekly digests land Tuesday 14:00 UTC and monthly
 * digests land the 1st at 14:00 UTC.
 */
import { and, eq, isNull } from "drizzle-orm";
import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { organization, workflowExecutionDigestSettings } from "@/lib/db/schema";
import type { Tx } from "@/lib/db/tx";
import {
  sendDigestOffEmail,
  sendWorkflowExecutionDigestEmail,
} from "@/lib/email";
import { isFeatureEnabledForOrg } from "@/lib/features/server";
import { authenticateInternalService } from "@/lib/internal-service-auth";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import {
  DIGEST_FEATURE_ID,
  digestPeople,
} from "@/lib/notifications/digest-recipients";
import type { DigestCadence } from "@/lib/notifications/execution-digest";
import {
  digestWindow,
  getOrgExecutionDigest,
  isDigestDue,
} from "@/lib/notifications/execution-digest";
import { fallbackManagers } from "@/lib/notifications/failure-alerts/policy";
import {
  type OrgMember,
  reachableEmails,
} from "@/lib/notifications/org-recipients";
import {
  AUDIT_ACTIONS,
  AUDIT_RESOURCE_TYPES,
} from "@/lib/security/audit-actions";
import { recordAuditEvent } from "@/lib/security/audit-log";
import { appUrl } from "@/lib/site/identity";

type DigestRow = {
  organizationId: string;
  orgName: string;
  cadences: DigestCadence[];
  subscriberUserIds: string[];
  lastSent: Partial<Record<DigestCadence, string>>;
};

type NotifiedOrg = {
  organizationId: string;
  name: string;
  cadences: DigestCadence[];
  recipients: number;
};

const dueCadences = (row: DigestRow, now: Date): DigestCadence[] =>
  row.cadences.filter((cadence) => {
    const last = row.lastSent[cadence];
    return isDigestDue(cadence, last ? new Date(last) : null, now);
  });

/** The org's digest as stored now; none when it is off or the org is deactivated. */
const currentDigest = (executor: typeof db | Tx, organizationId: string) =>
  executor
    .select({
      organizationId: workflowExecutionDigestSettings.organizationId,
      orgName: organization.name,
      cadences: workflowExecutionDigestSettings.cadences,
      subscriberUserIds: workflowExecutionDigestSettings.subscriberUserIds,
      lastSent: workflowExecutionDigestSettings.lastSent,
    })
    .from(workflowExecutionDigestSettings)
    .innerJoin(
      organization,
      eq(organization.id, workflowExecutionDigestSettings.organizationId)
    )
    .where(
      and(
        eq(workflowExecutionDigestSettings.organizationId, organizationId),
        eq(workflowExecutionDigestSettings.enabled, true),
        isNull(organization.deactivatedAt)
      )
    );

type Sendable = { row: DigestRow; recipients: OrgMember[] };

/**
 * Turns off a due digest that nobody can receive, and tells the owner (or the
 * admins). Checked again under lock: a save may have fixed it or turned it off
 * meanwhile, so it can also answer with the digest to send after all.
 */
async function turnOffUnlessFixed(
  organizationId: string,
  now: Date
): Promise<Sendable | null> {
  const result = await db.transaction(async (tx) => {
    const [row] = await currentDigest(tx, organizationId).for("update", {
      of: workflowExecutionDigestSettings,
    });
    if (!row || dueCadences(row, now).length === 0) {
      return null;
    }
    const { members, recipients } = await digestPeople(
      organizationId,
      row.subscriberUserIds,
      tx
    );
    if (recipients.length > 0) {
      return { off: false as const, row, recipients };
    }
    await tx
      .update(workflowExecutionDigestSettings)
      .set({ enabled: false, updatedAt: now })
      .where(
        eq(workflowExecutionDigestSettings.organizationId, organizationId)
      );
    const kept = {
      cadences: row.cadences,
      subscriberUserIds: row.subscriberUserIds,
    };
    await recordAuditEvent({
      actor: {
        userId: null,
        organizationId,
        authMethod: "internal",
        actorLabel: "Execution digest",
      },
      action: AUDIT_ACTIONS.orgDigestSettingsChanged,
      resourceType: AUDIT_RESOURCE_TYPES.organization,
      resourceId: organizationId,
      before: { enabled: true, ...kept },
      after: { enabled: false, ...kept },
      executor: tx,
    });
    return { off: true as const, row, members };
  });
  if (!result?.off) {
    return result;
  }
  // One email each, so nobody sees another person's address.
  await Promise.all(
    reachableEmails(fallbackManagers(result.members)).map((email) =>
      sendDigestOffEmail({
        email,
        organizationName: result.row.orgName,
        settingsUrl: `${appUrl()}/settings/${encodeURIComponent(organizationId)}/notifications`,
      })
    )
  );
  return null;
}

async function processOrg(
  organizationId: string,
  now: Date
): Promise<NotifiedOrg | null> {
  // Read here, not with the list: earlier orgs may have taken a while.
  const [current] = await currentDigest(db, organizationId);
  if (!current || dueCadences(current, now).length === 0) {
    return null;
  }
  // Re-check plan at send time so a downgraded org stops receiving digests.
  if (!(await isFeatureEnabledForOrg(DIGEST_FEATURE_ID, organizationId))) {
    return null;
  }

  const { recipients: found } = await digestPeople(
    organizationId,
    current.subscriberUserIds
  );
  const sendable =
    found.length > 0
      ? { row: current, recipients: found }
      : await turnOffUnlessFixed(organizationId, now);
  if (!sendable) {
    return null;
  }
  const { row } = sendable;
  const emails = reachableEmails(sendable.recipients);

  const nextLastSent = { ...row.lastSent };
  const sentCadences: DigestCadence[] = [];

  for (const cadence of dueCadences(row, now)) {
    const { since, until } = digestWindow(cadence, now);
    const digest = await getOrgExecutionDigest(
      row.organizationId,
      since,
      until
    );
    // Skipped runs are excluded from `total`, but an org whose triggers were
    // all refused is exactly the one that needs the email, so they still count
    // as activity here.
    if (digest.total === 0 && digest.skipped === 0) {
      // No activity this window; send nothing and leave this cadence's last-sent
      // so the next run re-evaluates once there is something to report.
      continue;
    }

    for (const to of emails) {
      await sendWorkflowExecutionDigestEmail({
        to,
        orgName: row.orgName,
        organizationId: row.organizationId,
        cadence,
        since,
        until,
        appUrl: appUrl(),
        stats: {
          total: digest.total,
          success: digest.success,
          error: digest.error,
          skipped: digest.skipped,
          notLanded: digest.notLanded,
          distinctWorkflows: digest.distinctWorkflows,
          transactionCount: digest.transactionCount,
          gasUsedWei: digest.gasUsedWei,
          sponsoredTransactionCount: digest.sponsoredTransactionCount,
        },
        topFailing: digest.topFailing,
        mostExecuted: digest.mostExecuted,
        topSkipped: digest.topSkipped,
      });
    }

    nextLastSent[cadence] = now.toISOString();
    sentCadences.push(cadence);
  }

  if (sentCadences.length === 0) {
    return null;
  }

  await db
    .update(workflowExecutionDigestSettings)
    .set({ lastSent: nextLastSent, updatedAt: now })
    .where(
      eq(workflowExecutionDigestSettings.organizationId, row.organizationId)
    );

  return {
    organizationId: row.organizationId,
    name: row.orgName,
    cadences: sentCadences,
    recipients: emails.length,
  };
}

export async function GET(request: Request): Promise<NextResponse> {
  const auth = await authenticateInternalService(request);
  if (!auth.authenticated) {
    return NextResponse.json(
      { error: auth.error ?? "Unauthorized" },
      { status: auth.status }
    );
  }

  const now = new Date();
  const notified: NotifiedOrg[] = [];
  let orgsProcessed = 0;
  let skipped = 0;
  let errors = 0;

  try {
    const rows = await db
      .select({
        organizationId: workflowExecutionDigestSettings.organizationId,
      })
      .from(workflowExecutionDigestSettings)
      .where(eq(workflowExecutionDigestSettings.enabled, true));

    for (const row of rows) {
      orgsProcessed++;
      try {
        const result = await processOrg(row.organizationId, now);
        if (result) {
          notified.push(result);
        } else {
          skipped++;
        }
      } catch (error) {
        errors++;
        logSystemError(
          ErrorCategory.EXTERNAL_SERVICE,
          "[ExecutionDigest] Failed to process org digest",
          error,
          { organization_id: row.organizationId }
        );
      }
    }

    return NextResponse.json({
      orgsProcessed,
      sent: notified.length,
      skipped,
      errors,
      notified,
    });
  } catch (error) {
    logSystemError(
      ErrorCategory.DATABASE,
      "[ExecutionDigest] Failed to run digest job",
      error,
      { endpoint: "/api/internal/execution-digest", operation: "get" }
    );
    return NextResponse.json({ error: "Digest run failed" }, { status: 500 });
  }
}
