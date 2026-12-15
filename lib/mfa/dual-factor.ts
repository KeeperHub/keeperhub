import { symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto";
import { and, eq, gt } from "drizzle-orm";
import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { verifications } from "@/lib/db/schema";
import { sendVerificationOTP } from "@/lib/email";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import {
  checkDualFactorRateLimit,
  resetDualFactor,
} from "@/lib/mfa/dual-factor-rate-limit";
import { constantTimeEquals, newSixDigitCode } from "@/lib/mfa/six-digit-code";
import { STEP_UP_CODE } from "@/lib/mfa/step-up-policy";
import { checkStepUpTotp } from "@/lib/mfa/step-up-totp";
import { generateId } from "@/lib/utils/id";

/**
 * Constant-time compare for 6-digit OTP values. Both sides are
 * Buffer-encoded under the same charset; length check up front
 * because timingSafeEqual throws on mismatched lengths.
 */
/**
 * Dual-factor gate for the highest-risk actions. Both factors must
 * succeed in the same request before the action runs:
 *
 *  1. TOTP (`code` field): proves possession of the user's authenticator
 *     secret. Verified session-lessly against the user's two_factor row
 *     via checkStepUpTotp, which records the time step (see comment at the
 *     verify call for why we can not call auth.api.verifyTOTP from this gate).
 *  2. Email OTP (`emailOtp` field): proves control of the user's
 *     inbox. Stored encrypted in verifications, identified by
 *     `mfa:<action>:<userId>`, 5-minute TTL.
 *
 * Flow:
 *   - First call with neither code present: server mints + emails the
 *     OTP, returns ok=false code=factors_required so the client can
 *     reveal the dual input.
 *   - Subsequent call with both codes: server verifies and consumes
 *     the email OTP row, verifies the TOTP, returns ok=true.
 *   - Either code wrong: returns ok=false with a specific code so the
 *     client can prompt for the right field.
 *
 * The email OTP is encrypted with BETTER_AUTH_SECRET on store and
 * decrypted on compare; a DB-read attacker can't extract a live code
 * without the server secret.
 */

const EMAIL_OTP_TTL_MINUTES = 5;

export type DualFactorOk = { ok: true };
export type DualFactorError = {
  ok: false;
  status: 401 | 429 | 500 | 503;
  error: string;
  code:
    | typeof STEP_UP_CODE.FACTORS_REQUIRED
    | typeof STEP_UP_CODE.MFA_CODE_INVALID
    | "email_code_invalid"
    | "email_send_failed"
    | "server_misconfigured"
    | typeof STEP_UP_CODE.RATE_LIMITED;
  retryAfter?: number;
};
export type DualFactorResult = DualFactorOk | DualFactorError;

// Render a requireDualFactor failure as a JSON response. On the rate-limit
// 429 it surfaces the standard Retry-After header so callers don't drop the
// retry hint. This is an anti-abuse limiter, so no remaining-budget headers.
export function dualFactorErrorResponse(error: DualFactorError): NextResponse {
  return NextResponse.json(
    { error: error.error, code: error.code },
    error.status === 429 && error.retryAfter !== undefined
      ? {
          status: error.status,
          headers: { "Retry-After": String(error.retryAfter) },
        }
      : { status: error.status }
  );
}

type DualFactorArgs = {
  userId: string;
  email: string;
  action: string;
  code?: string;
  emailOtp?: string;
  headers: Headers;
};

function identifierFor(userId: string, action: string): string {
  return `mfa:${action}:${userId}`;
}

type PreflightPassed = { ok: true; serverSecret: string };

/** The server secret, then the rate limit; every call counts, a success resets it. */
export function stepUpPreflight(
  userId: string,
  action: string
): PreflightPassed | DualFactorError {
  const serverSecret = process.env.BETTER_AUTH_SECRET;
  if (!serverSecret) {
    logSystemError(
      ErrorCategory.CONFIGURATION,
      "[DualFactor] BETTER_AUTH_SECRET is not configured",
      new Error("BETTER_AUTH_SECRET missing"),
      { action }
    );
    return {
      ok: false,
      status: 500,
      error: "Server misconfigured",
      code: "server_misconfigured",
    };
  }
  const rateLimit = checkDualFactorRateLimit(userId, action);
  if (!rateLimit.allowed) {
    return {
      ok: false,
      status: 429,
      error: "Too many attempts. Wait and try again.",
      code: STEP_UP_CODE.RATE_LIMITED,
      retryAfter: rateLimit.retryAfter,
    };
  }
  return { ok: true, serverSecret };
}

export async function requireDualFactor(
  args: DualFactorArgs
): Promise<DualFactorResult> {
  const { userId, email, action, code, emailOtp } = args;
  const ready = stepUpPreflight(userId, action);
  if (!ready.ok) {
    return ready;
  }
  const { serverSecret } = ready;

  const totpCode = typeof code === "string" ? code.trim() : "";
  const inboxCode = typeof emailOtp === "string" ? emailOtp.trim() : "";
  const bothPresent = totpCode.length === 6 && inboxCode.length === 6;

  // Any call that doesn't carry both 6-digit codes mints a fresh
  // email OTP, emails it, and returns factors_required. The client
  // can submit empty codes on first render to trigger the email,
  // then submit again with both codes filled in. Resubmitting with
  // one missing code re-issues the email rather than returning a
  // narrow "you forgot the other field" error, since fewer client
  // states to model, and the user always sees the same prompt.
  if (!bothPresent) {
    const otp = newSixDigitCode();
    const encrypted = await symmetricEncrypt({
      key: serverSecret,
      data: otp,
    });
    const expiresAt = new Date(Date.now() + EMAIL_OTP_TTL_MINUTES * 60 * 1000);
    const identifier = identifierFor(userId, action);

    // Replace any in-flight OTP for the same (user, action) so the
    // most recent code is the only one accepted.
    await db
      .delete(verifications)
      .where(eq(verifications.identifier, identifier));
    await db.insert(verifications).values({
      id: generateId(),
      identifier,
      value: encrypted,
      expiresAt,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const sent = await sendVerificationOTP({
      email,
      otp,
      type: "confirm-action",
    });
    if (!sent) {
      return {
        ok: false,
        status: 503,
        error: "Failed to send confirmation email",
        code: "email_send_failed",
      };
    }
    return {
      ok: false,
      status: 401,
      error:
        "Enter the 6-digit code from your authenticator app and the code emailed to you.",
      code: STEP_UP_CODE.FACTORS_REQUIRED,
    };
  }

  // Session-less TOTP verify against the user's two_factor row. We can't
  // call auth.api.verifyTOTP from this gate: the OAuth-MFA finalize path
  // runs after interceptOauthCallback has destroyed the session, leaving
  // only the pending_oauth_mfa cookie — verifyTOTP requires either an
  // active session or the TWO_FACTOR_COOKIE_NAME cookie, neither of
  // which exists here. Same approach as the strict-signin route.
  const totpRefused = await checkStepUpTotp({
    userId,
    action,
    code: totpCode,
    serverSecret,
  });
  if (totpRefused !== null) {
    return totpRefused;
  }

  const identifier = identifierFor(userId, action);
  const [row] = await db
    .select({ id: verifications.id, value: verifications.value })
    .from(verifications)
    .where(
      and(
        eq(verifications.identifier, identifier),
        gt(verifications.expiresAt, new Date())
      )
    )
    .limit(1);
  if (!row) {
    return {
      ok: false,
      status: 401,
      error: "Email code expired. Request a new one.",
      code: "email_code_invalid",
    };
  }
  let decrypted: string;
  try {
    decrypted = await symmetricDecrypt({ key: serverSecret, data: row.value });
  } catch (err) {
    logSystemError(
      ErrorCategory.AUTH,
      "[DualFactor] Failed to decrypt stored email OTP",
      err,
      { action, identifier }
    );
    return {
      ok: false,
      status: 500,
      error: "Server misconfigured",
      code: "server_misconfigured",
    };
  }
  if (!constantTimeEquals(decrypted, inboxCode)) {
    return {
      ok: false,
      status: 401,
      error: "Invalid email code",
      code: "email_code_invalid",
    };
  }

  // Single-use: consume the row once both factors match. Subsequent
  // calls for the same (user, action) must mint a new code.
  await db.delete(verifications).where(eq(verifications.id, row.id));
  resetDualFactor(userId, action);
  return { ok: true };
}

type AuthenticatorCodeArgs = {
  userId: string;
  action: string;
  code?: string;
};

/**
 * Authenticator-only step-up for email and OAuth accounts: no emailed code.
 * A call without a 6-digit code asks for it and sends nothing.
 */
export async function requireAuthenticatorCode(
  args: AuthenticatorCodeArgs
): Promise<DualFactorResult> {
  const { userId, action } = args;
  const ready = stepUpPreflight(userId, action);
  if (!ready.ok) {
    return ready;
  }
  const totpCode = typeof args.code === "string" ? args.code.trim() : "";
  if (totpCode.length !== 6) {
    return {
      ok: false,
      status: 401,
      error: "Enter the 6-digit code from your authenticator app.",
      code: STEP_UP_CODE.FACTORS_REQUIRED,
    };
  }
  const totpRefused = await checkStepUpTotp({
    userId,
    action,
    code: totpCode,
    serverSecret: ready.serverSecret,
  });
  if (totpRefused !== null) {
    return totpRefused;
  }
  resetDualFactor(userId, action);
  return { ok: true };
}
