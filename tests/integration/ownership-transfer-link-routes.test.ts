import { NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  getSession,
  authorizeAction,
  requestByToken,
  openRequest,
  acceptRequest,
  closeRequest,
  sendTransferredNotices,
  sendDeclinedNotice,
  recordAuditEvent,
  recordAuditEvents,
  alertHighRiskAudit,
  logSystemError,
  logSystemWarn,
  planTransferMoves,
  offersDigest,
  applyDigestChoice,
  planIncludesDigest,
  commit,
  order,
} = vi.hoisted(() => ({
  getSession: vi.fn(),
  authorizeAction: vi.fn(),
  requestByToken: vi.fn(),
  openRequest: vi.fn(),
  acceptRequest: vi.fn(),
  closeRequest: vi.fn(),
  sendTransferredNotices: vi.fn(),
  sendDeclinedNotice: vi.fn(),
  recordAuditEvent: vi.fn(),
  recordAuditEvents: vi.fn(),
  alertHighRiskAudit: vi.fn(),
  logSystemError: vi.fn(),
  logSystemWarn: vi.fn(),
  planTransferMoves: vi.fn(),
  offersDigest: vi.fn(),
  applyDigestChoice: vi.fn(),
  planIncludesDigest: vi.fn(),
  commit: { error: null as Error | null },
  order: [] as string[],
}));
const TX = { tx: true };

vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth", () => ({ auth: { api: { getSession } } }));
vi.mock("@/lib/middleware/authorize-action", () => ({ authorizeAction }));
vi.mock("@/lib/org/transfer-request", () => ({
  requestByToken,
  openRequest,
  acceptRequest,
  closeRequest,
}));
vi.mock("@/lib/org/transfer-digest", () => ({
  offersDigest,
  applyDigestChoice,
}));
vi.mock("@/lib/notifications/digest-recipients", () => ({
  planIncludesDigest,
}));
vi.mock("@/lib/org/transfer-notices", () => ({
  sendTransferredNotices,
  sendDeclinedNotice,
}));
vi.mock("@/lib/org/transfer-moves", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/org/transfer-moves")>()),
  planTransferMoves,
}));
vi.mock("@/lib/security/audit-log", () => ({
  recordAuditEvent,
  recordAuditEvents,
  buildAuditMetadata: () => ({ ip: "1.2.3.4" }),
  newCorrelationId: () => "corr_1",
}));
vi.mock("@/lib/security/audit-alerts", () => ({ alertHighRiskAudit }));
vi.mock("@/lib/logging", () => ({
  ErrorCategory: { DATABASE: "db", PROVIDER: "provider" },
  logSystemError,
  logSystemWarn,
}));
vi.mock("@/lib/db", () => ({
  db: {
    // Marks the commit so the tests can tell what ran after it.
    transaction: async (fn: (tx: unknown) => unknown): Promise<unknown> => {
      const result = await fn(TX);
      if (commit.error) {
        throw commit.error;
      }
      order.push("commit");
      return result;
    },
  },
}));

import { POST as ACCEPT } from "@/app/api/ownership-transfers/[token]/accept/route";
import { POST as DECLINE } from "@/app/api/ownership-transfers/[token]/decline/route";
import { GET } from "@/app/api/ownership-transfers/[token]/route";
import { openLink } from "@/lib/org/transfer-link";
import {
  TRANSFER_MOVE_KINDS,
  TransferMoveError,
  type TransferMoveKind,
} from "@/lib/org/transfer-moves";
import { AUDIT_ACTIONS } from "@/lib/security/audit-actions";

