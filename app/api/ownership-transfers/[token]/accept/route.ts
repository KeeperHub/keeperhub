import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { isDeadlock } from "@/lib/db/errors";
import { ErrorCategory, logSystemError, logSystemWarn } from "@/lib/logging";
import { STEP_UP_ACTIONS } from "@/lib/mfa/step-up-policy";
import { authorizeAction } from "@/lib/middleware/authorize-action";
import { planIncludesDigest } from "@/lib/notifications/digest-recipients";
import { readFields } from "@/lib/org/transfer-body";
import { applyDigestChoice } from "@/lib/org/transfer-digest";
import { refusal } from "@/lib/org/transfer-errors";
import { closed, openLink } from "@/lib/org/transfer-link";
import {
  planTransferMoves,
  TRANSFER_MOVE_KINDS,
  type TransferMove,
  TransferMoveError,
} from "@/lib/org/transfer-moves";
import { sendTransferredNotices } from "@/lib/org/transfer-notices";
import { acceptRequest } from "@/lib/org/transfer-request";
import { OrgRoles } from "@/lib/organization/role-label";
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

    const { factors, fields } = await readFields(request);
    // Left out by an old page or a caller that does not know it: no change.
    const { takeOverDigest } = fields;
    if (takeOverDigest !== undefined && typeof takeOverDigest !== "boolean") {
      return refusal("INVALID_TAKE_OVER_DIGEST");
    }
    // Before the step-up: a failed read must not cost the person their codes.
    const digestPlan =
      takeOverDigest !== undefined &&
      (await planIncludesDigest(organizationId));
    const authorized = await authorizeAction({
      session,
      action: STEP_UP_ACTIONS.orgOwnershipAccept,
      roleFloor: OrgRoles.ADMIN,
      organizationId,
      body: factors,
      headers: request.headers,
    });
    if (!authorized.ok) {
      return authorized.response;
    }

    const userId = session.user.id;
    const metadata = buildAuditMetadata(request);
    // One id ties the events together in the trail.
    const correlationId = newCorrelationId();
    // Read before the row locks; applied last in the transaction.
    const moves = await planTransferMoves({
      organizationId,
      previousOwnerUserId: found.fromUserId,
      newOwnerUserId: userId,
    });
    const billingMove = moves.find(
      (move) => move.kind === TRANSFER_MOVE_KINDS.billingEmail
    );
    const started: TransferMove[] = [];
    const result = await db
      .transaction(async (tx) => {
        const outcome = await acceptRequest(tx, {
          requestId: found.id,
          token,
          userId,
        });
        if (!outcome.success) {
          return outcome;
        }
        const digest =
          takeOverDigest === undefined
            ? undefined
            : await applyDigestChoice(tx, {
                organizationId,
                previousOwnerUserId: found.fromUserId,
                newOwnerUserId: userId,
                takeOver: takeOverDigest,
                planIncluded: digestPlan,
              });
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
                walletEmails: outcome.previousWalletEmails,
                ...(billingMove ? { billingEmail: billingMove.from } : {}),
              },
              after: {
                ownerMemberId: outcome.newOwnerMemberId,
                requestedBy: found.fromUserId,
                walletCreatorIds:
                  outcome.previousWalletCreatorIds.length > 0
                    ? [outcome.newOwnerUserId]
                    : [],
                walletEmails: outcome.walletEmail
                  ? [outcome.walletEmail]
                  : outcome.previousWalletEmails,
                ...(billingMove ? { billingEmail: billingMove.to } : {}),
              },
            },
            {
              ...shared,
              action: AUDIT_ACTIONS.memberRoleChanged,
              resourceType: AUDIT_RESOURCE_TYPES.member,
              resourceId: outcome.previousOwnerMemberId,
              before: { role: OrgRoles.OWNER },
              after: { role: OrgRoles.ADMIN },
            },
            {
              ...shared,
              action: AUDIT_ACTIONS.memberRoleChanged,
              resourceType: AUDIT_RESOURCE_TYPES.member,
              resourceId: outcome.newOwnerMemberId,
              before: { role: OrgRoles.ADMIN },
              after: { role: OrgRoles.OWNER },
            },
            ...(digest?.audit
              ? [
                  {
                    ...shared,
                    ...digest.audit,
                    action: AUDIT_ACTIONS.orgDigestSettingsChanged,
                    resourceType: AUDIT_RESOURCE_TYPES.organization,
                    resourceId: organizationId,
                  },
                ]
              : []),
          ],
          tx
        );
        for (const move of moves) {
          started.push(move);
          await move.apply();
        }
        return { ...outcome, digest: digest?.outcome };
      })
      .catch(async (error: unknown) => {
        // A provider may have applied a change even when its call threw.
        for (const move of started.reverse()) {
          await move.revert();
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
      moved: {
        billing: billingMove !== undefined,
        wallet: result.walletEmail !== null,
      },
      digest: result.digest,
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
      error instanceof TransferMoveError
        ? ErrorCategory.PROVIDER
        : ErrorCategory.DATABASE,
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
