import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  getSession,
  authorizeAction,
  transferOwnership,
  recordAuditEvents,
  sendOwnershipTransferredEmail,
  sendOwnershipHandedOverEmail,
  logSystemWarn,
  logSystemError,
  state,
} = vi.hoisted(() => ({
  getSession: vi.fn(),
  authorizeAction: vi.fn(),
  transferOwnership: vi.fn(),
  recordAuditEvents: vi.fn(),
  sendOwnershipTransferredEmail: vi.fn(),
  sendOwnershipHandedOverEmail: vi.fn(),
  logSystemWarn: vi.fn(),
  logSystemError: vi.fn(),
  state: {
    people: [] as Record<string, unknown>[],
    orgRows: [] as { name: string }[],
    selectFails: false,
  },
}));
const TX = { tx: true };

vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth", () => ({ auth: { api: { getSession } } }));
vi.mock("@/lib/middleware/authorize-action", () => ({ authorizeAction }));
vi.mock("@/lib/org/transfer-ownership", () => ({ transferOwnership }));
vi.mock("@/lib/security/audit-log", () => ({
  recordAuditEvents,
  buildAuditMetadata: () => ({ ip: "1.2.3.4" }),
}));
vi.mock("@/lib/email", () => ({
  sendOwnershipTransferredEmail,
  sendOwnershipHandedOverEmail,
}));
vi.mock("@/lib/notifications/failure-alerts/messages", () => ({
  appBaseUrl: () => "https://app.example",
}));
vi.mock("@/lib/logging", () => ({
  ErrorCategory: { DATABASE: "db", EXTERNAL_SERVICE: "ext" },
  logSystemWarn,
  logSystemError,
}));
vi.mock("@/lib/db/schema", () => ({
  users: { id: "users.id", _table: "users" },
  organization: { id: "organization.id", _table: "organization" },
}));
vi.mock("@/lib/db", () => ({
  db: {
    transaction: (fn: (tx: unknown) => unknown) => fn({ tx: true }),
    select: () => ({
      from: (table: { _table: string }) => ({
        where: () => {
          const rows = table._table === "users" ? state.people : state.orgRows;
          const result = state.selectFails
            ? Promise.reject(new Error("db down"))
            : Promise.resolve(rows);
          return Object.assign(result, { limit: () => result });
        },
      }),
    }),
  },
}));

import { POST } from "@/app/api/organizations/[organizationId]/transfer-ownership/route";

const ORG = "org_1";
const OWNER = {
  id: "u_owner",
  email: "alex@example.com",
  emailVerified: true,
  stepUpEmail: null,
  name: "Alex Rivera",
};
const ADMIN = {
  id: "u_admin",
  email: "sam@example.com",
  emailVerified: true,
  stepUpEmail: null,
  name: "Sam Lee",
};

function post(body: unknown): Promise<Response> {
  const request = new Request(
    `http://localhost/api/organizations/${ORG}/transfer-ownership`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }
  );
  return POST(request, { params: Promise.resolve({ organizationId: ORG }) });
}

