import { and, eq, isNull, lt, or, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { twoFactor as twoFactorTable } from "@/lib/db/schema";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import {
  isAuthenticatorOnlyAction,
  STEP_UP_CODE,
} from "@/lib/mfa/step-up-policy";
import { matchUserTotpStep } from "@/lib/security/totp-verify";

const STEP_UP_TOTP = {
  OK: "ok",
  INVALID: "invalid",
  REUSED: "reused",
} as const;

type StepUpTotpResult = (typeof STEP_UP_TOTP)[keyof typeof STEP_UP_TOTP];

type StepUpTotpArgs = {
  userId: string;
  action: string;
  code: string;
  serverSecret: string;
  /** The encrypted secret when the caller has loaded it; read otherwise. */
  secret?: string | null;
};

const TOTP_REUSED_MESSAGE =
  "This authenticator code was already used. Wait for the next one.";

/** The refusal every step-up returns for a wrong or reused code. */
type TotpRefusal = {
  ok: false;
  status: 401;
  error: string;
  code: typeof STEP_UP_CODE.MFA_CODE_INVALID;
};

async function loadSecret(userId: string): Promise<string | null> {
  const [row] = await db
    .select({ secret: twoFactorTable.secret })
    .from(twoFactorTable)
    .where(eq(twoFactorTable.userId, userId))
    .limit(1);
  return row?.secret ?? null;
}

/** Records an accepted authenticator code's time step; never lowers it. */
async function recordTotpStep(userId: string, step: number): Promise<void> {
  const column = twoFactorTable.lastStepUpStep;
  await db
    .update(twoFactorTable)
    .set({ lastStepUpStep: sql`greatest(coalesce(${column}, 0), ${step})` })
    .where(eq(twoFactorTable.userId, userId));
}

type SignInTotpArgs = {
  userId: string;
  secret: string;
  code: string;
  serverSecret: string;
};

/** Matches a sign-in authenticator code and records its step. */
export async function acceptSignInTotp(args: SignInTotpArgs): Promise<boolean> {
  const step = await matchUserTotpStep(
    args.secret,
    args.code,
    args.serverSecret
  );
  if (step === null) {
    return false;
  }
  await recordTotpStep(args.userId, step);
  return true;
}

/** Records the step of a code another verifier accepted; logs, never throws. */
export async function recordAcceptedTotp(
  userId: string,
  code: string,
  serverSecret: string
): Promise<void> {
  try {
    const secret = await loadSecret(userId);
    if (secret) {
      await acceptSignInTotp({ userId, secret, code, serverSecret });
    }
  } catch (error) {
    // The code stays usable for a step-up until recorded, so alert on it.
    logSystemError(
      ErrorCategory.AUTH,
      "[StepUp] Could not record an accepted authenticator code",
      error
    );
  }
}

/**
 * Checks a step-up authenticator code and records its time step. Actions that
 * rest on the authenticator alone refuse a step already used by any step-up.
 */
export async function checkStepUpTotp(
  args: StepUpTotpArgs
): Promise<TotpRefusal | null> {
  const result = await verifyStepUpTotp(args);
  if (result === STEP_UP_TOTP.OK) {
    return null;
  }
  return {
    ok: false,
    status: 401,
    error:
      result === STEP_UP_TOTP.REUSED
        ? TOTP_REUSED_MESSAGE
        : "Invalid authenticator code",
    code: STEP_UP_CODE.MFA_CODE_INVALID,
  };
}

async function verifyStepUpTotp(
  args: StepUpTotpArgs
): Promise<StepUpTotpResult> {
  const secret =
    args.secret === undefined ? await loadSecret(args.userId) : args.secret;
  const step = secret
    ? await matchUserTotpStep(secret, args.code, args.serverSecret)
    : null;
  if (step === null) {
    return STEP_UP_TOTP.INVALID;
  }
  const column = twoFactorTable.lastStepUpStep;
  const mine = eq(twoFactorTable.userId, args.userId);
  if (isAuthenticatorOnlyAction(args.action)) {
    const fresh = await db
      .update(twoFactorTable)
      .set({ lastStepUpStep: step })
      .where(and(mine, or(isNull(column), lt(column, step))))
      .returning({ id: twoFactorTable.id });
    return fresh.length > 0 ? STEP_UP_TOTP.OK : STEP_UP_TOTP.REUSED;
  }
  await recordTotpStep(args.userId, step);
  return STEP_UP_TOTP.OK;
}
