import { createHmac, timingSafeEqual } from "node:crypto";
import { createSignedCookieCodec } from "@/lib/signed-cookie";

const SIGNATURE_PREFIX = "sha256=";

/** Checks GitHub's X-Hub-Signature-256 header against the raw body. */
export function isValidWebhookSignature(
  rawBody: string,
  header: string | null,
  secret: string
): boolean {
  if (!header?.startsWith(SIGNATURE_PREFIX)) {
    return false;
  }
  const expected = createHmac("sha256", secret).update(rawBody).digest();
  let received: Buffer;
  try {
    received = Buffer.from(header.slice(SIGNATURE_PREFIX.length), "hex");
  } catch {
    return false;
  }
  return (
    received.length === expected.length && timingSafeEqual(received, expected)
  );
}

export type InstallState = {
  organizationId: string;
  userId: string;
  expiresAt: number;
};

const INSTALL_STATE_TTL_MS = 30 * 60 * 1000;

const installStateCodec = createSignedCookieCodec<InstallState>({
  cookieName: "github_install_state",
  defaultTtlMs: INSTALL_STATE_TTL_MS,
  validatePayload: (payload) =>
    typeof payload.organizationId === "string" &&
    typeof payload.userId === "string" &&
    typeof payload.expiresAt === "number",
  embedExpiry: true,
});

function stateSecret(): string {
  const secret = process.env.BETTER_AUTH_SECRET;
  if (!secret) {
    throw new Error("BETTER_AUTH_SECRET is not set");
  }
  return secret;
}

/** The state carried through the GitHub install, binding it to one org and user. */
export function encodeInstallState(
  organizationId: string,
  userId: string
): string {
  return installStateCodec.encode(
    { organizationId, userId, expiresAt: Date.now() + INSTALL_STATE_TTL_MS },
    stateSecret()
  );
}

export function decodeInstallState(value: string): InstallState | null {
  const result = installStateCodec.decode(value, stateSecret());
  return result.ok ? result.payload : null;
}
