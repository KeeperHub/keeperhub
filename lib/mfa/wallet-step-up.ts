import { randomBytes } from "node:crypto";
import { symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto";
import { and, desc, eq, gt } from "drizzle-orm";
import { NextResponse } from "next/server";
import { isAddressEqual, recoverMessageAddress } from "viem";
import { isWalletEmail } from "@/lib/auth/wallet-constants";
import { db } from "@/lib/db";
import {
  twoFactor as twoFactorTable,
  users,
  verifications,
  walletAddress,
} from "@/lib/db/schema";
import { sendVerificationOTP } from "@/lib/email";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import {
  requireAuthenticatorCode,
  requireDualFactor,
  stepUpPreflight,
} from "@/lib/mfa/dual-factor";
import { resetDualFactor } from "@/lib/mfa/dual-factor-rate-limit";
import { constantTimeEquals, newSixDigitCode } from "@/lib/mfa/six-digit-code";
import {
  isAuthenticatorOnlyAction,
  resolveRequiredFactors,
  STEP_UP_CODE,
  type StepUpFactor,
} from "@/lib/mfa/step-up-policy";
import { checkStepUpTotp } from "@/lib/mfa/step-up-totp";
import { stripControlChars } from "@/lib/utils/control-chars";
import { generateId } from "@/lib/utils/id";

/**
 * Multi-factor step-up confirmation for sensitive actions.
 *
 * Email/TOTP users keep the existing dual-factor flow unchanged. Wallet (SIWE)
 * users prove identity with a fresh wallet signature, and per their
 * `step_up_policy` may additionally be required to pass TOTP and/or an email
 * OTP (sent to their verified step-up email). All required factors must be
 * satisfied in one request. Reuses the same security primitives as
 * dual-factor: OTPs encrypted at rest (symmetricEncrypt), constant-time
 * compares, TOTP verified against the encrypted secret, shared rate limiter.
 */

const NONCE_TTL_MINUTES = 5;
const EMAIL_OTP_TTL_MINUTES = 5;

export type StepUpError = {
  ok: false;
  status: 401 | 403 | 429 | 500 | 503;
  error: string;
  code:
    | typeof STEP_UP_CODE.FACTORS_REQUIRED
    | typeof STEP_UP_CODE.MFA_CODE_INVALID
    | "email_code_invalid"
    | "email_send_failed"
    | "server_misconfigured"
    | typeof STEP_UP_CODE.RATE_LIMITED
    | typeof STEP_UP_CODE.SIGNATURE_REQUIRED
    | typeof STEP_UP_CODE.WALLET_SIGNATURE_INVALID
    | "wallet_not_linked"
    | typeof STEP_UP_CODE.MFA_NOT_ENROLLED;
  retryAfter?: number;
  /** The message the wallet must sign (present when a signature is needed). */
  challenge?: string;
  /** Every factor the client must satisfy for this action. */
  required?: StepUpFactor[];
};
export type StepUpResult = { ok: true } | StepUpError;

export const AUTHENTICATOR_REQUIRED: StepUpError = {
  ok: false,
  status: 403,
  error: "Set up an authenticator app in your security settings first.",
  code: STEP_UP_CODE.MFA_NOT_ENROLLED,
};

// Render a step-up failure as JSON. Mirrors dualFactorErrorResponse, but also
// surfaces the wallet `challenge` and the full `required` factor set.
export function stepUpErrorResponse(error: StepUpError): NextResponse {
  const body: Record<string, unknown> = {
    error: error.error,
    code: error.code,
  };
  if (error.challenge) {
    body.challenge = error.challenge;
  }
  if (error.required) {
    body.required = error.required;
  }
  if (error.status === 429 && error.retryAfter !== undefined) {
    return NextResponse.json(body, {
      status: error.status,
      headers: { "Retry-After": String(error.retryAfter) },
    });
  }
  return NextResponse.json(body, { status: error.status });
}

function nonceIdentifier(userId: string, action: string): string {
  return `walletstepup:${action}:${userId}`;
}

function emailIdentifier(userId: string, action: string): string {
  return `mfa:${action}:${userId}`;
}

/**
 * The exact message the wallet signs, rebuilt by the server to verify it.
 * Scoped by action; detail lines name what is confirmed (e.g. a new wallet).
 */
export function buildStepUpMessage(
  action: string,
  nonce: string,
  details: readonly string[] = []
): string {
  const lines = details.map((line) =>
    stripControlChars(line, { replacement: " " })
  );
  return [
    "KeeperHub action confirmation",
    "",
    `Action: ${action}`,
    ...lines,
    `Nonce: ${nonce}`,
  ].join("\n");
}

type WalletContext = {
  walletAddressValue: string | null;
  hasTotp: boolean;
  totpSecret: string | null;
  stepUpEmail: string | null;
};

async function loadWalletContext(userId: string): Promise<WalletContext> {
  const [[wallet], [tf], [user]] = await Promise.all([
    db
      .select({ address: walletAddress.address })
      .from(walletAddress)
      .where(eq(walletAddress.userId, userId))
      .orderBy(desc(walletAddress.isPrimary))
      .limit(1),
    db
      .select({ secret: twoFactorTable.secret })
      .from(twoFactorTable)
      .where(eq(twoFactorTable.userId, userId))
      .limit(1),
    db
      .select({
        stepUpEmail: users.stepUpEmail,
      })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1),
  ]);
  return {
    walletAddressValue: wallet?.address ?? null,
    hasTotp: Boolean(tf),
    totpSecret: tf?.secret ?? null,
    stepUpEmail: user?.stepUpEmail ?? null,
  };
}

