import { eq, inArray } from "drizzle-orm";
import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { loginIdentifier } from "@/lib/auth/login-identifier";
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
import { appBaseUrl } from "@/lib/notifications/failure-alerts/messages";
import {
  type TransferOwnershipError,
  transferOwnership,
} from "@/lib/org/transfer-ownership";
import {
  buildAuditMetadata,
  recordAuditEvents,
} from "@/lib/security/audit-log";

const ERRORS: Record<
  TransferOwnershipError,
  { message: string; status: number }
> = {
  NOT_MEMBER: {
    message: "You are not a member of this organization.",
    status: 403,
  },
  NOT_OWNER: {
    message: "Only the organization owner can transfer ownership.",
    status: 403,
  },
  TARGET_IS_SELF: {
    message: "You are already the owner of this organization.",
    status: 400,
  },
  TARGET_NOT_FOUND: {
    message:
      "That member is no longer in this organization. Refresh the list and try again.",
    status: 404,
  },
  TARGET_NOT_ADMIN: {
    message:
      "Ownership can only go to an admin. Make them an admin first, then transfer ownership.",
    status: 400,
  },
  TARGET_DEACTIVATED: {
    message:
      "That member's account is deactivated, so it cannot own the organization.",
    status: 400,
  },
};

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

// A wallet account has no mailbox, so it goes by its wallet address.
const displayName = (person: {
  name: string | null;
  email: string | null;
}): string =>
  person.name?.trim() ||
  (person.email ? loginIdentifier(person.email).shown : "A member");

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
    const settingsUrl = `${appBaseUrl()}/settings/${encodeURIComponent(organizationId)}/organization`;
    const toNext = deliverableAddress(next);
    const toPrevious = deliverableAddress(previous);
    await Promise.all([
      toNext &&
        sendOwnershipTransferredEmail({
          email: toNext,
          organizationName: org.name,
          previousOwnerName: displayName(previous),
          settingsUrl,
        }),
      toPrevious &&
        sendOwnershipHandedOverEmail({
          email: toPrevious,
          organizationName: org.name,
          newOwnerName: displayName(next),
          settingsUrl,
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
        await recordAuditEvents(
          [
            {
              actor,
              action: "member.role_changed",
              resourceType: "member",
              resourceId: outcome.previousOwnerMemberId,
              before: { role: "owner" },
              after: { role: "admin" },
              metadata,
            },
            {
              actor,
              action: "member.role_changed",
              resourceType: "member",
              resourceId: outcome.newOwnerMemberId,
              before: { role: "admin" },
              after: { role: "owner" },
              metadata,
            },
          ],
          tx
        );
      }
      return outcome;
    });

    if (!result.success) {
      const { message, status } = ERRORS[result.error];
      return NextResponse.json({ error: message }, { status });
    }

    await notifyOwnershipChange({
      organizationId,
      previousOwnerUserId: userId,
      newOwnerUserId: result.newOwnerUserId,
    });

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
