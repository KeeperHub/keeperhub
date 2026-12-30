import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const m = vi.hoisted(() => ({
  getSession: vi.fn(),
  findAccount: vi.fn(),
  findUser: vi.fn(),
  set: vi.fn(),
  requireDualFactor: vi.fn(),
  sendNewEmailCode: vi.fn(),
  checkNewEmailCode: vi.fn(),
  consumeNewEmailCode: vi.fn(),
  recordAuditEvent: vi.fn(),
  hasOpenDeleteRequest: vi.fn(),
}));
vi.mock("@/lib/org/delete-request", () => ({
  hasOpenDeleteRequest: m.hasOpenDeleteRequest,
}));

vi.mock("@/lib/auth", () => ({ auth: { api: { getSession: m.getSession } } }));
vi.mock("@/lib/db", () => ({
  db: {
    query: {
      accounts: { findFirst: m.findAccount },
      users: { findFirst: m.findUser },
    },
    transaction: (work: (tx: unknown) => unknown) =>
      work({
        update: () => ({ set: (v: unknown) => ({ where: () => m.set(v) }) }),
      }),
  },
}));
vi.mock("@/lib/db/schema", () => ({
  accounts: { userId: "user_id" },
  users: { id: "id", email: "email" },
}));
vi.mock("@/lib/logging", () => ({
  ErrorCategory: { DATABASE: "database" },
  logSystemError: vi.fn(),
}));
vi.mock("@/lib/mfa/dual-factor", () => ({
  requireDualFactor: m.requireDualFactor,
  dualFactorErrorResponse: (e: {
    status: number;
    error: string;
    code: string;
  }) => Response.json({ error: e.error, code: e.code }, { status: e.status }),
}));
vi.mock("@/lib/middleware/auth-helpers", () => ({
  auditFromAuth: vi.fn(),
  getDualAuthContext: vi.fn(),
}));
vi.mock("@/lib/security/audit-log", () => ({
  buildAuditMetadata: vi.fn(() => ({})),
  recordAuditEvent: m.recordAuditEvent,
}));
vi.mock("@/lib/web3/wallet-helpers", () => ({
  getOrganizationWallet: vi.fn(),
}));
vi.mock("@/lib/auth-disposable-emails", () => ({
  isDisposableEmailDomain: (e: string): boolean =>
    e.endsWith("@mailinator.com"),
}));
vi.mock("@/lib/auth/email-change", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth/email-change")>()),
  sendNewEmailCode: m.sendNewEmailCode,
  checkNewEmailCode: m.checkNewEmailCode,
  consumeNewEmailCode: m.consumeNewEmailCode,
}));

import { PATCH } from "@/app/api/user/route";
import { resetNewEmailSendLimits } from "@/lib/auth/email-change";

function patch(body: Record<string, unknown>): Promise<Response> {
  return PATCH(
    new Request("http://localhost/api/user", {
      method: "PATCH",
      body: JSON.stringify(body),
    })
  ) as Promise<Response>;
}

