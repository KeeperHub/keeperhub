import { eq, inArray } from "drizzle-orm";
import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { isWalletEmail } from "@/lib/auth/wallet-constants";
import { db } from "@/lib/db";
import { organization, users } from "@/lib/db/schema";
import {
  sendOwnershipHandedOverEmail,
  sendOwnershipTransferredEmail,
} from "@/lib/email";
import { ErrorCategory, logSystemError, logSystemWarn } from "@/lib/logging";
import { STEP_UP_ACTIONS } from "@/lib/mfa/step-up-policy";
import { authorizeAction } from "@/lib/middleware/authorize-action";
import { deliverableAddress } from "@/lib/notifications/deliverable-address";
import { personLabel } from "@/lib/org/person-label";
import {
  precheckTransfer,
  type TransferOwnershipError,
  transferOwnership,
} from "@/lib/org/transfer-ownership";
import { alertHighRiskAudit } from "@/lib/security/audit-alerts";
import {
  buildAuditMetadata,
  newCorrelationId,
  recordAuditEvents,
} from "@/lib/security/audit-log";
import { appUrl } from "@/lib/site/identity";

// Every refusal leaves the roles as they were.
const ERRORS: Record<
  TransferOwnershipError,
  { message: string; status: number; code: string }
> = {
  NOT_MEMBER: {
    message: "You are not a member of this organization.",
    status: 403,
    code: "not_member",
  },
  NOT_OWNER: {
    message: "Only the organization owner can transfer ownership.",
    status: 403,
    code: "not_owner",
  },
  TARGET_IS_SELF: {
    message: "You are already the Owner of this organization.",
    status: 400,
    code: "target_is_self",
  },
  TARGET_NOT_FOUND: {
    message:
      "That member is no longer in this organization, so nothing changed. You are still the Owner.",
    status: 404,
    code: "target_not_found",
  },
  TARGET_NOT_ADMIN: {
    message:
      "That member is no longer an Admin, so nothing changed. Only an Admin can become the Owner.",
    status: 409,
    code: "target_not_admin",
  },
  TARGET_DEACTIVATED: {
    message:
      "That member's account is deactivated, so nothing changed. A deactivated account cannot own the organization.",
    status: 409,
    code: "target_deactivated",
  },
};

function refusal(error: TransferOwnershipError): NextResponse {
  const { message, status, code } = ERRORS[error];
  return NextResponse.json({ error: message, code }, { status });
}

type TransferBody = {
  newOwnerMemberId: string;
  code?: string;
  emailOtp?: string;
  signature?: string;
};

const asString = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

async function readBody(request: Request): Promise<TransferBody> {
  const body: unknown = await request.json().catch(() => null);
  const fields =
    typeof body === "object" && body !== null
      ? (body as Record<string, unknown>)
      : {};
  return {
    newOwnerMemberId: asString(fields.newOwnerMemberId)?.trim() ?? "",
    code: asString(fields.code),
    emailOtp: asString(fields.emailOtp),
    signature: asString(fields.signature),
  };
}

// Best effort: the transfer has already happened, so a failed email is logged only.
async function notifyOwnershipChange(params: {
  organizationId: string;
  previousOwnerUserId: string;
  newOwnerUserId: string;
}): Promise<void> {
  const { organizationId, previousOwnerUserId, newOwnerUserId } = params;
  try {
    const [people, [org]] = await Promise.all([
      db
        .select({
          id: users.id,
          email: users.email,
          emailVerified: users.emailVerified,
          stepUpEmail: users.stepUpEmail,
          name: users.name,
        })
        .from(users)
        .where(inArray(users.id, [previousOwnerUserId, newOwnerUserId])),
      db
        .select({ name: organization.name })
        .from(organization)
        .where(eq(organization.id, organizationId))
        .limit(1),
    ]);
    const previous = people.find((person) => person.id === previousOwnerUserId);
    const next = people.find((person) => person.id === newOwnerUserId);
    if (!(org && previous && next)) {
      return;
    }
    const settingsUrl = `${appUrl()}/settings/${encodeURIComponent(organizationId)}/organization`;
    const toNext = deliverableAddress(next);
    const toPrevious = deliverableAddress(previous);
    await Promise.all([
      toNext &&
        sendOwnershipTransferredEmail({
          email: toNext,
          organizationName: org.name,
          previousOwnerName: personLabel(previous),
          settingsUrl,
          walletAccount: isWalletEmail(next.email),
        }),
      toPrevious &&
        sendOwnershipHandedOverEmail({
          email: toPrevious,
          organizationName: org.name,
          newOwnerName: personLabel(next),
          settingsUrl,
          walletAccount: isWalletEmail(previous.email),
        }),
    ]);
  } catch (error) {
    logSystemWarn(
      ErrorCategory.EXTERNAL_SERVICE,
      "[Transfer ownership] Notice email failed",
      error,
      { organization_id: organizationId }
    );
  }
}

