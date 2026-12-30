import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import {
  checkNewEmailCode,
  checkNewEmailSendLimit,
  consumeNewEmailCode,
  sendNewEmailCode,
  validateNewEmail,
} from "@/lib/auth/email-change";
import { db } from "@/lib/db";
import { accounts, users } from "@/lib/db/schema";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import {
  dualFactorErrorResponse,
  requireDualFactor,
} from "@/lib/mfa/dual-factor";
import {
  auditFromAuth,
  type DualAuthContext,
  getDualAuthContext,
} from "@/lib/middleware/auth-helpers";
import { deleteLockResponse, isDeleteLock } from "@/lib/org/delete-lock";
import { hasOpenDeleteRequest } from "@/lib/org/delete-request";
import {
  AUDIT_ACTIONS,
  AUDIT_RESOURCE_TYPES,
} from "@/lib/security/audit-actions";
import { buildAuditMetadata, recordAuditEvent } from "@/lib/security/audit-log";
import { getOrganizationWallet } from "@/lib/web3/wallet-helpers";

export async function GET(request: Request): Promise<NextResponse> {
  let authContext: DualAuthContext | null = null;
  try {
    authContext = await getDualAuthContext(request);
    if ("error" in authContext) {
      return NextResponse.json(
        { error: authContext.error },
        { status: authContext.status }
      );
    }

    const { userId, organizationId } = authContext;
    if (!userId) {
      return NextResponse.json(
        { error: "Auth context missing user. Please recreate the API key." },
        { status: 400 }
      );
    }

    const userData = await db.query.users.findFirst({
      where: eq(users.id, userId),
      columns: {
        id: true,
        name: true,
        email: true,
        image: true,
        isAnonymous: true,
      },
    });

    if (!userData) {
      return NextResponse.json({ error: "User not found" }, { status: 404 });
    }

    const userAccount = await db.query.accounts.findFirst({
      where: eq(accounts.userId, userId),
      columns: {
        providerId: true,
      },
    });

    let walletAddress: string | null = null;
    if (organizationId) {
      try {
        const wallet = await getOrganizationWallet(organizationId);
        walletAddress = wallet.walletAddress;
      } catch {
        walletAddress = null;
      }
    }

    return NextResponse.json({
      ...userData,
      providerId: userAccount?.providerId ?? null,
      walletAddress,
      organizationId: organizationId ?? null,
    });
  } catch (error) {
    logSystemError(ErrorCategory.DATABASE, "Failed to get user", error, {
      endpoint: "/api/user",
      operation: "get",
      ...auditFromAuth(authContext),
    });
    return NextResponse.json(
      {
        error: error instanceof Error ? error.message : "Failed to get user",
      },
      { status: 500 }
    );
  }
}

