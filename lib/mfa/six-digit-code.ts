import { randomInt, timingSafeEqual } from "node:crypto";

/** A random 6-digit code for an email or step-up check. */
export function newSixDigitCode(): string {
  return randomInt(100_000, 1_000_000).toString();
}

/** Compares two strings in constant time; different lengths never match. */
export function constantTimeEquals(a: string, b: string): boolean {
  return (
    a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b))
  );
}