/**
 * POST /api/organizations/:organizationId/transfer-ownership
 *
 * The owner hands the organization to one of its admins: the owner becomes an
 * admin, the admin becomes the owner. Session only, behind step-up (2FA code
 * and email code, or a wallet signature); both are emailed.
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ organizationId: string }> }
): Promise<NextResponse> {
  try {
    const { organizationId } = await context.params;
    const session = await auth.api.getSession({ headers: request.headers });
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const body = await readBody(request);
    const { newOwnerMemberId } = body;
    if (newOwnerMemberId === "") {
      return NextResponse.json(
        { error: "newOwnerMemberId is required." },
        { status: 400 }
      );
    }

    // Refused before any code is emailed; checked again under lock below.
    const early = await precheckTransfer(db, {
      organizationId,
      ownerUserId: session.user.id,
      newOwnerMemberId,
    });
    if (early) {
      return refusal(early);
    }

    // Owner, plus the second factors every sensitive action asks for. A first
    // call without codes gets 401 factors_required and an emailed code.
    const authorized = await authorizeAction({
      session,
      action: STEP_UP_ACTIONS.orgOwnershipTransfer,
      roleFloor: "owner",
      organizationId,
      body,
      headers: request.headers,
    });
    if (!authorized.ok) {
      return authorized.response;
    }

    const userId = session.user.id;
    const metadata = buildAuditMetadata(request);
    // One id ties the three events together in the trail.
    const correlationId = newCorrelationId();
    const result = await db.transaction(async (tx) => {
      const outcome = await transferOwnership(tx, {
        organizationId,
        ownerUserId: userId,
        newOwnerMemberId,
      });
      if (outcome.success) {
        const actor = {
          userId,
          organizationId,
          authMethod: "session" as const,
        };
        const shared = { actor, metadata, correlationId };
        await recordAuditEvents(
          [
            {
              ...shared,
              action: "org.ownership_transferred",
              resourceType: "organization",
              resourceId: organizationId,
              before: {
                ownerMemberId: outcome.previousOwnerMemberId,
                walletCreatorIds: outcome.previousWalletCreatorIds,
              },
              after: {
                ownerMemberId: outcome.newOwnerMemberId,
                walletCreatorIds:
                  outcome.previousWalletCreatorIds.length > 0
                    ? [outcome.newOwnerUserId]
                    : [],
              },
            },
            {
              ...shared,
              action: "member.role_changed",
              resourceType: "member",
              resourceId: outcome.previousOwnerMemberId,
              before: { role: "owner" },
              after: { role: "admin" },
            },
            {
              ...shared,
              action: "member.role_changed",
              resourceType: "member",
              resourceId: outcome.newOwnerMemberId,
              before: { role: "admin" },
              after: { role: "owner" },
            },
          ],
          tx
        );
      }
      return outcome;
    });

    if (!result.success) {
      return refusal(result.error);
    }

    // The batch audit write inside the transaction does not alert; both
    // people are emailed below, so only the security alert is raised here.
    alertHighRiskAudit({
      action: "org.ownership_transferred",
      actorUserId: userId,
      organizationId,
      resourceType: "organization",
      resourceId: organizationId,
    });
    // Not awaited: a slow mail provider must not turn a done transfer into a
    // lost answer. Failures are logged inside.
    notifyOwnershipChange({
      organizationId,
      previousOwnerUserId: userId,
      newOwnerUserId: result.newOwnerUserId,
    }).catch(() => undefined);

    return NextResponse.json({
      success: true,
      newOwnerMemberId: result.newOwnerMemberId,
    });
  } catch (error) {
    logSystemError(
      ErrorCategory.DATABASE,
      "[Transfer ownership] Transfer failed",
      error,
      {
        endpoint: "/api/organizations/[organizationId]/transfer-ownership",
        operation: "transfer",
      }
    );
    return NextResponse.json(
      { error: "Failed to transfer ownership" },
      { status: 500 }
    );
  }
}