export async function PATCH(request: Request) {
  try {
    const session = await auth.api.getSession({
      headers: request.headers,
    });

    if (!session?.user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    // Check if user is an OAuth user (can't update profile)
    const userAccount = await db.query.accounts.findFirst({
      where: eq(accounts.userId, session.user.id),
      columns: {
        providerId: true,
      },
    });

    // Block updates for OAuth users (github, google, etc.)
    const oauthProviders = ["github", "google"];
    if (userAccount && oauthProviders.includes(userAccount.providerId)) {
      return NextResponse.json(
        { error: "Cannot update profile for OAuth users" },
        { status: 403 }
      );
    }

    const body = await request.json();
    const updates: { name?: string; email?: string } = {};

    if (body.name !== undefined) {
      updates.name = body.name;
    }
    if (body.email !== undefined) {
      updates.email = body.email;
    }
    const isEmailChange =
      updates.email !== undefined && updates.email !== session.user.email;
    if (isEmailChange) {
      // Before any code is emailed; a trigger holds it for later changes.
      if (await hasOpenDeleteRequest(session.user.id)) {
        return deleteLockResponse();
      }
      const validation = validateNewEmail(updates.email);
      if (!validation.ok) {
        return NextResponse.json({ error: validation.error }, { status: 400 });
      }
      updates.email = validation.email;
    }

    // Email change is account-takeover surface — if an attacker can
    // swap the email to one they control, every subsequent password-
    // reset path mints them a session as the victim. Require dual-
    // factor (TOTP + email OTP) for the email path specifically. Note:
    // the email OTP is sent to the CURRENT email so the attacker
    // cannot satisfy the inbox factor unless they already control it.
    // Name-only updates skip the gate (low risk, frequent).
    let newEmailRowId: string | null = null;
    if (isEmailChange && updates.email !== undefined) {
      const newEmailOtp =
        typeof body.newEmailOtp === "string" ? body.newEmailOtp.trim() : "";
      if (newEmailOtp.length !== 6) {
        // Mail the new-address code, then prompt for the existing factors.
        const limit = checkNewEmailSendLimit(session.user.id, updates.email);
        if (!limit.allowed) {
          return NextResponse.json(
            {
              error: "Too many attempts. Wait and try again.",
              code: "rate_limited",
            },
            {
              status: 429,
              headers: { "Retry-After": String(limit.retryAfter) },
            }
          );
        }
        const sent = await sendNewEmailCode(session.user.id, updates.email);
        if (!sent) {
          return NextResponse.json(
            {
              error: "Failed to send confirmation email",
              code: "email_send_failed",
            },
            { status: 503 }
          );
        }
        const prompt = await requireDualFactor({
          userId: session.user.id,
          email: session.user.email,
          action: "email_change",
          headers: request.headers,
        });
        if (!prompt.ok) {
          return dualFactorErrorResponse(prompt);
        }
      }
      const check = await checkNewEmailCode(
        session.user.id,
        updates.email,
        newEmailOtp
      );
      if (!check.ok) {
        return NextResponse.json(
          {
            error: check.rateLimited
              ? "Too many attempts. Wait and try again."
              : "Invalid or expired code for the new email address",
            code: "new_email_code_invalid",
          },
          { status: check.rateLimited ? 429 : 401 }
        );
      }
      newEmailRowId = check.rowId;
    }
    if (isEmailChange) {
      const dual = await requireDualFactor({
        userId: session.user.id,
        email: session.user.email,
        action: "email_change",
        code: typeof body.code === "string" ? body.code : undefined,
        emailOtp: typeof body.emailOtp === "string" ? body.emailOtp : undefined,
        headers: request.headers,
      });
      if (!dual.ok) {
        return dualFactorErrorResponse(dual);
      }
    }

    if (isEmailChange && updates.email !== undefined) {
      const existing = await db.query.users.findFirst({
        where: eq(users.email, updates.email),
        columns: { id: true },
      });
      if (existing) {
        return NextResponse.json(
          { error: "Email is already in use" },
          { status: 409 }
        );
      }
    }

    const applied = await db.transaction(async (tx) => {
      if (
        newEmailRowId &&
        !(await consumeNewEmailCode(session.user.id, newEmailRowId, tx))
      ) {
        return false;
      }
      await tx
        .update(users)
        .set(isEmailChange ? { ...updates, emailVerified: true } : updates)
        .where(eq(users.id, session.user.id));
      return true;
    });
    if (!applied) {
      return NextResponse.json(
        {
          error: "Invalid or expired code for the new email address",
          code: "new_email_code_invalid",
        },
        { status: 401 }
      );
    }

    if (isEmailChange) {
      await recordAuditEvent({
        actor: {
          userId: session.user.id,
          organizationId: null,
          authMethod: "session",
        },
        action: AUDIT_ACTIONS.emailChanged,
        resourceType: AUDIT_RESOURCE_TYPES.user,
        resourceId: session.user.id,
        before: { email: session.user.email },
        after: { email: updates.email },
        metadata: buildAuditMetadata(request),
      });
    }

    return NextResponse.json({ success: true });
  } catch (error) {
    if (isDeleteLock(error)) {
      return deleteLockResponse();
    }
    logSystemError(ErrorCategory.DATABASE, "Failed to update user", error, {
      endpoint: "/api/user",
      operation: "update",
    });
    return NextResponse.json(
      {
        error: error instanceof Error ? error.message : "Failed to update user",
      },
      { status: 500 }
    );
  }
}
