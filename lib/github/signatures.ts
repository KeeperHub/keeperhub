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

export type SetupResult =
  | "connected"
  | "forbidden"
  | "invalid"
  | "busy"
  | "error";

const SETUP_RESULTS: ReadonlySet<string> = new Set([
  "connected",
  "forbidden",
  "invalid",
  "busy",
  "error",
]);

type SetupResultPayload = {
  // Null when the install state could not be read, so no organization is known.
  organizationId: string | null;
  userId: string | null;
  result: SetupResult;
  expiresAt: number;
};

const SETUP_RESULT_TTL_MS = 5 * 60 * 1000;

const setupResultCodec = createSignedCookieCodec<SetupResultPayload>({
  cookieName: "github_setup_result",
  defaultTtlMs: SETUP_RESULT_TTL_MS,
  validatePayload: (payload) =>
    (payload.organizationId === null ||
      typeof payload.organizationId === "string") &&
    (payload.userId === null || typeof payload.userId === "string") &&
    SETUP_RESULTS.has(payload.result) &&
    typeof payload.expiresAt === "number",
  embedExpiry: true,
});

/**
 * The outcome of a GitHub install, kept server-side in a signed one-time cookie
 * so the settings page shows what really happened rather than what a URL says.
 */
export function setupResultCookie(
  organizationId: string | null,
  userId: string | null,
  result: SetupResult
): string {
  return setupResultCodec.buildSetCookie(
    setupResultCodec.encode(
      {
        organizationId,
        userId,
        result,
        expiresAt: Date.now() + SETUP_RESULT_TTL_MS,
      },
      stateSecret()
    )
  );
}

export function clearSetupResultCookie(): string {
  return setupResultCodec.buildClearCookie();
}

/** The install outcome for this organization and user, if one is waiting. */
export function readSetupResult(
  headers: Headers,
  organizationId: string,
  userId: string
): SetupResult | null {
  const raw = setupResultCodec.read(headers);
  if (!raw) {
    return null;
  }
  const decoded = setupResultCodec.decode(raw, stateSecret());
  if (!decoded.ok) {
    return null;
  }
  const { payload } = decoded;
  const forOrg =
    payload.organizationId === null ||
    payload.organizationId === organizationId;
  const forUser = payload.userId === null || payload.userId === userId;
  return forOrg && forUser ? payload.result : null;
}