describe("POST /api/organizations/:id/transfer-ownership", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getSession.mockResolvedValue({
      user: { id: OWNER.id, name: OWNER.name, email: OWNER.email },
    });
    authorizeAction.mockResolvedValue({ ok: true });
    transferOwnership.mockResolvedValue({
      success: true,
      previousOwnerMemberId: "m_owner",
      newOwnerMemberId: "m_admin",
      newOwnerUserId: ADMIN.id,
    });
    sendOwnershipTransferredEmail.mockResolvedValue(true);
    sendOwnershipHandedOverEmail.mockResolvedValue(true);
    state.people = [OWNER, ADMIN];
    state.orgRows = [{ name: "Acme Ops" }];
    state.selectFails = false;
  });

  it("refuses without a session", async () => {
    getSession.mockResolvedValue(null);

    const response = await post({ newOwnerMemberId: "m_admin" });

    expect(response.status).toBe(401);
    expect(transferOwnership).not.toHaveBeenCalled();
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
    expect(authorizeAction).not.toHaveBeenCalled();
    expect(transferOwnership).not.toHaveBeenCalled();
  });

  it("asks the owner for the step-up codes before anything changes", async () => {
    const { NextResponse } = await import("next/server");
    authorizeAction.mockResolvedValue({
      ok: false,
      response: NextResponse.json(
        { error: "Codes required", code: "factors_required" },
        { status: 401 }
      ),
    });

    const response = await post({ newOwnerMemberId: "m_admin" });

    expect(response.status).toBe(401);
    expect((await response.json()).code).toBe("factors_required");
    expect(transferOwnership).not.toHaveBeenCalled();
    expect(sendOwnershipTransferredEmail).not.toHaveBeenCalled();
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

  it("transfers in one transaction with both audit events, then emails both", async () => {
    const response = await post({ newOwnerMemberId: " m_admin " });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      success: true,
      newOwnerMemberId: "m_admin",
    });
    expect(transferOwnership).toHaveBeenCalledWith(TX, {
      organizationId: ORG,
      ownerUserId: OWNER.id,
      newOwnerMemberId: "m_admin",
    });
    const [events, executor] = recordAuditEvents.mock.calls[0];
    expect(executor).toEqual(TX);
    expect(executor).toBe(transferOwnership.mock.calls[0][0]);
    expect(events).toMatchObject([
      {
        action: "member.role_changed",
        resourceId: "m_owner",
        before: { role: "owner" },
        after: { role: "admin" },
        actor: { userId: OWNER.id, organizationId: ORG, authMethod: "session" },
      },
      {
        action: "member.role_changed",
        resourceId: "m_admin",
        before: { role: "admin" },
        after: { role: "owner" },
      },
    ]);
    const settingsUrl = `https://app.example/settings/${ORG}/organization`;
    expect(sendOwnershipTransferredEmail).toHaveBeenCalledWith({
      email: ADMIN.email,
      organizationName: "Acme Ops",
      previousOwnerName: "Alex Rivera",
      settingsUrl,
    });
    expect(sendOwnershipHandedOverEmail).toHaveBeenCalledWith({
      email: OWNER.email,
      organizationName: "Acme Ops",
      newOwnerName: "Sam Lee",
      settingsUrl,
    });
  });

  it.each([
    ["NOT_MEMBER", 403],
    ["NOT_OWNER", 403],
    ["TARGET_IS_SELF", 400],
    ["TARGET_NOT_FOUND", 404],
    ["TARGET_NOT_ADMIN", 400],
    ["TARGET_DEACTIVATED", 400],
  ])("maps %s to %i with no audit and no email", async (error, status) => {
    transferOwnership.mockResolvedValue({ success: false, error });

    const response = await post({ newOwnerMemberId: "m_admin" });

    expect(response.status).toBe(status);
    expect((await response.json()).error).toEqual(expect.any(String));
    expect(recordAuditEvents).not.toHaveBeenCalled();
    expect(sendOwnershipTransferredEmail).not.toHaveBeenCalled();
    expect(sendOwnershipHandedOverEmail).not.toHaveBeenCalled();
  });

  it("emails only the people with a deliverable address", async () => {
    state.people = [{ ...OWNER, emailVerified: false }, ADMIN];

    await post({ newOwnerMemberId: "m_admin" });

    expect(sendOwnershipTransferredEmail).toHaveBeenCalledTimes(1);
    expect(sendOwnershipHandedOverEmail).not.toHaveBeenCalled();
  });

  it("names a wallet account by its address, not its placeholder email", async () => {
    const wallet = "0x1234567890abcdef1234567890abcdef12345678";
    state.people = [
      OWNER,
      {
        ...ADMIN,
        name: "",
        email: `${wallet}@wallet.keeperhub.com`,
        stepUpEmail: "sam@example.com",
      },
    ];

    await post({ newOwnerMemberId: "m_admin" });

    const [{ email, newOwnerName }] =
      sendOwnershipHandedOverEmail.mock.calls[0];
    expect(email).toBe(OWNER.email);
    expect(newOwnerName).not.toContain("@");
  });

  it("still answers 200 when the emails fail", async () => {
    sendOwnershipTransferredEmail.mockRejectedValue(new Error("sendgrid down"));

    const response = await post({ newOwnerMemberId: "m_admin" });

    expect(response.status).toBe(200);
    expect(logSystemWarn).toHaveBeenCalled();
  });

  it("still answers 200 when looking up the recipients fails", async () => {
    state.selectFails = true;

    const response = await post({ newOwnerMemberId: "m_admin" });

    expect(response.status).toBe(200);
    expect(sendOwnershipTransferredEmail).not.toHaveBeenCalled();
  });

  it("answers 500 when the transaction throws", async () => {
    transferOwnership.mockRejectedValue(new Error("deadlock"));

    const response = await post({ newOwnerMemberId: "m_admin" });

    expect(response.status).toBe(500);
    expect(logSystemError).toHaveBeenCalled();
    expect(sendOwnershipTransferredEmail).not.toHaveBeenCalled();
  });
});
