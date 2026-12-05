"use client";

import { signStepUpChallenge } from "@/lib/wallet/step-up-client";

/** A refusal from the server, with its code (e.g. "no_active_owner"). */
export class WalletInviteRefused extends Error {
  readonly code: string | undefined;

  constructor(message: string, code: string | undefined) {
    super(message);
    this.code = code;
  }
}

async function refusal(
  response: Response,
  fallback: string
): Promise<WalletInviteRefused> {
  const data = (await response.json().catch(() => ({}))) as {
    error?: string;
    code?: string;
  };
  // The route's 404 carries no code.
  const code = data.code ?? (response.status === 404 ? "not_found" : undefined);
  return new WalletInviteRefused(data.error ?? fallback, code);
}

/**
 * Accept a wallet (SIWE) org invitation: fetch the sign-to-join challenge,
 * sign it with the connected wallet, and post the signature. The caller must
 * already be signed in as the invited wallet account; the server verifies both.
 * Resolves on success and throws with a user-facing message otherwise.
 */
export async function acceptWalletInvite(invitationId: string): Promise<void> {
  const base = `/api/organizations/invitations/${invitationId}/wallet-accept`;

  const challengeRes = await fetch(base, { cache: "no-store" });
  if (!challengeRes.ok) {
    throw await refusal(challengeRes, "Couldn't start acceptance.");
  }
  const { message } = (await challengeRes.json()) as { message: string };

  const signature = await signStepUpChallenge(message);

  const acceptRes = await fetch(base, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ signature }),
  });
  if (!acceptRes.ok) {
    throw await refusal(acceptRes, "Couldn't accept the invitation.");
  }
}
