import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { isAddress } from "viem";
import { auth } from "@/lib/auth";
import {
  isWalletEmail,
  walletAddressFromEmail,
} from "@/lib/auth/wallet-constants";
import { db } from "@/lib/db";
import { invitation } from "@/lib/db/schema";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import {
  hasActiveOwner,
  NO_ACTIVE_OWNER_MESSAGE,
} from "@/lib/org/active-owner";
import {
  INVITATION_ROLE_MESSAGE,
  isAssignableRole,
} from "@/lib/org/assignable-role";
import {
  type ClosedReason,
  InvitationClosed,
  joinByInvitation,
} from "@/lib/org/claim-invitation";
import {
  getInviteChallengeMessage,
  verifyInviteChallenge,
} from "@/lib/org/wallet-invite-challenge";
import {
  AUDIT_ACTIONS,
  AUDIT_RESOURCE_TYPES,
} from "@/lib/security/audit-actions";
import { buildAuditMetadata, recordAuditEvent } from "@/lib/security/audit-log";

type InvitationRow = {
  id: string;
  email: string;
  role: string | null;
  status: string;
  organizationId: string;
  expiresAt: Date;
};

type Loaded =
  | { ok: true; userId: string; invite: InvitationRow; address: string }
  | { ok: false; status: number; error: string; code?: string };

type Refusal = Extract<Loaded, { ok: false }>;

const NO_OWNER: Refusal = {
  ok: false,
  status: 409,
  error: NO_ACTIVE_OWNER_MESSAGE,
  code: "no_active_owner",
};

const NOT_PENDING: Refusal = {
  ok: false,
  status: 409,
  error: "This invitation is no longer pending.",
  code: "not_pending",
};

const CLOSED_REPLY: Record<ClosedReason, Refusal> = {
  not_pending: NOT_PENDING,
  no_active_owner: NO_OWNER,
};

// Shared guard for both GET (fetch challenge) and POST (accept): the caller must
// hold a SIWE session that IS the invited wallet account, and the invitation
// must be a live, wallet-typed, pending invite.
async function loadContext(
  request: Request,
  invitationId: string
): Promise<Loaded> {
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session?.user) {
    return {
      ok: false,
      status: 401,
      error: "Sign in with your wallet first.",
      code: "wallet_signin_required",
    };
  }

  const [invite] = await db
    .select({
      id: invitation.id,
      email: invitation.email,
      role: invitation.role,
      status: invitation.status,
      organizationId: invitation.organizationId,
      expiresAt: invitation.expiresAt,
    })
    .from(invitation)
    .where(eq(invitation.id, invitationId))
    .limit(1);

  if (!invite) {
    return {
      ok: false,
      status: 404,
      error: "Invitation not found",
      code: "not_found",
    };
  }
  if (!isWalletEmail(invite.email)) {
    return {
      ok: false,
      status: 400,
      error: "This invitation is not for a wallet account.",
      code: "not_wallet_invite",
    };
  }
  if (invite.status !== "pending") {
    return NOT_PENDING;
  }
  if (invite.expiresAt.getTime() < Date.now()) {
    return {
      ok: false,
      status: 410,
      error: "This invitation has expired.",
      code: "expired",
    };
  }
  // The session user must be the invited account.
  if (session.user.email.toLowerCase() !== invite.email.toLowerCase()) {
    return {
      ok: false,
      status: 403,
      error: "Sign in with the invited wallet to accept.",
      code: "wrong_account",
    };
  }

  // Inserted here without better-auth's hooks, so the same role rule applies.
  if (!isAssignableRole(invite.role ?? "member")) {
    return {
      ok: false,
      status: 400,
      error: INVITATION_ROLE_MESSAGE,
      code: "invalid_role",
    };
  }

  if (!(await hasActiveOwner(db, invite.organizationId))) {
    return NO_OWNER;
  }

  const address = walletAddressFromEmail(invite.email);
  if (!(address && isAddress(address))) {
    return {
      ok: false,
      status: 400,
      error: "Invitation address is invalid.",
      code: "invalid_address",
    };
  }

  return { ok: true, userId: session.user.id, invite, address };
}

export async function GET(
  request: Request,
  context: { params: Promise<{ invitationId: string }> }
): Promise<NextResponse> {
  try {
    const { invitationId } = await context.params;
    const loaded = await loadContext(request, invitationId);
    if (!loaded.ok) {
      return NextResponse.json(
        { error: loaded.error, code: loaded.code },
        { status: loaded.status }
      );
    }
    const message = await getInviteChallengeMessage(invitationId);
    return NextResponse.json({ message });
  } catch (error) {
    logSystemError(
      ErrorCategory.AUTH,
      "Failed to build wallet invite challenge",
      error,
      {
        endpoint: "/api/organizations/invitations/[invitationId]/wallet-accept",
      }
    );
    return NextResponse.json(
      { error: "Failed to start acceptance" },
      { status: 500 }
    );
  }
}

export async function POST(
  request: Request,
  context: { params: Promise<{ invitationId: string }> }
): Promise<NextResponse> {
  try {
    const { invitationId } = await context.params;
    const loaded = await loadContext(request, invitationId);
    if (!loaded.ok) {
      return NextResponse.json(
        { error: loaded.error, code: loaded.code },
        { status: loaded.status }
      );
    }

    const body = (await request.json().catch(() => ({}))) as {
      signature?: string;
    };
    const signature =
      typeof body.signature === "string" ? body.signature.trim() : "";
    if (!signature) {
      return NextResponse.json(
        {
          error: "A wallet signature is required.",
          code: "signature_required",
        },
        { status: 400 }
      );
    }

    const verified = await verifyInviteChallenge(
      invitationId,
      loaded.address,
      signature
    );
    if (!verified) {
      return NextResponse.json(
        { error: "Invalid wallet signature.", code: "signature_invalid" },
        { status: 401 }
      );
    }

    // The signature matched; join in one transaction (see joinByInvitation).
    try {
      await db.transaction((tx) =>
        joinByInvitation(tx, {
          invitationId,
          organizationId: loaded.invite.organizationId,
          userId: loaded.userId,
          role: loaded.invite.role ?? "member",
        })
      );
    } catch (error) {
      if (!(error instanceof InvitationClosed)) {
        throw error;
      }
      const refusal = CLOSED_REPLY[error.reason];
      return NextResponse.json(
        { error: refusal.error, code: refusal.code },
        { status: refusal.status }
      );
    }

    await recordAuditEvent({
      actor: {
        userId: loaded.userId,
        organizationId: loaded.invite.organizationId,
        authMethod: "session",
      },
      action: AUDIT_ACTIONS.memberJoined,
      resourceType: AUDIT_RESOURCE_TYPES.organization,
      resourceId: loaded.invite.organizationId,
      metadata: buildAuditMetadata(request),
    });

    return NextResponse.json({ ok: true });
  } catch (error) {
    logSystemError(
      ErrorCategory.AUTH,
      "Failed to accept wallet invitation",
      error,
      {
        endpoint: "/api/organizations/invitations/[invitationId]/wallet-accept",
      }
    );
    return NextResponse.json(
      { error: "Failed to accept invitation" },
      { status: 500 }
    );
  }
}
