import { NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const m = vi.hoisted(() => ({
  getSession: vi.fn(),
  getOrgRole: vi.fn(async (): Promise<string | null> => "owner"),
  twoFactorEnabled: true,
  authorizeAction: vi.fn(),
  verifyWalletEmailCode: vi.fn(),
  completeWalletCreation: vi.fn(),
  startWalletCreation: vi.fn(),
  resendWalletCode: vi.fn(),
  checkOpenRequest: vi.fn(),
  renameWallet: vi.fn(),
  listOrgWallets: vi.fn(async () => []),
  addWalletStatus: vi.fn(async () => ({ state: "available" })),
  checkWalletCreationAllowed: vi.fn(),
  getDualAuthContext: vi.fn(),
  recordAuditEvent: vi.fn(),
  calls: [] as string[],
}));

vi.mock("@/lib/auth", () => ({ auth: { api: { getSession: m.getSession } } }));
vi.mock("@/lib/security/org-role", () => ({ getOrgRole: m.getOrgRole }));
vi.mock("@/lib/db", () => {
  const chain = {
    from: () => chain,
    where: () => chain,
    limit: async () => [{ name: "Acme", enabled: m.twoFactorEnabled }],
  };
  return { db: { select: () => chain } };
});
vi.mock("@/lib/middleware/authorize-action", () => ({
  authorizeAction: m.authorizeAction,
  hasTwoFactor: async () => m.twoFactorEnabled,
}));
vi.mock("@/lib/middleware/auth-helpers", () => ({
  getDualAuthContext: m.getDualAuthContext,
}));
vi.mock("@/lib/org-wallets/provisioning", () => ({
  checkOpenRequest: m.checkOpenRequest,
  completeWalletCreation: m.completeWalletCreation,
  renameWallet: m.renameWallet,
  resendWalletCode: m.resendWalletCode,
  startWalletCreation: m.startWalletCreation,
  verifyWalletEmailCode: m.verifyWalletEmailCode,
  walletCreateDetails: (
    owner: { organizationName: string },
    label: string,
    email: string
  ) => [owner.organizationName, label, email],
}));
vi.mock("@/lib/org-wallets/repository", () => ({
  listOrgWallets: m.listOrgWallets,
}));
vi.mock("@/lib/org-wallets/policy", () => ({
  addWalletStatus: m.addWalletStatus,
  checkWalletCreationAllowed: m.checkWalletCreationAllowed,
}));
vi.mock("@/lib/security/audit-log", () => ({
  buildAuditMetadata: () => ({}),
  recordAuditEvent: m.recordAuditEvent,
}));
vi.mock("@/lib/logging", () => ({
  ErrorCategory: { DATABASE: "db", EXTERNAL_SERVICE: "ext" },
  logSystemError: vi.fn(),
}));

import { PATCH } from "@/app/api/organizations/[organizationId]/wallets/[walletId]/route";
import { POST as CONFIRM } from "@/app/api/organizations/[organizationId]/wallets/requests/[requestId]/confirm/route";
import { POST as RESEND } from "@/app/api/organizations/[organizationId]/wallets/requests/[requestId]/resend/route";
import { POST as START } from "@/app/api/organizations/[organizationId]/wallets/requests/route";
import { GET as LIST } from "@/app/api/organizations/[organizationId]/wallets/route";
import { STEP_UP_CODE } from "@/lib/mfa/step-up-policy";
import { WALLET_AUDIT_ACTION, WALLET_ERROR } from "@/lib/org-wallets/constants";

const ORG = "org_1";
const WALLET = {
  id: "w2",
  label: "Ops",
  address: "0xabc",
  isPrimary: false,
  emailMasked: "op***@example.com",
  email: null,
  createdAt: new Date(0),
};

function post(body: Record<string, unknown>): Request {
  return new Request("http://localhost/x", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const confirmContext = {
  params: Promise.resolve({ organizationId: ORG, requestId: "r1" }),
};

beforeEach(() => {
  vi.clearAllMocks();
  m.calls.length = 0;
  m.twoFactorEnabled = true;
  m.getSession.mockResolvedValue({
    user: { id: "u1", email: "ada@example.com", name: "Ada" },
    session: {},
  });
  m.getOrgRole.mockResolvedValue("owner");
  m.checkOpenRequest.mockResolvedValue({
    ok: true,
    request: { label: "Ops", email: "ops@example.com" },
  });
  m.checkWalletCreationAllowed.mockResolvedValue({ ok: true });
  m.authorizeAction.mockImplementation(async () => {
    m.calls.push("owner-check");
    return { ok: true };
  });
  m.verifyWalletEmailCode.mockImplementation(async () => {
    m.calls.push("email-code");
    return { ok: true };
  });
  m.completeWalletCreation.mockImplementation(async () => {
    m.calls.push("create");
    return { ok: true, wallet: WALLET, subOrgId: "sub_1" };
  });
});

describe("POST .../wallets/requests/:requestId/confirm", () => {
  it("refuses anyone but the owner, before any check", async () => {
    m.getOrgRole.mockResolvedValue("admin");
    const response = await CONFIRM(post({}), confirmContext);
    expect(response.status).toBe(403);
    expect((await response.json()).code).toBe(WALLET_ERROR.NOT_OWNER);
    expect(m.calls).toEqual([]);
  });

  it("refuses without a session (API keys have none)", async () => {
    m.getSession.mockResolvedValue(null);
    const response = await CONFIRM(post({}), confirmContext);
    expect(response.status).toBe(401);
    expect(m.calls).toEqual([]);
  });

  it("sends an owner without an authenticator to set one up", async () => {
    m.twoFactorEnabled = false;
    const response = await CONFIRM(post({}), confirmContext);
    expect((await response.json()).code).toBe(STEP_UP_CODE.MFA_NOT_ENROLLED);
    expect(m.calls).toEqual([]);
  });

  it("refuses a dead request or code before any owner check", async () => {
    m.checkOpenRequest.mockResolvedValue({
      ok: false,
      code: WALLET_ERROR.CODE_EXPIRED,
      message: "This code has expired. Send a new code.",
    });
    const response = await CONFIRM(post({}), confirmContext);
    expect(response.status).toBe(410);
    expect((await response.json()).code).toBe(WALLET_ERROR.CODE_EXPIRED);
    // needCode: the email code must still be usable too.
    expect(m.checkOpenRequest).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: ORG, ownerUserId: "u1" }),
      "r1",
      true
    );
    expect(m.authorizeAction).not.toHaveBeenCalled();
  });

  it("tells a retry that the wallet was already added, with its id", async () => {
    m.checkOpenRequest.mockResolvedValue({
      ok: false,
      code: WALLET_ERROR.REQUEST_USED,
      message: "This wallet was already added.",
      walletId: "w2",
    });
    const response = await CONFIRM(post({}), confirmContext);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      code: WALLET_ERROR.REQUEST_USED,
      walletId: "w2",
    });
  });

  it("answers 503 without auditing when creation fails", async () => {
    m.completeWalletCreation.mockResolvedValue({
      ok: false,
      code: WALLET_ERROR.CREATE_FAILED,
      message: "retry",
    });
    const response = await CONFIRM(
      post({ walletEmailCode: "123456", code: "654321" }),
      confirmContext
    );
    expect(response.status).toBe(503);
    expect(m.recordAuditEvent).not.toHaveBeenCalled();
  });

  it("with every factor sent, checks the email code, then the owner, then creates", async () => {
    const response = await CONFIRM(
      post({ walletEmailCode: "123456", code: "654321", signature: "0xsig" }),
      confirmContext
    );
    expect(response.status).toBe(200);
    // The owner gets the full email back, as the list gives owners.
    expect((await response.json()).wallet.email).toBe("ops@example.com");
    expect(m.calls).toEqual(["email-code", "owner-check", "create"]);
    expect(m.authorizeAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "wallet_create",
        roleFloor: "owner",
        organizationId: ORG,
        body: { code: "654321", signature: "0xsig" },
        details: ["Acme", "Ops", "ops@example.com"],
      })
    );
    expect(m.recordAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: WALLET_AUDIT_ACTION.ADDED,
        resourceId: "w2",
        metadata: expect.objectContaining({
          isPrimary: false,
          emailDomain: "example.com",
          walletId: "w2",
          turnkeySubOrgId: "sub_1",
        }),
        alertDetails: [
          "Organization: Acme",
          "Wallet: Ops (0xabc)",
          "Recovery email domain: example.com",
        ],
      })
    );
  });

  it("refuses a wrong email code before spending the authenticator code", async () => {
    m.verifyWalletEmailCode.mockResolvedValue({
      ok: false,
      code: WALLET_ERROR.CODE_INVALID,
      message: "wrong",
    });
    const response = await CONFIRM(
      post({ walletEmailCode: "000000", code: "654321", signature: "0xsig" }),
      confirmContext
    );
    expect(response.status).toBe(400);
    expect(m.authorizeAction).not.toHaveBeenCalled();
  });

  it("stops at a failed owner check, using no email-code try", async () => {
    m.authorizeAction.mockResolvedValue({
      ok: false,
      response: NextResponse.json(
        { code: STEP_UP_CODE.FACTORS_REQUIRED },
        { status: 401 }
      ),
    });
    const response = await CONFIRM(post({}), confirmContext);
    expect(response.status).toBe(401);
    expect(m.verifyWalletEmailCode).not.toHaveBeenCalled();
    expect(m.completeWalletCreation).not.toHaveBeenCalled();
  });

  it("stops at a wrong email code, creating nothing", async () => {
    m.verifyWalletEmailCode.mockResolvedValue({
      ok: false,
      code: WALLET_ERROR.CODE_INVALID,
      message: "wrong",
    });
    const response = await CONFIRM(post({}), confirmContext);
    expect(response.status).toBe(400);
    expect((await response.json()).code).toBe(WALLET_ERROR.CODE_INVALID);
    expect(m.completeWalletCreation).not.toHaveBeenCalled();
    expect(m.recordAuditEvent).not.toHaveBeenCalled();
  });

  it("refuses after a downgrade before spending any factor", async () => {
    m.checkWalletCreationAllowed.mockResolvedValue({
      ok: false,
      code: WALLET_ERROR.NOT_ENTERPRISE,
      message: "Adding wallets is available on the Enterprise plan.",
    });
    const response = await CONFIRM(
      post({ walletEmailCode: "123456", code: "654321" }),
      confirmContext
    );
    expect(response.status).toBe(403);
    expect(m.calls).toEqual([]);
  });

  it.each([
    ["a wallet account without a signature", "0xabc@wallet.keeperhub.com", {}],
    ["a malformed authenticator code", "ada@example.com", { code: "12345" }],
  ])("checks the owner first for %s", async (_name, email, body) => {
    m.getSession.mockResolvedValue({ user: { id: "u1", email }, session: {} });
    await CONFIRM(
      post({ walletEmailCode: "123456", code: "654321", ...body }),
      confirmContext
    );
    // The owner check answers first, so no email-code try is spent on it.
    expect(m.calls[0]).toBe("owner-check");
  });

  it("answers 404 for a closed or foreign request", async () => {
    m.checkOpenRequest.mockResolvedValue({
      ok: false,
      code: WALLET_ERROR.REQUEST_NOT_FOUND,
      message: "This request was not found. Start again.",
    });
    const response = await CONFIRM(post({}), confirmContext);
    expect(response.status).toBe(404);
    expect(m.authorizeAction).not.toHaveBeenCalled();
  });
});

