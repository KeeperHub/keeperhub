import { NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  getSession,
  authorizeAction,
  precheckTransfer,
  transferOwnership,
  saveRequest,
  openRequest,
  cancelRequest,
  renewToken,
  sendRequestNotice,
  recordAuditEvent,
  getOrgRole,
  logSystemError,
} = vi.hoisted(() => ({
  getSession: vi.fn(),
  authorizeAction: vi.fn(),
  precheckTransfer: vi.fn(),
  transferOwnership: vi.fn(),
  saveRequest: vi.fn(),
  openRequest: vi.fn(),
  cancelRequest: vi.fn(),
  renewToken: vi.fn(),
  sendRequestNotice: vi.fn(),
  recordAuditEvent: vi.fn(),
  getOrgRole: vi.fn(),
  logSystemError: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth", () => ({ auth: { api: { getSession } } }));
vi.mock("@/lib/middleware/authorize-action", () => ({ authorizeAction }));
vi.mock("@/lib/org/transfer-ownership", () => ({
  precheckTransfer,
  transferOwnership,
}));
vi.mock("@/lib/org/transfer-request", () => ({
  saveRequest,
  openRequest,
  cancelRequest,
  renewToken,
}));
vi.mock("@/lib/org/transfer-notices", () => ({ sendRequestNotice }));
vi.mock("@/lib/security/audit-log", () => ({
  recordAuditEvent,
  buildAuditMetadata: () => ({ ip: "1.2.3.4" }),
}));
vi.mock("@/lib/security/org-role", () => ({ getOrgRole }));
vi.mock("@/lib/logging", () => ({
  ErrorCategory: { DATABASE: "db" },
  logSystemError,
}));
vi.mock("@/lib/db", () => ({ db: { marker: "db" } }));

import { POST as RESEND } from "@/app/api/organizations/[organizationId]/transfer-ownership/resend/route";
import {
  DELETE,
  GET,
  POST,
} from "@/app/api/organizations/[organizationId]/transfer-ownership/route";

const ORG = "org_1";
const OWNER_ID = "u_owner";
const ADMIN_ID = "u_admin";
const EXPIRES = new Date("2026-12-10T12:00:00.000Z");
const PENDING = {
  toMemberId: "m_admin",
  toUserId: ADMIN_ID,
  toName: "Sam Lee",
  toEmail: "sam@example.com",
  fromUserId: OWNER_ID,
  expiresAt: EXPIRES,
};
const URL_BASE = `http://localhost/api/organizations/${ORG}/transfer-ownership`;
const CONTEXT = { params: Promise.resolve({ organizationId: ORG }) };

// The email goes out after the answer; let it run.
function emailsSent(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function post(body: unknown): Promise<Response> {
  const request = new Request(URL_BASE, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  return POST(request, CONTEXT);
}

const get = (): Promise<Response> =>
  GET(new Request(URL_BASE, { method: "GET" }), CONTEXT);

const cancel = (): Promise<Response> =>
  DELETE(new Request(URL_BASE, { method: "DELETE" }), CONTEXT);

const resend = (): Promise<Response> =>
  RESEND(new Request(`${URL_BASE}/resend`, { method: "POST" }), CONTEXT);

function factorsRequired(): { ok: false; response: NextResponse } {
  return {
    ok: false,
    response: NextResponse.json(
      { error: "Codes required", code: "factors_required" },
      { status: 401 }
    ),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  getSession.mockResolvedValue({
    user: { id: OWNER_ID, name: "Alex Rivera", email: "alex@example.com" },
  });
  authorizeAction.mockResolvedValue({ ok: true });
  precheckTransfer.mockResolvedValue(null);
  saveRequest.mockResolvedValue({ token: "tok_new", expiresAt: EXPIRES });
  openRequest.mockResolvedValue(PENDING);
  cancelRequest.mockResolvedValue(true);
  renewToken.mockResolvedValue({ token: "tok_renewed" });
  sendRequestNotice.mockResolvedValue(undefined);
  recordAuditEvent.mockResolvedValue(undefined);
  getOrgRole.mockResolvedValue("owner");
});

describe("POST /api/organizations/:id/transfer-ownership", () => {
  it("refuses without a session", async () => {
    getSession.mockResolvedValue(null);

    const response = await post({ newOwnerMemberId: "m_admin" });

    expect(response.status).toBe(401);
    expect(saveRequest).not.toHaveBeenCalled();
  });

  it.each([
    ["no body", ""],
    ["no member id", {}],
    ["a blank member id", { newOwnerMemberId: "  " }],
    ["a non-string member id", { newOwnerMemberId: 7 }],
    ["a body that is not an object", "null"],
  ])("answers 400 for %s", async (_case, body) => {
    const response = await post(body);

    expect(response.status).toBe(400);
    expect(precheckTransfer).not.toHaveBeenCalled();
    expect(authorizeAction).not.toHaveBeenCalled();
    expect(saveRequest).not.toHaveBeenCalled();
  });

  it.each([
    ["NOT_MEMBER", 403, "not_member"],
    ["NOT_OWNER", 403, "not_owner"],
    ["TARGET_IS_SELF", 400, "target_is_self"],
    ["TARGET_NOT_FOUND", 404, "target_not_found"],
    ["TARGET_NOT_ADMIN", 409, "target_not_admin"],
    ["TARGET_DEACTIVATED", 409, "target_deactivated"],
  ])(
    "refuses %s with %i %s before asking for codes",
    async (error, status, code) => {
      precheckTransfer.mockResolvedValue(error);

      const response = await post({ newOwnerMemberId: "m_admin" });

      expect(response.status).toBe(status);
      const answer = await response.json();
      expect(answer.code).toBe(code);
      expect(answer.error).toEqual(expect.any(String));
      expect(precheckTransfer).toHaveBeenCalledWith(
        { marker: "db" },
        {
          organizationId: ORG,
          ownerUserId: OWNER_ID,
          newOwnerMemberId: "m_admin",
        }
      );
      expect(authorizeAction).not.toHaveBeenCalled();
      expect(saveRequest).not.toHaveBeenCalled();
      expect(recordAuditEvent).not.toHaveBeenCalled();
    }
  );

  it("passes the step-up refusal through and saves nothing", async () => {
    authorizeAction.mockResolvedValue(factorsRequired());

    const response = await post({ newOwnerMemberId: "m_admin" });

    expect(response.status).toBe(401);
    expect((await response.json()).code).toBe("factors_required");
    expect(saveRequest).not.toHaveBeenCalled();
    expect(recordAuditEvent).not.toHaveBeenCalled();
    await emailsSent();
    expect(sendRequestNotice).not.toHaveBeenCalled();
  });

  it("checks owner step-up for this organization with the codes sent", async () => {
    await post({
      newOwnerMemberId: "m_admin",
      code: "123456",
      emailOtp: "654321",
      signature: 42,
    });

    expect(authorizeAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "org_ownership_transfer",
        roleFloor: "owner",
        organizationId: ORG,
        body: expect.objectContaining({
          code: "123456",
          emailOtp: "654321",
          signature: undefined,
        }),
      })
    );
  });

  it("checks again after step-up and refuses what changed meanwhile", async () => {
    precheckTransfer
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce("TARGET_NOT_ADMIN");

    const response = await post({ newOwnerMemberId: "m_admin" });

    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe("target_not_admin");
    expect(authorizeAction).toHaveBeenCalledTimes(1);
    expect(precheckTransfer).toHaveBeenCalledTimes(2);
    expect(saveRequest).not.toHaveBeenCalled();
    expect(recordAuditEvent).not.toHaveBeenCalled();
    await emailsSent();
    expect(sendRequestNotice).not.toHaveBeenCalled();
  });

  it("refuses when the saved request is dropped at once, with no audit or email", async () => {
    precheckTransfer
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce("TARGET_DEACTIVATED");
    openRequest.mockResolvedValue(null);

    const response = await post({ newOwnerMemberId: "m_admin" });

    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe("target_deactivated");
    expect(recordAuditEvent).not.toHaveBeenCalled();
    await emailsSent();
    expect(sendRequestNotice).not.toHaveBeenCalled();
  });

  it("saves the request, audits it and emails the admin the link; roles stay", async () => {
    const response = await post({ newOwnerMemberId: " m_admin " });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      status: "pending",
      newOwnerMemberId: "m_admin",
      expiresAt: EXPIRES.toISOString(),
    });
    expect(saveRequest).toHaveBeenCalledWith({
      organizationId: ORG,
      fromUserId: OWNER_ID,
      toMemberId: "m_admin",
    });
    expect(transferOwnership).not.toHaveBeenCalled();
    expect(recordAuditEvent).toHaveBeenCalledTimes(1);
    expect(recordAuditEvent).toHaveBeenCalledWith({
      actor: { userId: OWNER_ID, organizationId: ORG, authMethod: "session" },
      action: "org.ownership_transfer_requested",
      resourceType: "member",
      resourceId: "m_admin",
      after: { toMemberId: "m_admin", expiresAt: EXPIRES.toISOString() },
      metadata: { ip: "1.2.3.4" },
    });
    await emailsSent();
    expect(sendRequestNotice).toHaveBeenCalledWith({
      organizationId: ORG,
      fromUserId: OWNER_ID,
      toUserId: ADMIN_ID,
      token: "tok_new",
      expiresAt: EXPIRES,
    });
  });

  it("answers before the email is sent, and still 200 when it fails", async () => {
    sendRequestNotice.mockReturnValue(new Promise(() => undefined));
    expect((await post({ newOwnerMemberId: "m_admin" })).status).toBe(200);

    sendRequestNotice.mockRejectedValue(new Error("sendgrid down"));
    const response = await post({ newOwnerMemberId: "m_admin" });
    await emailsSent();
    expect(response.status).toBe(200);
  });

  it("answers 500 when saving throws, with no audit and no email", async () => {
    saveRequest.mockRejectedValue(new Error("db down"));

    const response = await post({ newOwnerMemberId: "m_admin" });

    expect(response.status).toBe(500);
    expect(logSystemError).toHaveBeenCalled();
    expect(recordAuditEvent).not.toHaveBeenCalled();
    await emailsSent();
    expect(sendRequestNotice).not.toHaveBeenCalled();
  });
});

describe("GET /api/organizations/:id/transfer-ownership", () => {
  it("refuses without a session", async () => {
    getSession.mockResolvedValue(null);

    expect((await get()).status).toBe(401);
    expect(openRequest).not.toHaveBeenCalled();
  });

  it.each(["owner", "admin"])(
    "shows the open request to an %s",
    async (role) => {
      getOrgRole.mockResolvedValue(role);

      const response = await get();

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        pending: {
          memberId: "m_admin",
          name: "Sam Lee",
          expiresAt: EXPIRES.toISOString(),
        },
      });
      expect(getOrgRole).toHaveBeenCalledWith(OWNER_ID, ORG);
      expect(openRequest).toHaveBeenCalledWith(ORG);
    }
  );

  it("names a member with no name by email", async () => {
    openRequest.mockResolvedValue({ ...PENDING, toName: " " });

    const { pending } = await (await get()).json();

    expect(pending.name).toBe("sam@example.com");
  });

  it("answers pending null when there is none", async () => {
    openRequest.mockResolvedValue(null);

    expect(await (await get()).json()).toEqual({ pending: null });
  });

  it.each(["member", "viewer", null])(
    "refuses role %s with 403 forbidden",
    async (role) => {
      getOrgRole.mockResolvedValue(role);

      const response = await get();

      expect(response.status).toBe(403);
      expect((await response.json()).code).toBe("forbidden");
      expect(openRequest).not.toHaveBeenCalled();
    }
  );
});

