import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { isDeadlock } from "@/lib/db/errors";
import { ErrorCategory, logSystemError, logSystemWarn } from "@/lib/logging";
import { STEP_UP_ACTIONS } from "@/lib/mfa/step-up-policy";
import { authorizeAction } from "@/lib/middleware/authorize-action";
import {
  applyBillingEmailMove,
  planBillingEmailMove,
  revertBillingEmailMove,
} from "@/lib/org/transfer-billing";
import { readFields } from "@/lib/org/transfer-body";
import { closed, openLink } from "@/lib/org/transfer-link";
import { sendTransferredNotices } from "@/lib/org/transfer-notices";
import { acceptRequest } from "@/lib/org/transfer-request";
import { ORG_ROLES } from "@/lib/organization/role-label";
import {
  AUDIT_ACTIONS,
  AUDIT_RESOURCE_TYPES,
} from "@/lib/security/audit-actions";
import { alertHighRiskAudit } from "@/lib/security/audit-alerts";
import {
  buildAuditMetadata,
  newCorrelationId,
  recordAuditEvents,
} from "@/lib/security/audit-log";

/**
 * POST /api/ownership-transfers/:token/accept
 *
 * The asked admin accepts, behind their own step-up (2FA code and email code,
 * or a wallet signature). Only then are the roles swapped: the requester
 * becomes an admin and the admin the owner. Both are emailed.
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ token: string }> }
): Promise<NextResponse> {
  try {
    const { token } = await context.params;
    const opened = await openLink(request, token);
    if (!opened.ok) {
      return opened.response;
    }
    const { session, request: found } = opened;
    const { organizationId } = found;

    const { factors } = await readFields(request);
    const authorized = await authorizeAction({
      session,
      action: STEP_UP_ACTIONS.orgOwnershipAccept,
      roleFloor: ORG_ROLES.admin,
      organizationId,
      body: factors,
      headers: request.headers,
    });
    if (!authorized.ok) {
      return authorized.response;
    }

    const userId = session.user.id;
    const metadata = buildAuditMetadata(request);
    // One id ties the three events together in the trail.
    const correlationId = newCorrelationId();
    // Read before the row locks; the update runs last in the transaction.
    const billingMove = await planBillingEmailMove({
      organizationId,
      previousOwnerUserId: found.fromUserId,
      newOwnerUserId: userId,
    });
    const billing = { started: false };
    const result = await db
      .transaction(async (tx) => {
        const outcome = await acceptRequest(tx, {
          requestId: found.id,
          token,
          userId,
        });
        if (outcome.success) {
          const shared = {
            actor: { userId, organizationId, authMethod: "session" as const },
            metadata,
            correlationId,
          };
          await recordAuditEvents(
            [
              {
                ...shared,
                action: AUDIT_ACTIONS.orgOwnershipTransferred,
                resourceType: AUDIT_RESOURCE_TYPES.organization,
                resourceId: organizationId,
                before: {
                  ownerMemberId: outcome.previousOwnerMemberId,
                  walletCreatorIds: outcome.previousWalletCreatorIds,
                },
                after: {
                  ownerMemberId: outcome.newOwnerMemberId,
                  requestedBy: found.fromUserId,
                  walletCreatorIds:
                    outcome.previousWalletCreatorIds.length > 0
                      ? [outcome.newOwnerUserId]
                      : [],
                },
              },
              {
                ...shared,
                action: AUDIT_ACTIONS.memberRoleChanged,
                resourceType: AUDIT_RESOURCE_TYPES.member,
                resourceId: outcome.previousOwnerMemberId,
                before: { role: ORG_ROLES.owner },
                after: { role: ORG_ROLES.admin },
              },
              {
                ...shared,
                action: AUDIT_ACTIONS.memberRoleChanged,
                resourceType: AUDIT_RESOURCE_TYPES.member,
                resourceId: outcome.newOwnerMemberId,
                before: { role: ORG_ROLES.admin },
                after: { role: ORG_ROLES.owner },
              },
            ],
            tx
          );
          if (billingMove) {
            billing.started = true;
            await applyBillingEmailMove(billingMove);
          }
        }
        return outcome;
      })
      .catch(async (error: unknown) => {
        // The provider may have applied it even when the call threw.
        if (billingMove && billing.started) {
          await revertBillingEmailMove(billingMove);
        }
        throw error;
      });

    if (!result.success) {
      return closed();
    }

    // The batch audit write inside the transaction does not alert; both
    // people are emailed below, so only the security alert is raised here.
    alertHighRiskAudit({
      action: AUDIT_ACTIONS.orgOwnershipTransferred,
      actorUserId: userId,
      organizationId,
      resourceType: AUDIT_RESOURCE_TYPES.organization,
      resourceId: organizationId,
    });
    // Not awaited: a slow mail provider must not turn a done transfer into a
    // lost answer. Failures are logged inside.
    sendTransferredNotices({
      organizationId,
      previousOwnerUserId: found.fromUserId,
      newOwnerUserId: userId,
    }).catch(() => undefined);

    return NextResponse.json({ success: true, organizationId });
  } catch (error) {
    // Lost a lock race (the organization or member removed at that moment):
    // nothing changed. Logged so a new lock cycle shows up.
    if (isDeadlock(error)) {
      logSystemWarn(
        ErrorCategory.DATABASE,
        "[Transfer ownership] Accept lost a deadlock",
        error,
        { endpoint: "/api/ownership-transfers/[token]/accept" }
      );
      return closed();
    }
    logSystemError(
      ErrorCategory.DATABASE,
      "[Transfer ownership] Accept failed",
      error,
      {
        endpoint: "/api/ownership-transfers/[token]/accept",
        operation: "accept",
      }
    );
    return NextResponse.json(
      { error: "Failed to accept ownership" },
      { status: 500 }
    );
  }
}