describe("POST .../wallets/requests", () => {
  const context = { params: Promise.resolve({ organizationId: ORG }) };

  it("tells email accounts the authenticator, wallet accounts a signature too", async () => {
    m.startWalletCreation.mockResolvedValue({
      ok: true,
      requestId: "r1",
      codeExpiresAt: new Date(0),
    });
    const email = await START(
      post({ label: "Ops", email: "o@x.test" }),
      context
    );
    expect((await email.json()).ownerFactors).toEqual(["totp"]);
    m.getSession.mockResolvedValue({
      user: { id: "u1", email: "0xabc@wallet.keeperhub.com" },
      session: {},
    });
    const wallet = await START(
      post({ label: "Ops", email: "o@x.test" }),
      context
    );
    expect((await wallet.json()).ownerFactors).toEqual(["wallet", "totp"]);
  });

  it("refuses an admin and sends no code", async () => {
    m.getOrgRole.mockResolvedValue("admin");
    const response = await START(post({}), context);
    expect(response.status).toBe(403);
    expect(m.startWalletCreation).not.toHaveBeenCalled();
  });

  it("emails no code to an owner without an authenticator", async () => {
    m.twoFactorEnabled = false;
    const response = await START(
      post({ label: "Ops", email: "o@x.test" }),
      context
    );
    expect(response.status).toBe(403);
    expect((await response.json()).code).toBe(STEP_UP_CODE.MFA_NOT_ENROLLED);
    expect(m.startWalletCreation).not.toHaveBeenCalled();
  });

  it("audits the request with the email's domain only", async () => {
    m.startWalletCreation.mockResolvedValue({
      ok: true,
      requestId: "r1",
      codeExpiresAt: new Date(0),
    });
    await START(post({ label: "Ops", email: "ops@acme.test" }), context);
    expect(m.recordAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: WALLET_AUDIT_ACTION.REQUESTED,
        resourceId: "r1",
        metadata: { emailDomain: "acme.test", codeSent: true },
      })
    );
  });

  it("returns the saved request's id when the code email fails", async () => {
    m.startWalletCreation.mockResolvedValue({
      ok: false,
      code: WALLET_ERROR.EMAIL_SEND_FAILED,
      message: "not sent",
      requestId: "r1",
    });
    const response = await START(
      post({ label: "Ops", email: "ops@acme.test" }),
      context
    );
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      code: WALLET_ERROR.EMAIL_SEND_FAILED,
      requestId: "r1",
      ownerFactors: ["totp"],
    });
    expect(m.recordAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({ codeSent: false }),
      })
    );
  });
});