async function mintEmailOtp(
  userId: string,
  action: string,
  email: string,
  serverSecret: string
): Promise<boolean> {
  const otp = newSixDigitCode();
  const encrypted = await symmetricEncrypt({ key: serverSecret, data: otp });
  const identifier = emailIdentifier(userId, action);
  await db.transaction(async (tx) => {
    await tx
      .delete(verifications)
      .where(eq(verifications.identifier, identifier));
    await tx.insert(verifications).values({
      id: generateId(),
      identifier,
      value: encrypted,
      expiresAt: new Date(Date.now() + EMAIL_OTP_TTL_MINUTES * 60 * 1000),
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  });
  return await sendVerificationOTP({ email, otp, type: "confirm-action" });
}

async function mintNonce(
  userId: string,
  action: string,
  serverSecret: string,
  details: readonly string[]
): Promise<string> {
  const nonce = randomBytes(16).toString("hex");
  const encrypted = await symmetricEncrypt({ key: serverSecret, data: nonce });
  const identifier = nonceIdentifier(userId, action);
  await db.transaction(async (tx) => {
    await tx
      .delete(verifications)
      .where(eq(verifications.identifier, identifier));
    await tx.insert(verifications).values({
      id: generateId(),
      identifier,
      value: encrypted,
      expiresAt: new Date(Date.now() + NONCE_TTL_MINUTES * 60 * 1000),
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  });
  return buildStepUpMessage(action, nonce, details);
}

async function verifyWalletSignature(
  userId: string,
  action: string,
  signature: string,
  walletAddressValue: string,
  serverSecret: string,
  details: readonly string[]
): Promise<boolean> {
  const identifier = nonceIdentifier(userId, action);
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
    return false;
  }
  let nonce: string;
  try {
    nonce = await symmetricDecrypt({ key: serverSecret, data: row.value });
  } catch (err) {
    logSystemError(
      ErrorCategory.AUTH,
      "[WalletStepUp] Failed to decrypt nonce",
      err,
      { action }
    );
    return false;
  }
  if (!(signature.startsWith("0x") && walletAddressValue.startsWith("0x"))) {
    return false;
  }
  const message = buildStepUpMessage(action, nonce, details);
  let recovered: `0x${string}`;
  try {
    recovered = await recoverMessageAddress({
      message,
      signature: signature as `0x${string}`,
    });
  } catch {
    return false;
  }
  return isAddressEqual(recovered, walletAddressValue as `0x${string}`);
}

async function consumeWalletNonce(
  userId: string,
  action: string
): Promise<boolean> {
  const deleted = await db
    .delete(verifications)
    .where(
      and(
        eq(verifications.identifier, nonceIdentifier(userId, action)),
        gt(verifications.expiresAt, new Date())
      )
    )
    .returning({ id: verifications.id });
  return deleted.length > 0;
}

async function verifyEmailOtp(
  userId: string,
  action: string,
  emailOtp: string,
  serverSecret: string
): Promise<boolean> {
  const identifier = emailIdentifier(userId, action);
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
    return false;
  }
  let decrypted: string;
  try {
    decrypted = await symmetricDecrypt({ key: serverSecret, data: row.value });
  } catch (err) {
    logSystemError(
      ErrorCategory.AUTH,
      "[WalletStepUp] Failed to decrypt email OTP",
      err,
      { action }
    );
    return false;
  }
  if (!constantTimeEquals(decrypted, emailOtp)) {
    return false;
  }
  await db.delete(verifications).where(eq(verifications.id, row.id));
  return true;
}

async function requireWalletStepUp(args: {
  userId: string;
  action: string;
  signature?: string;
  code?: string;
  emailOtp?: string;
  details: readonly string[];
}): Promise<StepUpResult> {
  const { userId, action } = args;
  const ready = stepUpPreflight(userId, action);
  if (!ready.ok) {
    return ready;
  }
  const { serverSecret } = ready;

  const ctx = await loadWalletContext(userId);
  if (!ctx.walletAddressValue) {
    return {
      ok: false,
      status: 401,
      error: "No wallet is linked to this account.",
      code: "wallet_not_linked",
    };
  }

  const required = resolveRequiredFactors({
    isWalletUser: true,
    enrolled: {
      wallet: true,
      totp: ctx.hasTotp,
      email: Boolean(ctx.stepUpEmail),
    },
    action,
  });
  if (required.includes("totp") && !ctx.hasTotp) {
    return AUTHENTICATOR_REQUIRED;
  }

  const signature =
    typeof args.signature === "string" ? args.signature.trim() : "";
  const totpCode = typeof args.code === "string" ? args.code.trim() : "";
  const inboxCode =
    typeof args.emailOtp === "string" ? args.emailOtp.trim() : "";

  const needWallet = required.includes("wallet");
  const needTotp = required.includes("totp");
  const needEmail = required.includes("email");

  const missingWallet = needWallet && !signature;
  const missingTotp = needTotp && totpCode.length !== 6;
  const missingEmail = needEmail && inboxCode.length !== 6;

  // First pass: mint whatever challenges are missing and tell the client the
  // full factor set so it can collect all inputs at once.
  if (missingWallet || missingTotp || missingEmail) {
    let challenge: string | undefined;
    if (missingWallet) {
      challenge = await mintNonce(userId, action, serverSecret, args.details);
    }
    if (missingEmail && ctx.stepUpEmail) {
      const sent = await mintEmailOtp(
        userId,
        action,
        ctx.stepUpEmail,
        serverSecret
      );
      if (!sent) {
        return {
          ok: false,
          status: 503,
          error: "Failed to send confirmation email",
          code: "email_send_failed",
        };
      }
    }
    return {
      ok: false,
      status: 401,
      error: "Confirm this action to continue.",
      code: missingWallet
        ? STEP_UP_CODE.SIGNATURE_REQUIRED
        : STEP_UP_CODE.FACTORS_REQUIRED,
      challenge,
      required,
    };
  }

  // Verify every required factor; all must pass before consuming the nonce.
  if (needWallet) {
    const ok = await verifyWalletSignature(
      userId,
      action,
      signature,
      ctx.walletAddressValue,
      serverSecret,
      args.details
    );
    if (!ok) {
      return {
        ok: false,
        status: 401,
        error: "Invalid wallet signature.",
        code: STEP_UP_CODE.WALLET_SIGNATURE_INVALID,
      };
    }
  }
  if (needTotp) {
    const refused = await checkStepUpTotp({
      userId,
      action,
      code: totpCode,
      serverSecret,
      secret: ctx.totpSecret,
    });
    if (refused) {
      return refused;
    }
  }
  if (needEmail) {
    const ok = await verifyEmailOtp(userId, action, inboxCode, serverSecret);
    if (!ok) {
      return {
        ok: false,
        status: 401,
        error: "Invalid email code",
        code: "email_code_invalid",
      };
    }
  }

  // All factors verified. Atomically consume the wallet nonce via
  // DELETE...RETURNING so concurrent requests cannot double-succeed.
  if (needWallet) {
    const consumed = await consumeWalletNonce(userId, action);
    if (!consumed) {
      return {
        ok: false,
        status: 401,
        error: "Invalid wallet signature.",
        code: STEP_UP_CODE.WALLET_SIGNATURE_INVALID,
      };
    }
  }

  resetDualFactor(userId, action);
  return { ok: true };
}

type StepUpArgs = {
  userId: string;
  email: string;
  action: string;
  headers: Headers;
  /** TOTP code. */
  code?: string;
  /** Email OTP. */
  emailOtp?: string;
  /** Wallet signature over the step-up challenge (wallet users). */
  signature?: string;
  /** Lines the wallet signature also covers, naming what is confirmed. */
  details?: readonly string[];
};

/**
 * Unified step-up gate. Routes call this instead of `requireDualFactor`.
 * Email/TOTP users go through the unchanged dual-factor flow; wallet users go
 * through the multi-factor wallet path (signature + any opted-in factors).
 */
export function requireStepUp(args: StepUpArgs): Promise<StepUpResult> {
  if (isWalletEmail(args.email)) {
    return requireWalletStepUp({
      userId: args.userId,
      action: args.action,
      signature: args.signature,
      code: args.code,
      emailOtp: args.emailOtp,
      details: args.details ?? [],
    });
  }
  if (isAuthenticatorOnlyAction(args.action)) {
    return requireAuthenticatorCode({
      userId: args.userId,
      action: args.action,
      code: args.code,
    });
  }
  return requireDualFactor({
    userId: args.userId,
    email: args.email,
    action: args.action,
    code: args.code,
    emailOtp: args.emailOtp,
    headers: args.headers,
  });
}