describe("DELETE /api/organizations/:id/transfer-ownership", () => {
  it("refuses without a session", async () => {
    getSession.mockResolvedValue(null);

    expect((await cancel()).status).toBe(401);
    expect(cancelRequest).not.toHaveBeenCalled();
  });

  it.each(["admin", "member", null])(
    "refuses role %s with 403 not_owner",
    async (role) => {
      getOrgRole.mockResolvedValue(role);

      const response = await cancel();

      expect(response.status).toBe(403);
      expect((await response.json()).code).toBe("not_owner");
      expect(cancelRequest).not.toHaveBeenCalled();
      expect(recordAuditEvent).not.toHaveBeenCalled();
    }
  );

  it("cancels the open request and audits it", async () => {
    const response = await cancel();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ cancelled: true });
    expect(cancelRequest).toHaveBeenCalledWith(ORG);
    expect(recordAuditEvent).toHaveBeenCalledWith({
      actor: { userId: OWNER_ID, organizationId: ORG, authMethod: "session" },
      action: "org.ownership_transfer_cancelled",
      resourceType: "organization",
      resourceId: ORG,
      metadata: { ip: "1.2.3.4" },
    });
  });

  it("audits nothing when there was no request", async () => {
    cancelRequest.mockResolvedValue(false);

    const response = await cancel();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ cancelled: false });
    expect(recordAuditEvent).not.toHaveBeenCalled();
  });
});

