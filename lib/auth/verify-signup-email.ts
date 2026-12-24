export type VerifySignupEmailResult =
  | { ok: true }
  | { ok: false; error: string };

/** Confirm a sign-up: the emailed code plus the password typed with it. */
export async function verifySignupEmail(input: {
  email: string;
  otp: string;
  password: string;
}): Promise<VerifySignupEmailResult> {
  const response = await fetch("/api/auth/verify-signup-email", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  if (response.ok) {
    return { ok: true };
  }
  const body = (await response.json().catch(() => ({}))) as { error?: string };
  return { ok: false, error: body.error ?? "Verification failed" };
}
