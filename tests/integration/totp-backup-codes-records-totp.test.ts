import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { mockVerifyTOTP, mockRecord, mockRate } = vi.hoisted(() => ({
  mockVerifyTOTP: vi.fn(),
  mockRecord: vi.fn(),
  mockRate: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({
  auth: {
    api: {
      getSession: vi.fn(async () => ({ user: { id: "user_1" } })),
      verifyTOTP: mockVerifyTOTP,
    },
  },
}));
vi.mock("@/lib/auth-anonymous-guard", () => ({
  isAnonymousUserShape: () => false,
}));
vi.mock("@/lib/db", () => {
  const select = () => ({
    from: () => ({
      where: () => ({ limit: async () => [{ twoFactorEnabled: true }] }),
    }),
  });
  const update = () => ({ set: () => ({ where: async () => undefined }) });
  return { db: { select, update } };
});
vi.mock("@/lib/security/audit-log", () => ({
  buildAuditMetadata: () => ({}),
  recordAuditEvent: vi.fn(),
}));
vi.mock("@/lib/mfa/step-up-totp", () => ({ recordAcceptedTotp: mockRecord }));
vi.mock("@/lib/mfa/dual-factor-rate-limit", () => ({
  checkDualFactorRateLimit: mockRate,
  resetDualFactor: vi.fn(),
}));

import { POST } from "@/app/api/user/totp/backup-codes/route";

function regenerate(code: string): Request {
  return new Request("http://localhost/api/user/totp/backup-codes", {
    method: "POST",
    body: JSON.stringify({ code }),
  });
}

describe("POST /api/user/totp/backup-codes records the authenticator code", () => {
  beforeEach(() => {
    vi.stubEnv("BETTER_AUTH_SECRET", "test-secret");
    mockVerifyTOTP.mockReset();
    mockRecord.mockReset();
    mockRate.mockReturnValue({ allowed: true });
  });

  it("refuses guesses past the rate limit without checking the code", async () => {
    mockRate.mockReturnValue({ allowed: false, retryAfter: 60 });
    const response = await POST(regenerate("123456"));
    expect(response.status).toBe(429);
    expect(mockVerifyTOTP).not.toHaveBeenCalled();
  });

  it("records an accepted code so it cannot pass a later step-up", async () => {
    mockVerifyTOTP.mockResolvedValue({ status: true });
    const response = await POST(regenerate("123456"));
    expect(response.status).toBe(200);
    expect(mockRecord).toHaveBeenCalledWith("user_1", "123456", "test-secret");
  });

  it("records nothing for a refused code", async () => {
    mockVerifyTOTP.mockRejectedValue(new Error("INVALID_CODE"));
    const response = await POST(regenerate("123456"));
    expect(response.status).toBe(401);
    expect(mockRecord).not.toHaveBeenCalled();
  });
});
