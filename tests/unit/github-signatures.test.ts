import { createHmac } from "node:crypto";
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  decodeInstallState,
  encodeInstallState,
  isValidWebhookSignature,
  readSetupResult,
  setupResultCookie,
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

describe("install result cookie", () => {
  beforeAll(() => {
    vi.stubEnv("BETTER_AUTH_SECRET", "state-secret");
  });

  function headersFor(setCookie: string): Headers {
    return new Headers({ cookie: setCookie.split(";")[0] });
  }

  it("is read back for the organization and user it was written for", () => {
    const cookie = setupResultCookie("org_a", "alice", "connected");
    expect(readSetupResult(headersFor(cookie), "org_a", "alice")).toBe(
      "connected"
    );
  });

  it("says nothing on another organization or to another user", () => {
    const cookie = setupResultCookie("org_a", "alice", "connected");
    expect(readSetupResult(headersFor(cookie), "org_b", "alice")).toBeNull();
    expect(readSetupResult(headersFor(cookie), "org_a", "bob")).toBeNull();
  });

  it("ignores a cookie that was not signed by the server", () => {
    const payload = Buffer.from(
      JSON.stringify({
        organizationId: "org_a",
        userId: "alice",
        result: "connected",
        expiresAt: Date.now() + 60_000,
      })
    ).toString("base64url");
    const headers = new Headers({
      cookie: `github_setup_result=${payload}.bogus`,
    });
    expect(readSetupResult(headers, "org_a", "alice")).toBeNull();
  });
});