const TOKEN = "tok_1";
const ORG = "org_1";
const OWNER_ID = "u_owner";
const ADMIN_ID = "u_admin";
const EXPIRES = new Date("2026-12-10T12:00:00.000Z");
const FOUND = {
  id: "req_1",
  organizationId: ORG,
  organizationName: "Acme Ops",
  fromUserId: OWNER_ID,
  fromName: "Alex Rivera",
  fromEmail: "alex@example.com",
  toMemberId: "m_admin",
  toUserId: ADMIN_ID,
  expiresAt: EXPIRES,
};
const OPEN = {
  id: "req_1",
  toMemberId: "m_admin",
  toUserId: ADMIN_ID,
  toName: "Sam Lee",
  toEmail: "sam@example.com",
  fromUserId: OWNER_ID,
  expiresAt: EXPIRES,
};
const ACCEPTED = {
  success: true,
  previousOwnerMemberId: "m_owner",
  newOwnerMemberId: "m_admin",
  newOwnerUserId: ADMIN_ID,
  previousWalletCreatorIds: [OWNER_ID, "u_old"],
  previousWalletEmails: ["alex@example.com"],
  walletEmail: "sam@example.com",
};
const BASE = `http://localhost/api/ownership-transfers/${TOKEN}`;
const CONTEXT = { params: Promise.resolve({ token: TOKEN }) };

// The emails go out after the answer; let them run.
function emailsSent(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

const view = (): Promise<Response> => GET(new Request(BASE), CONTEXT);

function accept(body: unknown = {}): Promise<Response> {
  return ACCEPT(
    new Request(`${BASE}/accept`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
    CONTEXT
  );
}

const decline = (): Promise<Response> =>
  DECLINE(new Request(`${BASE}/decline`, { method: "POST" }), CONTEXT);

beforeEach(() => {
  vi.clearAllMocks();
  order.length = 0;
  getSession.mockResolvedValue({
    user: { id: ADMIN_ID, name: "Sam Lee", email: "sam@example.com" },
  });
  requestByToken.mockResolvedValue(FOUND);
  openRequest.mockResolvedValue(OPEN);
  authorizeAction.mockResolvedValue({ ok: true });
  acceptRequest.mockResolvedValue(ACCEPTED);
  recordAuditEvents.mockResolvedValue(undefined);
  recordAuditEvent.mockResolvedValue(undefined);
  closeRequest.mockResolvedValue(true);
  alertHighRiskAudit.mockImplementation(() => {
    order.push("alert");
  });
  sendTransferredNotices.mockImplementation(() => {
    order.push("emails");
    return Promise.resolve();
  });
  sendDeclinedNotice.mockResolvedValue(undefined);
  commit.error = null;
  planTransferMoves.mockResolvedValue([]);
  offersDigest.mockResolvedValue(false);
  planIncludesDigest.mockResolvedValue(true);
});

// Every route goes through the same link check.
const ROUTES: [string, () => Promise<Response>][] = [
  ["GET view", view],
  ["POST accept", () => accept()],
  ["POST decline", decline],
];

describe.each(ROUTES)("%s link check", (_name, call) => {
  function expectNothingDone(): void {
    expect(authorizeAction).not.toHaveBeenCalled();
    expect(acceptRequest).not.toHaveBeenCalled();
    expect(closeRequest).not.toHaveBeenCalled();
    expect(recordAuditEvent).not.toHaveBeenCalled();
    expect(recordAuditEvents).not.toHaveBeenCalled();
  }

  it("answers 401 session_required when signed out", async () => {
    getSession.mockResolvedValue(null);

    const response = await call();

    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({
      code: "session_required",
      error: "Sign in to open this request.",
    });
    expect(requestByToken).not.toHaveBeenCalled();
    expectNothingDone();
  });

  it("answers 404 request_closed for an unknown or expired token", async () => {
    requestByToken.mockResolvedValue(null);

    const response = await call();

    expect(response.status).toBe(404);
    expect((await response.json()).code).toBe("request_closed");
    expect(requestByToken).toHaveBeenCalledWith(TOKEN);
    expectNothingDone();
  });

  it("answers 404 request_closed when the request can no longer go through", async () => {
    openRequest.mockResolvedValue(null);

    const response = await call();

    expect(response.status).toBe(404);
    expect((await response.json()).code).toBe("request_closed");
    expect(openRequest).toHaveBeenCalledWith(ORG);
    expectNothingDone();
  });

  it("answers 404 request_closed when a newer request replaced it, even to the same admin", async () => {
    openRequest.mockResolvedValue({ ...OPEN, id: "req_2" });

    const response = await call();

    expect(response.status).toBe(404);
    expect((await response.json()).code).toBe("request_closed");
    expectNothingDone();
  });

  it("answers 403 not_recipient to another signed-in account", async () => {
    getSession.mockResolvedValue({
      user: { id: "u_other", email: "other@example.com" },
    });

    const response = await call();

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      code: "not_recipient",
      signedInAs: "other@example.com",
    });
    expectNothingDone();
  });

  it("names a wallet login by its address, not its synthetic email", async () => {
    getSession.mockResolvedValue({
      user: {
        id: "u_other",
        // Built, so the contract-address scan does not flag a test value.
        email: `0x${"5290".repeat(10)}@wallet.keeperhub.com`,
      },
    });

    const response = await call();

    expect(response.status).toBe(403);
    const { signedInAs } = await response.json();
    expect(signedInAs).not.toContain("@");
    expect(signedInAs).toMatch(/^0x5290/i);
  });
});

