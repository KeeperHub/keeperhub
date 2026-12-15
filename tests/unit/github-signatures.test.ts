import { createHmac } from "node:crypto";
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  decodeInstallState,
  encodeInstallState,
  isValidWebhookSignature,
} from "@/lib/github/signatures";

const SECRET = "webhook-secret";
const BODY = JSON.stringify({ action: "opened" });

function sign(body: string, secret: string): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

describe("isValidWebhookSignature", () => {
  it("accepts GitHub's signature of the exact body", () => {
    expect(isValidWebhookSignature(BODY, sign(BODY, SECRET), SECRET)).toBe(
      true
    );
  });

  it("rejects a missing, malformed, foreign or stale signature", () => {
    expect(isValidWebhookSignature(BODY, null, SECRET)).toBe(false);
    expect(isValidWebhookSignature(BODY, "sha1=abc", SECRET)).toBe(false);
    expect(isValidWebhookSignature(BODY, "sha256=zz", SECRET)).toBe(false);
    expect(isValidWebhookSignature(BODY, sign(BODY, "other"), SECRET)).toBe(
      false
    );
    expect(
      isValidWebhookSignature(`${BODY} `, sign(BODY, SECRET), SECRET)
    ).toBe(false);
  });
});

describe("install state", () => {
  beforeAll(() => {
    vi.stubEnv("BETTER_AUTH_SECRET", "state-secret");
  });

  it("round-trips the organization and user", () => {
    const state = encodeInstallState("org_1", "user_1");
    expect(decodeInstallState(state)).toMatchObject({
      organizationId: "org_1",
      userId: "user_1",
    });
  });

  it("rejects a state edited to name another organization", () => {
    const state = encodeInstallState("org_1", "user_1");
    const [payload, mac] = state.split(".");
    const forged = Buffer.from(
      Buffer.from(payload, "base64url").toString().replace("org_1", "org_2")
    ).toString("base64url");
    expect(decodeInstallState(`${forged}.${mac}`)).toBeNull();
  });

  it("rejects an expired state", () => {
    vi.useFakeTimers();
    try {
      const state = encodeInstallState("org_1", "user_1");
      vi.advanceTimersByTime(31 * 60 * 1000);
      expect(decodeInstallState(state)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
