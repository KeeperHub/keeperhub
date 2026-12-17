import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { mockHandlerPost, mockRecord } = vi.hoisted(() => ({
  mockHandlerPost: vi.fn(),
  mockRecord: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ auth: { api: { getSession: vi.fn() } } }));
vi.mock("better-auth/next-js", () => ({
  toNextJsHandler: () => ({ GET: vi.fn(), POST: mockHandlerPost }),
}));
vi.mock("@/lib/mfa/step-up-totp", () => ({ recordAcceptedTotp: mockRecord }));

import { POST } from "@/app/api/auth/[...all]/route";

function verifyTotp(code: string): Request {
  return new Request("http://localhost:3000/api/auth/two-factor/verify-totp", {
    method: "POST",
    body: JSON.stringify({ code }),
  });
}

describe("auth route: the stock TOTP sign-in records its code", () => {
  beforeEach(() => {
    vi.stubEnv("BETTER_AUTH_SECRET", "test-secret");
    mockHandlerPost.mockReset();
    mockRecord.mockReset();
  });

  it("records an accepted code for the signed-in user", async () => {
    mockHandlerPost.mockResolvedValue(
      Response.json({ token: "t", user: { id: "user_1" } })
    );
    const response = await POST(verifyTotp("123456"));
    expect(response.status).toBe(200);
    expect(mockRecord).toHaveBeenCalledWith("user_1", "123456", "test-secret");
  });

  it("records nothing for a refused code or another path", async () => {
    mockHandlerPost.mockResolvedValue(
      Response.json({ code: "INVALID_CODE" }, { status: 401 })
    );
    await POST(verifyTotp("123456"));
    mockHandlerPost.mockResolvedValue(Response.json({ user: { id: "u" } }));
    await POST(
      new Request("http://localhost:3000/api/auth/sign-in/email", {
        method: "POST",
        body: JSON.stringify({ code: "123456" }),
      })
    );
    expect(mockRecord).not.toHaveBeenCalled();
  });
});

// The hook reads the user id from this reply; an upgrade that drops it fails here.
describe("better-auth verify-totp reply shape", () => {
  it("returns the signed-in user on both its success branches", () => {
    const source = readFileSync(
      join(
        process.cwd(),
        "node_modules/better-auth/dist/plugins/two-factor/verify-two-factor.mjs"
      ),
      "utf8"
    );
    expect(source.match(/user: parseUserOutput\(/g)).toHaveLength(2);
  });
});