describe("POST /api/organizations/:id/transfer-ownership/resend", () => {
  it("refuses without a session", async () => {
    getSession.mockResolvedValue(null);

    expect((await resend()).status).toBe(401);
    expect(renewToken).not.toHaveBeenCalled();
  });

  it("refuses a non-owner with 403 not_owner", async () => {
    getOrgRole.mockResolvedValue("admin");

    const response = await resend();

    expect(response.status).toBe(403);
    expect((await response.json()).code).toBe("not_owner");
    expect(renewToken).not.toHaveBeenCalled();
  });

  it("answers 404 no_request when there is none", async () => {
    renewToken.mockResolvedValue(null);

    const response = await resend();

    expect(response.status).toBe(404);
    expect((await response.json()).code).toBe("no_request");
    await emailsSent();
    expect(sendRequestNotice).not.toHaveBeenCalled();
  });

  it("answers 404 no_request when the request closed after renewing", async () => {
    openRequest.mockResolvedValue(null);

    const response = await resend();

    expect(response.status).toBe(404);
    expect((await response.json()).code).toBe("no_request");
    await emailsSent();
    expect(sendRequestNotice).not.toHaveBeenCalled();
  });

  it("answers 429 too_soon right after the last email", async () => {
    renewToken.mockResolvedValue("too_soon");

    const response = await resend();

    expect(response.status).toBe(429);
    expect((await response.json()).code).toBe("too_soon");
    await emailsSent();
    expect(sendRequestNotice).not.toHaveBeenCalled();
  });

  it("emails a new link with the same expiry", async () => {
    const response = await resend();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ sent: true });
    expect(renewToken).toHaveBeenCalledWith(ORG);
    await emailsSent();
    expect(sendRequestNotice).toHaveBeenCalledWith({
      organizationId: ORG,
      fromUserId: OWNER_ID,
      toUserId: ADMIN_ID,
      token: "tok_renewed",
      expiresAt: EXPIRES,
    });
  });

  it("answers 500 when renewing throws", async () => {
    renewToken.mockRejectedValue(new Error("db down"));

    const response = await resend();

    expect(response.status).toBe(500);
    expect(logSystemError).toHaveBeenCalled();
  });
});