describe("POST .../requests/:requestId/resend", () => {
  it("refuses a member and sends nothing", async () => {
    m.getOrgRole.mockResolvedValue("member");
    const response = await RESEND(post({}), confirmContext);
    expect(response.status).toBe(403);
    expect(m.resendWalletCode).not.toHaveBeenCalled();
  });

  it("passes the owner and request on and returns the tries left", async () => {
    m.resendWalletCode.mockResolvedValue({
      ok: true,
      codeExpiresAt: new Date(0),
      resendsLeft: 1,
    });
    const response = await RESEND(post({}), confirmContext);
    expect(await response.json()).toEqual({
      codeExpiresAt: new Date(0).toISOString(),
      resendsLeft: 1,
    });
    expect(m.resendWalletCode).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: ORG, ownerUserId: "u1" }),
      "r1"
    );
  });
});

describe("GET .../wallets", () => {
  const context = { params: Promise.resolve({ organizationId: ORG }) };
  const get = (): Request => new Request("http://localhost/x");

  it("never gives an API key full emails, nor looks up its creator's role", async () => {
    m.getDualAuthContext.mockResolvedValue({
      userId: "u1",
      organizationId: ORG,
      authMethod: "api-key",
    });
    m.getOrgRole.mockResolvedValue("owner");
    expect((await LIST(get(), context)).status).toBe(200);
    expect(m.getOrgRole).not.toHaveBeenCalled();
    expect(m.listOrgWallets).toHaveBeenLastCalledWith(ORG, false);
  });

  it("keeps the code on a 401", async () => {
    m.getDualAuthContext.mockResolvedValue({
      error: "Not signed in",
      code: "unauthorized",
      status: 401,
    });
    const response = await LIST(get(), context);
    expect(response.status).toBe(401);
    expect((await response.json()).code).toBe("unauthorized");
  });

  it("lists for any member, with full emails for owners only", async () => {
    m.getDualAuthContext.mockResolvedValue({
      userId: "u1",
      organizationId: ORG,
      authMethod: "session",
    });
    m.getOrgRole.mockResolvedValue("member");
    expect((await LIST(get(), context)).status).toBe(200);
    expect(m.listOrgWallets).toHaveBeenLastCalledWith(ORG, false);
    m.getOrgRole.mockResolvedValue("owner");
    await LIST(get(), context);
    expect(m.listOrgWallets).toHaveBeenLastCalledWith(ORG, true);
    // An API key an owner made gets masked emails only.
    m.getDualAuthContext.mockResolvedValue({
      userId: "u1",
      organizationId: ORG,
      authMethod: "api-key",
    });
    await LIST(get(), context);
    expect(m.listOrgWallets).toHaveBeenLastCalledWith(ORG, false);
  });

  it("lists for an old API key of this org that has no creator", async () => {
    m.getDualAuthContext.mockResolvedValue({
      userId: null,
      organizationId: ORG,
      authMethod: "api-key",
    });
    expect((await LIST(get(), context)).status).toBe(200);
    expect(m.listOrgWallets).toHaveBeenLastCalledWith(ORG, false);
  });

  it("refuses a non-member and another org's API key", async () => {
    m.getDualAuthContext.mockResolvedValue({
      userId: "u1",
      organizationId: ORG,
      authMethod: "session",
    });
    m.getOrgRole.mockResolvedValue(null);
    expect((await LIST(get(), context)).status).toBe(403);
    m.getOrgRole.mockResolvedValue("admin");
    m.getDualAuthContext.mockResolvedValue({
      userId: "u1",
      organizationId: "org_other",
      authMethod: "api-key",
    });
    expect((await LIST(get(), context)).status).toBe(403);
    expect(m.listOrgWallets).not.toHaveBeenCalled();
  });
});