describe("openLink", () => {
  it("hands back the session and the request for the asked admin", async () => {
    const opened = await openLink(new Request(BASE), TOKEN);

    expect(opened).toMatchObject({
      ok: true,
      request: FOUND,
      session: { user: { id: ADMIN_ID } },
    });
  });
});

describe("GET /api/ownership-transfers/:token", () => {
  it("shows what the link asks", async () => {
    const response = await view();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      organizationId: ORG,
      organizationName: "Acme Ops",
      fromName: "Alex Rivera",
      fromEmail: "alex@example.com",
      expiresAt: EXPIRES.toISOString(),
      offerDigest: false,
    });
  });

  it("does not show a wallet login as the requester's email", async () => {
    requestByToken.mockResolvedValue({
      ...FOUND,
      fromEmail: `0x${"ab".repeat(20)}@wallet.keeperhub.com`,
    });

    expect((await (await view()).json()).fromEmail).toBeNull();
  });

  it("names a requester with no name by email", async () => {
    requestByToken.mockResolvedValue({ ...FOUND, fromName: null });

    expect((await (await view()).json()).fromName).toBe("alex@example.com");
  });

  it("answers 500 when the lookup throws", async () => {
    requestByToken.mockRejectedValue(new Error("db down"));

    expect((await view()).status).toBe(500);
    expect(logSystemError).toHaveBeenCalled();
  });
});