describe("PATCH /api/user email change", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetNewEmailSendLimits();
    m.getSession.mockResolvedValue({
      user: { id: "u1", email: "old@example.com" },
    });
    m.findAccount.mockResolvedValue({ providerId: "credential" });
    m.findUser.mockResolvedValue(undefined);
    m.sendNewEmailCode.mockResolvedValue(true);
    m.consumeNewEmailCode.mockResolvedValue(true);
    m.requireDualFactor.mockResolvedValue({
      ok: false,
      status: 401,
      error: "Enter codes",
      code: "factors_required",
    });
  });

  it("refuses the change without a code for the new address", async () => {
    const res = await patch({
      email: "new@example.com",
      code: "123456",
      emailOtp: "654321",
    });
    expect(res.status).toBe(401);
    expect(m.sendNewEmailCode).toHaveBeenCalledWith("u1", "new@example.com");
    expect(m.set).not.toHaveBeenCalled();
  });

  it("refuses a wrong code for the new address", async () => {
    m.checkNewEmailCode.mockResolvedValue({ ok: false, rateLimited: false });
    const res = await patch({
      email: "new@example.com",
      newEmailOtp: "000000",
    });
    expect(res.status).toBe(401);
    expect((await res.json()).code).toBe("new_email_code_invalid");
    expect(m.set).not.toHaveBeenCalled();
  });

  it("applies the change and marks it verified with a valid code", async () => {
    m.checkNewEmailCode.mockResolvedValue({ ok: true, rowId: "r1" });
    m.requireDualFactor.mockResolvedValue({ ok: true });
    const res = await patch({
      email: "New@Example.com",
      newEmailOtp: "123456",
      code: "123456",
      emailOtp: "654321",
    });
    expect(res.status).toBe(200);
    expect(m.set).toHaveBeenCalledWith({
      email: "new@example.com",
      emailVerified: true,
    });
    expect(m.consumeNewEmailCode).toHaveBeenCalledWith(
      "u1",
      "r1",
      expect.anything()
    );
  });

  it("refuses while they asked for a delete: before any code, and from the trigger", async () => {
    m.hasOpenDeleteRequest.mockResolvedValueOnce(true);
    const early = await patch({ email: "new@example.com" });
    expect(early.status).toBe(409);
    expect((await early.json()).code).toBe("organization_delete_open");
    expect(m.sendNewEmailCode).not.toHaveBeenCalled();

    m.checkNewEmailCode.mockResolvedValue({ ok: true, rowId: "r1" });
    m.requireDualFactor.mockResolvedValue({ ok: true });
    m.set.mockRejectedValueOnce(
      Object.assign(new Error("x"), {
        code: "23514",
        constraint_name: "org_delete_request_open",
      })
    );
    const late = await patch({ email: "new@example.com", newEmailOtp: "1" });
    expect(late.status).toBe(409);
    expect((await late.json()).code).toBe("organization_delete_open");
  });

  it("refuses the wallet synthetic domain", async () => {
    const res = await patch({
      email: "0x1111111111111111111111111111111111111111@wallet.keeperhub.com",
    });
    expect(res.status).toBe(400);
    expect(m.sendNewEmailCode).not.toHaveBeenCalled();
    expect(m.set).not.toHaveBeenCalled();
  });

  it("refuses malformed and disposable addresses", async () => {
    expect((await patch({ email: "not-an-email" })).status).toBe(400);
    expect((await patch({ email: "x@mailinator.com" })).status).toBe(400);
  });

  it("sends a code for an address already in use without revealing it", async () => {
    m.findUser.mockResolvedValue({ id: "other" });
    const res = await patch({ email: "taken@example.com" });
    expect(res.status).toBe(401);
    expect(m.sendNewEmailCode).toHaveBeenCalledWith("u1", "taken@example.com");
    expect(m.set).not.toHaveBeenCalled();
  });

  it("refuses an in-use address after both factors pass", async () => {
    m.findUser.mockResolvedValue({ id: "other" });
    m.checkNewEmailCode.mockResolvedValue({ ok: true, rowId: "r1" });
    m.requireDualFactor.mockResolvedValue({ ok: true });
    const res = await patch({
      email: "taken@example.com",
      newEmailOtp: "123456",
      code: "123456",
      emailOtp: "654321",
    });
    expect(res.status).toBe(409);
    expect(m.set).not.toHaveBeenCalled();
  });

  it("rate-limits code sends per user", async () => {
    for (let i = 0; i < 5; i++) {
      expect((await patch({ email: `n${i}@example.com` })).status).toBe(401);
    }
    const res = await patch({ email: "n9@example.com" });
    expect(res.status).toBe(429);
    expect((await res.json()).code).toBe("rate_limited");
    expect(res.headers.get("Retry-After")).not.toBeNull();
    expect(m.sendNewEmailCode).toHaveBeenCalledTimes(5);
  });

  it("rate-limits code sends per target address", async () => {
    for (let i = 0; i < 3; i++) {
      expect((await patch({ email: "same@example.com" })).status).toBe(401);
    }
    expect((await patch({ email: "same@example.com" })).status).toBe(429);
  });

  it("still allows name-only updates", async () => {
    const res = await patch({ name: "New Name", email: "old@example.com" });
    expect(res.status).toBe(200);
    expect(m.set).toHaveBeenCalledWith({
      name: "New Name",
      email: "old@example.com",
    });
  });
});
