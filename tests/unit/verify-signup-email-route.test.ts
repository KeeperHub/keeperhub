import { APIError } from "better-auth/api";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  verify: vi.fn(),
  proven: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({
  auth: { api: { verifyEmailOTP: mocks.verify } },
}));
vi.mock("@/lib/auth/unproven-signup", () => ({
  withProvenPassword: (hash: string, verify: () => Promise<unknown>) => {
    mocks.proven(hash);
    return verify();
  },
}));
vi.mock("@/lib/password", () => ({
  hashPassword: (password: string) => Promise.resolve(`hash:${password}`),
}));
vi.mock("@/lib/security/login-risk", () => ({
  resolveClientIpFromHeaders: (headers: Headers) => headers.get("x-test-ip"),
}));
vi.mock("@/lib/logging", () => ({
  ErrorCategory: { AUTH: "auth" },
  logSystemError: vi.fn(),
}));

import { __resetVerifySignupEmailRateLimit } from "@/app/api/auth/_lib/verify-signup-email-rate-limit";
import { POST } from "@/app/api/auth/verify-signup-email/route";

function post(body: unknown, ip = "203.0.113.7"): Promise<Response> {
  return POST(
    new Request("http://localhost/api/auth/verify-signup-email", {
      method: "POST",
      headers: { "x-test-ip": ip },
      body: JSON.stringify(body),
    })
  );
}

const VALID = {
  email: " Ada@Example.com ",
  otp: "123456",
  password: "pass-word-1",
};

describe("POST /api/auth/verify-signup-email", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __resetVerifySignupEmailRateLimit();
    mocks.verify.mockResolvedValue({ status: true });
  });

  it("verifies the code with the typed password as the proven one", async () => {
    const response = await post(VALID);

    expect(response.status).toBe(200);
    expect(mocks.proven).toHaveBeenCalledWith("hash:pass-word-1");
    expect(mocks.verify).toHaveBeenCalledWith(
      expect.objectContaining({
        body: { email: "ada@example.com", otp: "123456" },
      })
    );
  });

  it.each([
    ["no password", { ...VALID, password: undefined }],
    ["a short password", { ...VALID, password: "short" }],
    ["no code", { ...VALID, otp: "" }],
    ["no email", { ...VALID, email: "" }],
    ["no body", null],
  ])("refuses %s without using up the code", async (_name, body) => {
    expect((await post(body)).status).toBe(400);
    expect(mocks.verify).not.toHaveBeenCalled();
  });

  it("passes on the library's refusal of a wrong code", async () => {
    mocks.verify.mockRejectedValue(
      new APIError("BAD_REQUEST", {
        message: "Invalid OTP",
        code: "INVALID_OTP",
      })
    );
    const response = await post(VALID);

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "Invalid OTP",
      code: "INVALID_OTP",
    });
  });

  it("does not leak an unexpected error", async () => {
    mocks.verify.mockRejectedValue(new Error("db password=secret"));
    const response = await post(VALID);

    expect(response.status).toBe(500);
    expect(JSON.stringify(await response.json())).not.toContain("secret");
  });

  it("limits attempts per email and address, so a stranger cannot lock it", async () => {
    for (let i = 0; i < 10; i++) {
      await post(VALID);
    }
    mocks.verify.mockClear();
    const response = await post(VALID);

    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBeTruthy();
    expect(mocks.verify).not.toHaveBeenCalled();
    expect((await post(VALID, "203.0.113.9")).status).toBe(200);
  });
});