describe("POST /api/ownership-transfers/:token/accept", () => {
  it("passes the step-up refusal through and changes nothing", async () => {
    authorizeAction.mockResolvedValue({
      ok: false,
      response: NextResponse.json(
        { error: "Codes required", code: "factors_required" },
        { status: 401 }
      ),
    });

    const response = await accept({ code: "123456" });

    expect(response.status).toBe(401);
    expect((await response.json()).code).toBe("factors_required");
    expect(acceptRequest).not.toHaveBeenCalled();
    expect(recordAuditEvents).not.toHaveBeenCalled();
    expect(alertHighRiskAudit).not.toHaveBeenCalled();
    await emailsSent();
    expect(sendTransferredNotices).not.toHaveBeenCalled();
  });

  it("asks the admin's own step-up for the request's organization", async () => {
    await accept({ code: "123456", emailOtp: "654321", signature: 42 });

    expect(authorizeAction).toHaveBeenCalledWith(
      expect.objectContaining({
        session: expect.objectContaining({ user: expect.anything() }),
        action: "org_ownership_accept",
        roleFloor: "admin",
        organizationId: ORG,
        body: { code: "123456", emailOtp: "654321", signature: undefined },
      })
    );
  });

  it("transfers in one transaction with three linked audit events", async () => {
    const response = await accept({ code: "123456", emailOtp: "654321" });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      success: true,
      organizationId: ORG,
    });
    expect(acceptRequest).toHaveBeenCalledWith(TX, {
      requestId: "req_1",
      token: TOKEN,
      userId: ADMIN_ID,
    });
    const [events, executor] = recordAuditEvents.mock.calls[0];
    expect(executor).toBe(TX);
    const actor = {
      userId: ADMIN_ID,
      organizationId: ORG,
      authMethod: "session",
    };
    expect(events).toHaveLength(3);
    expect(events).toMatchObject([
      {
        action: "org.ownership_transferred",
        resourceType: "organization",
        resourceId: ORG,
        before: {
          ownerMemberId: "m_owner",
          walletCreatorIds: [OWNER_ID, "u_old"],
          walletEmails: ["alex@example.com"],
        },
        after: {
          ownerMemberId: "m_admin",
          requestedBy: OWNER_ID,
          walletCreatorIds: [ADMIN_ID],
          walletEmails: ["sam@example.com"],
        },
        actor,
        metadata: { ip: "1.2.3.4" },
        correlationId: "corr_1",
      },
      {
        action: "member.role_changed",
        resourceType: "member",
        resourceId: "m_owner",
        before: { role: "owner" },
        after: { role: "admin" },
        actor,
        correlationId: "corr_1",
      },
      {
        action: "member.role_changed",
        resourceType: "member",
        resourceId: "m_admin",
        before: { role: "admin" },
        after: { role: "owner" },
        actor,
        correlationId: "corr_1",
      },
    ]);
  });

  it("alerts and emails both people only after the commit", async () => {
    await accept();
    await emailsSent();

    expect(order).toEqual(["commit", "alert", "emails"]);
    expect(alertHighRiskAudit).toHaveBeenCalledWith({
      action: "org.ownership_transferred",
      actorUserId: ADMIN_ID,
      organizationId: ORG,
      resourceType: "organization",
      resourceId: ORG,
    });
    expect(sendTransferredNotices).toHaveBeenCalledWith({
      organizationId: ORG,
      previousOwnerUserId: OWNER_ID,
      newOwnerUserId: ADMIN_ID,
      moved: { billing: false, wallet: true },
    });
  });

  it("records no wallet creator when the organization has no wallet", async () => {
    acceptRequest.mockResolvedValue({
      ...ACCEPTED,
      previousWalletCreatorIds: [],
      previousWalletEmails: [],
      walletEmail: null,
    });

    await accept();
    await emailsSent();

    const [[first]] = recordAuditEvents.mock.calls[0];
    expect(first.after.walletCreatorIds).toEqual([]);
    expect(first.after.walletEmails).toEqual([]);
    expect(sendTransferredNotices.mock.calls[0][0].moved).toEqual({
      billing: false,
      wallet: false,
    });
  });

  it("answers before the emails are sent, and still 200 when they fail", async () => {
    sendTransferredNotices.mockReturnValue(new Promise(() => undefined));
    expect((await accept()).status).toBe(200);

    sendTransferredNotices.mockRejectedValue(new Error("sendgrid down"));
    const response = await accept();
    await emailsSent();
    expect(response.status).toBe(200);
  });

  it.each([
    "REQUEST_GONE",
    "NOT_OWNER",
    "TARGET_NOT_ADMIN",
    "TARGET_DEACTIVATED",
    "TARGET_NOT_FOUND",
  ])(
    "answers 404 request_closed on %s with no audit, alert or email",
    async (error) => {
      acceptRequest.mockResolvedValue({ success: false, error });

      const response = await accept();

      expect(response.status).toBe(404);
      expect((await response.json()).code).toBe("request_closed");
      expect(recordAuditEvents).not.toHaveBeenCalled();
      expect(alertHighRiskAudit).not.toHaveBeenCalled();
      await emailsSent();
      expect(sendTransferredNotices).not.toHaveBeenCalled();
    }
  );

  it("answers 404 request_closed when Postgres broke a deadlock on this side", async () => {
    acceptRequest.mockRejectedValue(
      Object.assign(new Error("Failed query"), {
        cause: Object.assign(new Error("deadlock detected"), { code: "40P01" }),
      })
    );

    const response = await accept();

    expect(response.status).toBe(404);
    expect((await response.json()).code).toBe("request_closed");
    expect(logSystemError).not.toHaveBeenCalled();
    expect(logSystemWarn).toHaveBeenCalledTimes(1);
    expect(alertHighRiskAudit).not.toHaveBeenCalled();
    await emailsSent();
    expect(sendTransferredNotices).not.toHaveBeenCalled();
  });

  it("answers 500 when the transaction throws, with no alert or email", async () => {
    acceptRequest.mockRejectedValue(new Error("boom"));

    const response = await accept();

    expect(response.status).toBe(500);
    expect((await response.json()).error).toBe("Failed to accept ownership");
    expect(logSystemError.mock.calls[0][0]).toBe("db");
    expect(alertHighRiskAudit).not.toHaveBeenCalled();
    await emailsSent();
    expect(sendTransferredNotices).not.toHaveBeenCalled();
  });
});

