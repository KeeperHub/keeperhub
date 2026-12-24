import { APIError } from "better-auth/api";
import { NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/lib/auth";
import { withProvenPassword } from "@/lib/auth/unproven-signup";
import { HttpStatus } from "@/lib/http-status";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import { hashPassword } from "@/lib/password";
import { resolveClientIpFromHeaders } from "@/lib/security/login-risk";
import { checkVerifySignupEmailRateLimit } from "../_lib/verify-signup-email-rate-limit";

const bodySchema = z.object({
  email: z.string().trim().toLowerCase().min(1),
  otp: z.string().trim().min(1),
  // Better Auth's own sign-up bounds.
  password: z.string().min(8).max(128),
});

/**
 * Confirm a sign-up with the emailed code and the password typed next to it.
 * On an address nobody proved before, that password replaces whatever was set
 * earlier (see dropUnprovenSignInMethods). A verified account keeps its own.
 */
export async function POST(request: Request): Promise<NextResponse> {
  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      {
        error: "Email, code and a password of 8 to 128 characters are required",
        code: "bad_body",
      },
      { status: HttpStatus.BAD_REQUEST }
    );
  }
  const { email, otp, password } = parsed.data;

  const clientIp = resolveClientIpFromHeaders(request.headers) ?? "unknown";
  const rateLimit = checkVerifySignupEmailRateLimit(email, clientIp);
  if (!rateLimit.allowed) {
    return NextResponse.json(
      {
        error: "Too many attempts. Wait and try again.",
        code: "rate_limited",
        retryAfter: rateLimit.retryAfterSeconds,
      },
      {
        status: HttpStatus.TOO_MANY_REQUESTS,
        headers: { "Retry-After": String(rateLimit.retryAfterSeconds) },
      }
    );
  }

  try {
    await withProvenPassword(await hashPassword(password), () =>
      auth.api.verifyEmailOTP({
        body: { email, otp },
        headers: request.headers,
      })
    );
    return NextResponse.json({ ok: true });
  } catch (error) {
    if (error instanceof APIError && error.statusCode < 500) {
      return NextResponse.json(
        {
          error: error.body?.message ?? "Verification failed",
          code: error.body?.code ?? "verification_failed",
        },
        { status: error.statusCode }
      );
    }
    logSystemError(
      ErrorCategory.AUTH,
      "[verify-signup-email] Could not verify the email",
      error,
      { endpoint: "/api/auth/verify-signup-email" }
    );
    return NextResponse.json(
      { error: "Verification failed", code: "server_error" },
      { status: HttpStatus.INTERNAL_SERVER_ERROR }
    );
  }
}