describe("PATCH .../wallets/:walletId", () => {
  const context = {
    params: Promise.resolve({ organizationId: ORG, walletId: "w2" }),
  };
  const patch = (label: string): Request =>
    new Request("http://localhost/x", {
      method: "PATCH",
      body: JSON.stringify({ label }),
    });

  it("renames and audits the change", async () => {
    m.renameWallet.mockResolvedValue({
      ok: true,
      previous: "Ops",
      label: "Payouts",
    });
    const response = await PATCH(patch("Payouts"), context);
    expect(await response.json()).toEqual({ id: "w2", label: "Payouts" });
    expect(m.renameWallet).toHaveBeenCalledWith(ORG, "w2", "Payouts");
    expect(m.recordAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: WALLET_AUDIT_ACTION.RENAMED,
        before: { label: "Ops" },
        after: { label: "Payouts" },
      })
    );
  });

  it("answers 404 for another org's wallet", async () => {
    m.renameWallet.mockResolvedValue({
      ok: false,
      code: WALLET_ERROR.WALLET_NOT_FOUND,
      message: "Wallet not found.",
    });
    const response = await PATCH(patch("Payouts"), context);
    expect(response.status).toBe(404);
    expect(m.recordAuditEvent).not.toHaveBeenCalled();
  });

  it("refuses a member", async () => {
    m.getOrgRole.mockResolvedValue("member");
    const response = await PATCH(patch("Payouts"), context);
    expect(response.status).toBe(403);
    expect(m.renameWallet).not.toHaveBeenCalled();
  });
});