describe("POST /api/ownership-transfers/:token/accept outside changes", () => {
  // A change outside the database; records when it is applied and reverted.
  function fakeMove(
    name: string,
    applyError?: Error,
    kind: TransferMoveKind = TRANSFER_MOVE_KINDS.walletEmail
  ) {
    return {
      kind,
      from: `${name}-from@example.com`,
      to: `${name}-to@example.com`,
      apply: vi.fn(() => {
        order.push(name);
        return applyError ? Promise.reject(applyError) : Promise.resolve();
      }),
      revert: vi.fn(() => {
        order.push(`${name}-revert`);
        return Promise.resolve();
      }),
    };
  }

  it("plans the changes for the requester and the accepting admin", async () => {
    await accept();

    expect(planTransferMoves).toHaveBeenCalledWith({
      organizationId: ORG,
      previousOwnerUserId: OWNER_ID,
      newOwnerUserId: ADMIN_ID,
    });
  });

  it("applies every change inside the transaction, before the commit", async () => {
    const billing = fakeMove("billing");
    const wallet = fakeMove("wallet");
    planTransferMoves.mockResolvedValue([billing, wallet]);

    const response = await accept();
    await emailsSent();

    expect(response.status).toBe(200);
    expect(order).toEqual(["billing", "wallet", "commit", "alert", "emails"]);
    expect(billing.revert).not.toHaveBeenCalled();
    expect(wallet.revert).not.toHaveBeenCalled();
  });

  it("applies nothing when the request is closed", async () => {
    const billing = fakeMove("billing");
    planTransferMoves.mockResolvedValue([billing]);
    acceptRequest.mockResolvedValue({ success: false, error: "REQUEST_GONE" });

    expect((await accept()).status).toBe(404);
    expect(billing.apply).not.toHaveBeenCalled();
    expect(billing.revert).not.toHaveBeenCalled();
  });

  it("records the billing email move in the trail and tells both people", async () => {
    planTransferMoves.mockResolvedValue([
      fakeMove("billing", undefined, TRANSFER_MOVE_KINDS.billingEmail),
      fakeMove("wallet"),
    ]);

    await accept();
    await emailsSent();

    const [[first]] = recordAuditEvents.mock.calls[0];
    expect(first.before.billingEmail).toBe("billing-from@example.com");
    expect(first.after.billingEmail).toBe("billing-to@example.com");
    expect(sendTransferredNotices.mock.calls[0][0].moved).toEqual({
      billing: true,
      wallet: true,
    });
  });

  it("leaves billing out of the trail when it does not move", async () => {
    await accept();

    const [[first]] = recordAuditEvents.mock.calls[0];
    expect(first.before).not.toHaveProperty("billingEmail");
    expect(first.after).not.toHaveProperty("billingEmail");
  });

  it("refuses the transfer when a provider cannot be read, logged as a provider error", async () => {
    planTransferMoves.mockRejectedValue(
      new TransferMoveError(new Error("turnkey down"))
    );

    const response = await accept();
    await emailsSent();

    expect(logSystemError.mock.calls[0][0]).toBe("provider");
    expect(response.status).toBe(500);
    expect(acceptRequest).not.toHaveBeenCalled();
    expect(sendTransferredNotices).not.toHaveBeenCalled();
  });

  it("rolls back and reverts only the started changes, newest first, when one fails", async () => {
    const billing = fakeMove("billing");
    const wallet = fakeMove(
      "wallet",
      new TransferMoveError(new Error("turnkey timeout"))
    );
    const later = fakeMove("later");
    planTransferMoves.mockResolvedValue([billing, wallet, later]);

    const response = await accept();
    await emailsSent();

    expect(response.status).toBe(500);
    expect(order).toEqual([
      "billing",
      "wallet",
      "wallet-revert",
      "billing-revert",
    ]);
    expect(later.apply).not.toHaveBeenCalled();
    expect(later.revert).not.toHaveBeenCalled();
    expect(logSystemError.mock.calls[0][0]).toBe("provider");
    expect(alertHighRiskAudit).not.toHaveBeenCalled();
    expect(sendTransferredNotices).not.toHaveBeenCalled();
  });

  it("reverts every change when the commit fails after them", async () => {
    planTransferMoves.mockResolvedValue([
      fakeMove("billing"),
      fakeMove("wallet"),
    ]);
    commit.error = new Error("connection reset");

    const response = await accept();
    await emailsSent();

    expect(response.status).toBe(500);
    expect(order).toEqual([
      "billing",
      "wallet",
      "wallet-revert",
      "billing-revert",
    ]);
    expect(sendTransferredNotices).not.toHaveBeenCalled();
  });

  it("reverts every change when the commit loses a deadlock", async () => {
    const billing = fakeMove("billing");
    planTransferMoves.mockResolvedValue([billing]);
    commit.error = Object.assign(new Error("Failed query"), {
      cause: Object.assign(new Error("deadlock detected"), { code: "40P01" }),
    });

    const response = await accept();

    expect(response.status).toBe(404);
    expect((await response.json()).code).toBe("request_closed");
    expect(billing.revert).toHaveBeenCalledTimes(1);
  });
});

