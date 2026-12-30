import { randomInt, timingSafeEqual } from "node:crypto";
import { symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto";
import { and, eq, gt } from "drizzle-orm";
import { z } from "zod";
import { isWalletEmail } from "@/lib/auth/wallet-constants";
import { isDisposableEmailDomain } from "@/lib/auth-disposable-emails";
import { DISPOSABLE_EMAIL_REJECTION_MESSAGE } from "@/lib/auth-disposable-emails-message";
import { db } from "@/lib/db";
import { verifications } from "@/lib/db/schema";
import type { Tx } from "@/lib/db/tx";
import { sendVerificationOTP } from "@/lib/email";
import { consumeEmailCode } from "@/lib/mfa/consume-email-code";
import {
  checkDualFactorRateLimit,
  resetDualFactor,
} from "@/lib/mfa/dual-factor-rate-limit";
import { createSlidingWindowLimiter } from "@/lib/rate-limit/sliding-window";
import { HOUR_MS } from "@/lib/utils/duration";
import { generateId } from "@/lib/utils/id";

const NEW_EMAIL_OTP_TTL_MINUTES = 10;
const RATE_LIMIT_ACTION = "email_change_new";
const emailSchema = z.email();

const userSendLimiter = createSlidingWindowLimiter({
  limit: 5,
  windowMs: HOUR_MS,
});
const addressSendLimiter = createSlidingWindowLimiter({
  limit: 3,
  windowMs: HOUR_MS,
});

export type NewEmailSendLimit =
  | { allowed: true }
  | { allowed: false; retryAfter: number };

// Caps code sends per user and per target address.
export function checkNewEmailSendLimit(
  userId: string,
  newEmail: string
): NewEmailSendLimit {
  const byUser = userSendLimiter.check(userId);
  if (!byUser.allowed) {
    return { allowed: false, retryAfter: byUser.retryAfter };
  }
  const byAddress = addressSendLimiter.check(newEmail);
  if (!byAddress.allowed) {
    return { allowed: false, retryAfter: byAddress.retryAfter };
  }
  return { allowed: true };
}

// Test-only: wipe the send windows.
export function resetNewEmailSendLimits(): void {
  userSendLimiter.__reset();
  addressSendLimiter.__reset();
}

export type NewEmailValidation =
  | { ok: true; email: string }
  | { ok: false; error: string };

export function validateNewEmail(value: unknown): NewEmailValidation {
  const email = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!emailSchema.safeParse(email).success) {
    return { ok: false, error: "Enter a valid email address" };
  }
  if (isWalletEmail(email)) {
    return { ok: false, error: "This email domain is reserved." };
  }
  if (isDisposableEmailDomain(email)) {
    return { ok: false, error: DISPOSABLE_EMAIL_REJECTION_MESSAGE };
  }
  return { ok: true, email };
}

function identifierFor(userId: string): string {
  return `change-email:${userId}`;
}

// Mints a code bound to the target address and emails it to that address.
export async function sendNewEmailCode(
  userId: string,
  newEmail: string
): Promise<boolean> {
  const secret = process.env.BETTER_AUTH_SECRET;
  if (!secret) {
    return false;
  }
  const otp = randomInt(100_000, 999_999).toString();
  const value = await symmetricEncrypt({
    key: secret,
    data: JSON.stringify({ otp, email: newEmail }),
  });
  const identifier = identifierFor(userId);
  await db
    .delete(verifications)
    .where(eq(verifications.identifier, identifier));
  await db.insert(verifications).values({
    id: generateId(),
    identifier,
    value,
    expiresAt: new Date(Date.now() + NEW_EMAIL_OTP_TTL_MINUTES * 60 * 1000),
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  return await sendVerificationOTP({
    email: newEmail,
    otp,
    type: "change-email",
  });
}

function codesMatch(a: string, b: string): boolean {
  return (
    a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b))
  );
}

export type NewEmailCodeCheck =
  | { ok: true; rowId: string }
  | { ok: false; rateLimited: boolean };

// Checks the code without consuming it; call consumeNewEmailCode with the change.
export async function checkNewEmailCode(
  userId: string,
  newEmail: string,
  code: string
): Promise<NewEmailCodeCheck> {
  const secret = process.env.BETTER_AUTH_SECRET;
  if (!secret) {
    return { ok: false, rateLimited: false };
  }
  if (!checkDualFactorRateLimit(userId, RATE_LIMIT_ACTION).allowed) {
    return { ok: false, rateLimited: true };
  }
  const [row] = await db
    .select({ id: verifications.id, value: verifications.value })
    .from(verifications)
    .where(
      and(
        eq(verifications.identifier, identifierFor(userId)),
        gt(verifications.expiresAt, new Date())
      )
    )
    .limit(1);
  if (!row) {
    return { ok: false, rateLimited: false };
  }
  try {
    const stored = JSON.parse(
      await symmetricDecrypt({ key: secret, data: row.value })
    ) as { otp?: string; email?: string };
    if (stored.email === newEmail && codesMatch(stored.otp ?? "", code)) {
      return { ok: true, rowId: row.id };
    }
  } catch {
    return { ok: false, rateLimited: false };
  }
  return { ok: false, rateLimited: false };
}

// False when the code is already used: do not apply the change.
export async function consumeNewEmailCode(
  userId: string,
  rowId: string,
  tx: Tx
): Promise<boolean> {
  if (!(await consumeEmailCode(rowId, tx))) {
    return false;
  }
  resetDualFactor(userId, RATE_LIMIT_ACTION);
  return true;
}
