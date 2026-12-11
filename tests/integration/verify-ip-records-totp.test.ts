import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { mockAccept } = vi.hoisted(() => ({ mockAccept: vi.fn() }));

vi.mock("@/lib/db", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({ limit: async () => [{ secret: "totp-secret" }] }),
      }),
    }),
  },
}));
vi.mock("@/lib/pending-ip-cookie", () => ({
  buildPendingIpClearCookie: vi.fn(),
  readPendingIpCookie: () => "cookie",
  decodePendingIpCookie: () => ({
    ok: true,
    payload: { userId: "user_1", email: "u@example.com", ip: "1.2.3.4" },
  }),
}));
vi.mock("@/lib/security/login-risk", () => ({
  buildRiskFlagsJsonForIp: vi.fn(),
  cacheTrustedCountry: vi.fn(),
  logIpVerify: vi.fn(),
  resolveClientIpFromHeaders: () => "1.2.3.4",
}));
vi.mock("@/lib/mfa/dual-factor-rate-limit", () => ({
  checkDualFactorRateLimit: () => ({ allowed: true }),
  resetDualFactor: vi.fn(),
}));
vi.mock("@/lib/mfa/step-up-totp", () => ({ acceptSignInTotp: mockAccept }));

import { POST } from "@/app/api/user/verify-ip/route";

describe("POST /api/user/verify-ip checks and records the authenticator code", () => {
  beforeEach(() => {
    vi.stubEnv("BETTER_AUTH_SECRET", "test-secret");
    mockAccept.mockReset();
  });

  it("passes the cookie's user to acceptSignInTotp", async () => {
    mockAccept.mockResolvedValue(false);
    const response = await POST(
      new Request("http://localhost/api/user/verify-ip", {
        method: "POST",
        body: JSON.stringify({ code: "654321", emailOtp: "123456" }),
      })
    );
    expect(response.status).toBe(401);
    expect(mockAccept).toHaveBeenCalledWith({
      userId: "user_1",
      secret: "totp-secret",
      code: "654321",
      serverSecret: "test-secret",
    });
  });
});