describe("POST /api/ownership-transfers/:token/decline", () => {
  it("closes the request, audits it and emails the owner", async () => {
    const response = await decline();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ declined: true });
    expect(closeRequest).toHaveBeenCalledWith("req_1");
    expect(recordAuditEvent).toHaveBeenCalledWith({
      actor: { userId: ADMIN_ID, organizationId: ORG, authMethod: "session" },
      action: "org.ownership_transfer_declined",
      resourceType: "member",
      resourceId: "m_admin",
      metadata: { ip: "1.2.3.4" },
    });
    await emailsSent();
    expect(sendDeclinedNotice).toHaveBeenCalledWith({
      organizationId: ORG,
      fromUserId: OWNER_ID,
      toUserId: ADMIN_ID,
    });
    expect(acceptRequest).not.toHaveBeenCalled();
  });

  it("answers 404 request_closed when it was already gone", async () => {
    closeRequest.mockResolvedValue(false);

    const response = await decline();

    expect(response.status).toBe(404);
    expect((await response.json()).code).toBe("request_closed");
    expect(recordAuditEvent).not.toHaveBeenCalled();
    await emailsSent();
    expect(sendDeclinedNotice).not.toHaveBeenCalled();
  });

  it("answers 500 when closing throws", async () => {
    closeRequest.mockRejectedValue(new Error("db down"));

    expect((await decline()).status).toBe(500);
    expect(logSystemError).toHaveBeenCalled();
  });
});

