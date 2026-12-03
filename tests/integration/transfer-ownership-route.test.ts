import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  getSession,
  authorizeAction,
  transferOwnership,
  precheckTransfer,
  recordAuditEvents,
  sendOwnershipTransferredEmail,
  sendOwnershipHandedOverEmail,
  logSystemWarn,
  logSystemError,
  alertHighRiskAudit,
  state,
} = vi.hoisted(() => ({
  getSession: vi.fn(),
  authorizeAction: vi.fn(),
  transferOwnership: vi.fn(),
  precheckTransfer: vi.fn(),
  recordAuditEvents: vi.fn(),
  sendOwnershipTransferredEmail: vi.fn(),
  sendOwnershipHandedOverEmail: vi.fn(),
  logSystemWarn: vi.fn(),
  logSystemError: vi.fn(),
  alertHighRiskAudit: vi.fn(),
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
vi.mock("@/lib/org/transfer-ownership", () => ({
  transferOwnership,
  precheckTransfer,
}));
vi.mock("@/lib/security/audit-log", () => ({
  recordAuditEvents,
  buildAuditMetadata: () => ({ ip: "1.2.3.4" }),
  newCorrelationId: () => "corr_1",
}));
vi.mock("@/lib/email", () => ({
  sendOwnershipTransferredEmail,
  sendOwnershipHandedOverEmail,
}));
vi.mock("@/lib/security/audit-alerts", () => ({ alertHighRiskAudit }));
vi.mock("@/lib/site/identity", () => ({
  appUrl: () => "https://app.example",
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

// The emails go out after the answer; let them run.
function emailsSent(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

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
    precheckTransfer.mockResolvedValue(null);
    transferOwnership.mockResolvedValue({
      success: true,
      previousOwnerMemberId: "m_owner",
      newOwnerMemberId: "m_admin",
      newOwnerUserId: ADMIN.id,
      previousWalletCreatorIds: [OWNER.id, "u_old"],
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

  it("refuses a transfer that cannot happen before asking for codes", async () => {
    precheckTransfer.mockResolvedValue("TARGET_NOT_ADMIN");

    const response = await post({ newOwnerMemberId: "m_admin" });

    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe("target_not_admin");
    expect(precheckTransfer).toHaveBeenCalledWith(expect.anything(), {
      organizationId: ORG,
      ownerUserId: OWNER.id,
      newOwnerMemberId: "m_admin",
    });
    expect(authorizeAction).not.toHaveBeenCalled();
    expect(transferOwnership).not.toHaveBeenCalled();
  });

  it("transfers in one transaction with the audit events, then emails both", async () => {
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
    const actor = {
      userId: OWNER.id,
      organizationId: ORG,
      authMethod: "session",
    };
    expect(events).toMatchObject([
      {
        action: "org.ownership_transferred",
        resourceType: "organization",
        resourceId: ORG,
        before: {
          ownerMemberId: "m_owner",
          walletCreatorIds: [OWNER.id, "u_old"],
        },
        after: { ownerMemberId: "m_admin", walletCreatorIds: [ADMIN.id] },
        actor,
        correlationId: "corr_1",
      },
      {
        action: "member.role_changed",
        resourceId: "m_owner",
        before: { role: "owner" },
        after: { role: "admin" },
        actor,
        correlationId: "corr_1",
      },
      {
        action: "member.role_changed",
        resourceId: "m_admin",
        before: { role: "admin" },
        after: { role: "owner" },
        correlationId: "corr_1",
      },
    ]);
    expect(alertHighRiskAudit).toHaveBeenCalledTimes(1);
    expect(alertHighRiskAudit).toHaveBeenCalledWith({
      action: "org.ownership_transferred",
      actorUserId: OWNER.id,
      organizationId: ORG,
      resourceType: "organization",
      resourceId: ORG,
    });
    await emailsSent();
    const settingsUrl = `https://app.example/settings/${ORG}/organization`;
    expect(sendOwnershipTransferredEmail).toHaveBeenCalledWith({
      email: ADMIN.email,
      organizationName: "Acme Ops",
      previousOwnerName: "Alex Rivera",
      settingsUrl,
      walletAccount: false,
    });
    expect(sendOwnershipHandedOverEmail).toHaveBeenCalledWith({
      email: OWNER.email,
      organizationName: "Acme Ops",
      newOwnerName: "Sam Lee",
      settingsUrl,
      walletAccount: false,
    });
  });

  it("answers before the emails are sent", async () => {
    sendOwnershipTransferredEmail.mockReturnValue(new Promise(() => undefined));

    const response = await post({ newOwnerMemberId: "m_admin" });

    expect(response.status).toBe(200);
  });

  it("records no wallet creator when the organization has no wallet", async () => {
    transferOwnership.mockResolvedValue({
      success: true,
      previousOwnerMemberId: "m_owner",
      newOwnerMemberId: "m_admin",
      newOwnerUserId: ADMIN.id,
      previousWalletCreatorIds: [],
    });

    await post({ newOwnerMemberId: "m_admin" });

    const [[first]] = recordAuditEvents.mock.calls[0];
    expect(first.before.walletCreatorIds).toEqual([]);
    expect(first.after.walletCreatorIds).toEqual([]);
  });

  it.each([
    ["NOT_MEMBER", 403, "not_member"],
    ["NOT_OWNER", 403, "not_owner"],
    ["TARGET_IS_SELF", 400, "target_is_self"],
    ["TARGET_NOT_FOUND", 404, "target_not_found"],
    ["TARGET_NOT_ADMIN", 409, "target_not_admin"],
    ["TARGET_DEACTIVATED", 409, "target_deactivated"],
  ])(
    "maps %s under lock to %i %s with no audit and no email",
    async (error, status, code) => {
      transferOwnership.mockResolvedValue({ success: false, error });

      const response = await post({ newOwnerMemberId: "m_admin" });

      expect(response.status).toBe(status);
      const answer = await response.json();
      expect(answer.code).toBe(code);
      expect(answer.error).toEqual(expect.any(String));
      expect(recordAuditEvents).not.toHaveBeenCalled();
      expect(alertHighRiskAudit).not.toHaveBeenCalled();
      await emailsSent();
      expect(sendOwnershipTransferredEmail).not.toHaveBeenCalled();
      expect(sendOwnershipHandedOverEmail).not.toHaveBeenCalled();
    }
  );

  it("emails only the people with a deliverable address", async () => {
    state.people = [{ ...OWNER, emailVerified: false }, ADMIN];

    await post({ newOwnerMemberId: "m_admin" });
    await emailsSent();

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
    await emailsSent();

    const [{ email, newOwnerName }] =
      sendOwnershipHandedOverEmail.mock.calls[0];
    expect(email).toBe(OWNER.email);
    expect(newOwnerName).not.toContain("@");
    // The new owner signs with a wallet, so their email says so.
    expect(sendOwnershipTransferredEmail.mock.calls[0][0].walletAccount).toBe(
      true
    );
  });

  it("still answers 200 when the emails fail", async () => {
    sendOwnershipTransferredEmail.mockRejectedValue(new Error("sendgrid down"));

    const response = await post({ newOwnerMemberId: "m_admin" });
    await emailsSent();

    expect(response.status).toBe(200);
    expect(logSystemWarn).toHaveBeenCalled();
  });

  it("still answers 200 when looking up the recipients fails", async () => {
    state.selectFails = true;

    const response = await post({ newOwnerMemberId: "m_admin" });
    await emailsSent();

    expect(response.status).toBe(200);
    expect(sendOwnershipTransferredEmail).not.toHaveBeenCalled();
  });

  it("answers 500 when the transaction throws", async () => {
    transferOwnership.mockRejectedValue(new Error("deadlock"));

    const response = await post({ newOwnerMemberId: "m_admin" });

    expect(response.status).toBe(500);
    expect(logSystemError).toHaveBeenCalled();
    expect(alertHighRiskAudit).not.toHaveBeenCalled();
    await emailsSent();
    expect(sendOwnershipTransferredEmail).not.toHaveBeenCalled();
  });
});
