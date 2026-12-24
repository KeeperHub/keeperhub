import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { mockGetSession, mockVerifyTOTP, mockUpdate } = vi.hoisted(() => ({
  mockGetSession: vi.fn(),
  mockVerifyTOTP: vi.fn(),
  mockUpdate: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: mockGetSession, verifyTOTP: mockVerifyTOTP } },
}));
vi.mock("@/lib/db", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: () => Promise.resolve([{ twoFactorEnabled: true }]),
        }),
      }),
    }),
    update: mockUpdate,
  },
}));
vi.mock("@/lib/security/audit-log", () => ({
  buildAuditMetadata: vi.fn(() => ({})),
  recordAuditEvent: vi.fn(() => Promise.resolve()),
}));

import { POST } from "@/app/api/user/totp/backup-codes/route";
import {
  checkDualFactorRateLimit,
  resetDualFactorRateLimitState,
  TOTP_ONLY_ACTION,
} from "@/lib/mfa/dual-factor-rate-limit";

const signIn = (id: string) =>
  mockGetSession.mockResolvedValue({
    user: { id, email: `${id}@example.com`, name: id },
  });

function post(code = "123456"): Promise<Response> {
  return POST(
    new Request("http://localhost/api/user/totp/backup-codes", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code }),
    })
  );
}

async function statuses(count: number, code?: string): Promise<number[]> {
  const seen: number[] = [];
  for (let i = 0; i < count; i++) {
    seen.push((await post(code)).status);
  }
  return seen;
}

describe("POST /api/user/totp/backup-codes (guess limit)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetDualFactorRateLimitState();
    vi.stubEnv("BETTER_AUTH_SECRET", "test-better-auth-secret-1234567890");
    signIn("user-1");
    mockUpdate.mockReturnValue({
      set: () => ({ where: () => Promise.resolve() }),
    });
    mockVerifyTOTP.mockRejectedValue(new Error("no"));
  });

  it("stops after 10 wrong codes, and changes no codes even with a right one", async () => {
    expect(await statuses(10)).toEqual(new Array(10).fill(401));

    mockVerifyTOTP.mockResolvedValue({});
    const response = await post();
    expect(response.status).toBe(429);
    expect(Number(response.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(mockVerifyTOTP).toHaveBeenCalledTimes(10);
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it("shares its count with enrolment", async () => {
    for (let i = 0; i < 10; i++) {
      checkDualFactorRateLimit("user-1", TOTP_ONLY_ACTION);
    }
    expect(await statuses(1)).toEqual([429]);
  });

  it("limits each user on their own", async () => {
    await statuses(11);
    signIn("user-2");
    expect(await statuses(1)).toEqual([401]);
  });

  it("starts over after a right code, and does not count an empty one", async () => {
    await statuses(9);
    expect(await statuses(3, " ")).toEqual([400, 400, 400]);
    mockVerifyTOTP.mockResolvedValueOnce({});
    expect(await statuses(1)).toEqual([200]);
    expect(await statuses(10)).toEqual(new Array(10).fill(401));
  });
});
