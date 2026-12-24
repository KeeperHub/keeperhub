import {
  createEmailIpLimiter,
  type RateLimitResult,
} from "@/lib/rate-limit/fixed-window";

// Better Auth's own limiter covers only its catch-all routes. A code allows
// three tries, so this leaves room for a few resends.
const limiter = createEmailIpLimiter({
  emailMax: 10,
  ipMax: 30,
  windowMs: 15 * 60 * 1000,
});

export function checkVerifySignupEmailRateLimit(
  email: string,
  ip: string
): RateLimitResult {
  // Per email and address: a stranger's tries must not lock the owner out.
  return limiter.check(`${email}|${ip}`, ip);
}

/** Test-only hook to reset all counters between unit tests. */
export function __resetVerifySignupEmailRateLimit(): void {
  limiter.__reset();
}