describe("the execution digest choice", () => {
  const CHANGE = {
    before: { enabled: true, cadences: ["daily"], subscriberUserIds: ["a"] },
    after: { enabled: true, cadences: ["daily"], subscriberUserIds: ["b"] },
  };

  it("says when there is a digest to take over", async () => {
    offersDigest.mockResolvedValue(true);
    expect(await (await view()).json()).toMatchObject({ offerDigest: true });
    expect(offersDigest).toHaveBeenCalledWith({
      organizationId: ORG,
      previousOwnerUserId: OWNER_ID,
      newOwnerUserId: ADMIN_ID,
    });
  });

  it.each([null, "true", 1, {}])(
    "refuses %j before the step-up",
    async (takeOverDigest) => {
      const res = await accept({ takeOverDigest });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({
        code: "invalid_take_over_digest",
      });
      expect(authorizeAction).not.toHaveBeenCalled();
      expect(acceptRequest).not.toHaveBeenCalled();
    }
  );

  it("leaves the digest alone when the choice is left out", async () => {
    expect((await accept()).status).toBe(200);
    expect(planIncludesDigest).not.toHaveBeenCalled();
    expect(applyDigestChoice).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "applies %s in the transaction, audits it and tells both people",
    async (takeOverDigest) => {
      const move = {
        kind: "billing_email",
        from: "a",
        to: "b",
        apply: vi.fn(),
        revert: vi.fn(),
      };
      planTransferMoves.mockResolvedValue([move]);
      applyDigestChoice.mockResolvedValue({
        outcome: "taken_over",
        audit: CHANGE,
      });

      expect((await accept({ takeOverDigest })).status).toBe(200);

      expect(applyDigestChoice).toHaveBeenCalledWith(TX, {
        organizationId: ORG,
        previousOwnerUserId: OWNER_ID,
        newOwnerUserId: ADMIN_ID,
        takeOver: takeOverDigest,
        planIncluded: true,
      });
      const [events, executor] = recordAuditEvents.mock.calls[0];
      expect(executor).toBe(TX);
      expect(events).toHaveLength(4);
      expect(events[3]).toMatchObject({
        ...CHANGE,
        action: AUDIT_ACTIONS.orgDigestSettingsChanged,
        correlationId: "corr_1",
        actor: { userId: ADMIN_ID },
      });
      // The providers are changed last: only they need undoing by hand.
      expect(applyDigestChoice.mock.invocationCallOrder[0]).toBeLessThan(
        move.apply.mock.invocationCallOrder[0]
      );
      expect(sendTransferredNotices).toHaveBeenCalledWith(
        expect.objectContaining({ digest: "taken_over" })
      );
    }
  );

  it("passes on that the plan no longer includes the digest", async () => {
    planIncludesDigest.mockResolvedValue(false);
    applyDigestChoice.mockResolvedValue({ outcome: "ignored" });
    await accept({ takeOverDigest: true });
    expect(applyDigestChoice).toHaveBeenCalledWith(
      TX,
      expect.objectContaining({ planIncluded: false })
    );
  });

  it("reads the plan before the step-up, so a failure costs no codes", async () => {
    planIncludesDigest.mockRejectedValue(new Error("db down"));
    expect((await accept({ takeOverDigest: true })).status).toBe(500);
    expect(authorizeAction).not.toHaveBeenCalled();
  });

  it("still opens the link when the digest cannot be read", async () => {
    offersDigest.mockRejectedValue(new Error("db down"));
    const res = await view();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ offerDigest: false });
    expect(logSystemError).toHaveBeenCalledOnce();
  });

  it("adds no audit event when the choice no longer applied", async () => {
    applyDigestChoice.mockResolvedValue({ outcome: "ignored" });
    expect((await accept({ takeOverDigest: true })).status).toBe(200);
    expect(recordAuditEvents.mock.calls[0][0]).toHaveLength(3);
    expect(sendTransferredNotices).toHaveBeenCalledWith(
      expect.objectContaining({ digest: "ignored" })
    );
  });

  it("does not touch the digest when the request is closed", async () => {
    acceptRequest.mockResolvedValue({ success: false });
    expect((await accept({ takeOverDigest: true })).status).toBe(404);
    expect(applyDigestChoice).not.toHaveBeenCalled();
  });
});
