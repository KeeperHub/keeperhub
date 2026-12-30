import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const { openDeleteRequest, hasOpenDeleteRequest } = vi.hoisted(() => ({
  openDeleteRequest: vi.fn(),
  hasOpenDeleteRequest: vi.fn(),
}));
vi.mock("@/lib/org/delete-request", () => ({
  openDeleteRequest,
  hasOpenDeleteRequest,
}));

const USER_ID = "user-1";

const {
  mockGetSession,
  mockUsersFindFirst,
  mockAuthorizeAction,
  mockOwnedOrgs,
  mockBlocking,
  txUpdateCalls,
  txDeleteCalls,
} = vi.hoisted(() => ({
  mockGetSession: vi.fn(),
  mockUsersFindFirst: vi.fn(),
  mockAuthorizeAction: vi.fn(),
  mockOwnedOrgs: vi.fn(),
  mockBlocking: vi.fn(),
  txUpdateCalls: [] as Array<{ table: unknown; value: unknown }>,
  txDeleteCalls: [] as Array<{ table: unknown }>,
}));

vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: mockGetSession } },
}));

vi.mock("@/lib/middleware/authorize-action", () => ({
  authorizeAction: mockAuthorizeAction,
}));

vi.mock("@/lib/org/owned-orgs", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/org/owned-orgs")>()),
  ownedOrgsWithOthers: mockOwnedOrgs,
  ownedOrgsBlockingDeactivation: mockBlocking,
}));

// A `.where()` result that is awaitable (for the users update, which awaits it
// directly) AND exposes `.returning()` (for the sessions delete and org-keys
// update, which read back the rows they touched for the audit cascade).
function whereWithReturning() {
  return Object.assign(Promise.resolve(undefined), {
    returning: vi.fn().mockResolvedValue([]),
  });
}

// Track every tx.update / tx.delete call in order so the test asserts on
// what the route actually did, not on the identity of internal mock tokens
// for each schema table. This is sturdier than routing-by-table-string and
// catches unexpected extra writes.
const txStub = {
  select: vi.fn().mockReturnValue({
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockResolvedValue([{ count: 0 }]),
    }),
  }),
  update: vi.fn((table: unknown) => ({
    set: vi.fn((value: unknown) => {
      txUpdateCalls.push({ table, value });
      return { where: vi.fn(whereWithReturning) };
    }),
  })),
  delete: vi.fn((table: unknown) => {
    txDeleteCalls.push({ table });
    return { where: vi.fn(whereWithReturning) };
  }),
};

vi.mock("@/lib/db", () => ({
  db: {
    query: { users: { findFirst: mockUsersFindFirst } },
    transaction: vi.fn(async (cb: (tx: typeof txStub) => Promise<unknown>) => {
      await cb(txStub);
    }),
  },
}));

vi.mock("@/lib/db/schema", () => ({
  users: { id: "id" },
  sessions: { userId: "user_id" },
  organizationApiKeys: {
    id: "id",
    createdBy: "created_by",
    revokedAt: "revoked_at",
  },
  walletAddress: { userId: "user_id" },
}));

vi.mock("@/lib/logging", () => ({
  ErrorCategory: { AUTH: "AUTH" },
  logSystemError: vi.fn(),
}));

// Keep the real actor/correlation builders the route uses; no-op the audit
// writers so this test stays focused on the cascade's DB writes. The schema
// mock above intentionally omits securityAuditLog, so the writers must not run.
vi.mock("@/lib/security/audit-log", async (importActual) => {
  const actual =
    await importActual<typeof import("@/lib/security/audit-log")>();
  return { ...actual, recordAuditEvent: vi.fn(), recordAuditEvents: vi.fn() };
});

import { POST } from "@/app/api/user/delete/route";
import { recordAuditEvents } from "@/lib/security/audit-log";

function buildRequest(body: unknown): Request {
  return new Request("http://localhost/api/user/delete", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  txUpdateCalls.length = 0;
  txDeleteCalls.length = 0;
  mockAuthorizeAction.mockResolvedValue({ ok: true });
  mockOwnedOrgs.mockResolvedValue([]);
  mockBlocking.mockResolvedValue({ blocking: [], cancelled: [] });
});

const ACME = [{ id: "org-1", name: "Acme Ops", hasAdmin: true }];
const REFUSED = {
  error:
    "You are the Owner of Acme Ops. Transfer ownership to an Admin (they accept by email), then deactivate your account.",
  code: "owner_must_transfer",
  organizations: ACME,
};

describe("POST /api/user/delete -- an Owner with others in the organization", () => {
  beforeEach(() => {
    mockGetSession.mockResolvedValue({ user: { id: USER_ID } });
    mockUsersFindFirst.mockResolvedValue({
      id: USER_ID,
      isAnonymous: false,
      deactivatedAt: null,
    });
  });

  it("refuses before the step-up, so no code is emailed and nothing is written", async () => {
    mockOwnedOrgs.mockResolvedValue(ACME);

    const response = await POST(buildRequest({ confirmation: "DEACTIVATE" }));

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual(REFUSED);
    expect(mockAuthorizeAction).not.toHaveBeenCalled();
    expect(txUpdateCalls).toHaveLength(0);
    expect(txDeleteCalls).toHaveLength(0);
  });

  it("refuses while they asked for a delete: before the step-up, and again under lock", async () => {
    hasOpenDeleteRequest.mockResolvedValueOnce(true);
    const early = await POST(buildRequest({ confirmation: "DEACTIVATE" }));
    expect(early.status).toBe(409);
    expect((await early.json()).code).toBe("organization_delete_open");
    expect(mockAuthorizeAction).not.toHaveBeenCalled();

    hasOpenDeleteRequest.mockResolvedValueOnce(false).mockResolvedValue(true);
    const late = await POST(buildRequest({ confirmation: "DEACTIVATE" }));
    expect(late.status).toBe(409);
    expect((await late.json()).code).toBe("organization_delete_open");
    expect(hasOpenDeleteRequest).toHaveBeenLastCalledWith(USER_ID, txStub);
    expect(txDeleteCalls).toHaveLength(0);
    hasOpenDeleteRequest.mockReset();
  });

  it("refuses when an accept made them Owner after the first check", async () => {
    mockBlocking.mockResolvedValue({ blocking: ACME, cancelled: [] });

    const response = await POST(buildRequest({ confirmation: "DEACTIVATE" }));

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual(REFUSED);
    // Checked again under lock, inside the transaction, before any write.
    expect(mockBlocking).toHaveBeenCalledWith(txStub, USER_ID);
    expect(txUpdateCalls).toHaveLength(0);
    expect(txDeleteCalls).toHaveLength(0);
    // Its invitation cancels roll back with it: no events for them.
    expect(recordAuditEvents).not.toHaveBeenCalled();
  });

  it("deactivates a sole Owner or a non-owner as before", async () => {
    const response = await POST(buildRequest({ confirmation: "DEACTIVATE" }));

    expect(response.status).toBe(200);
    // The locked check runs inside the transaction (order: DB race test).
    expect(mockBlocking).toHaveBeenCalledWith(txStub, USER_ID);
    expect(mockOwnedOrgs).toHaveBeenCalledWith(expect.anything(), USER_ID);
    expect(mockAuthorizeAction).toHaveBeenCalledTimes(1);
    expect(txUpdateCalls).toHaveLength(2);
  });
});

describe("POST /api/user/delete", () => {
  it("performs three writes inside a transaction: users update, sessions delete, org-keys revoke", async () => {
    mockGetSession.mockResolvedValue({ user: { id: USER_ID } });
    mockUsersFindFirst.mockResolvedValue({
      id: USER_ID,
      isAnonymous: false,
      deactivatedAt: null,
    });

    const response = await POST(buildRequest({ confirmation: "DEACTIVATE" }));

    expect(response.status).toBe(200);

    // Two updates: users (deactivatedAt) then organizationApiKeys (revokedAt).
    expect(txUpdateCalls).toHaveLength(2);

    const usersUpdate = txUpdateCalls[0].value as {
      deactivatedAt: Date;
      updatedAt: Date;
    };
    expect(usersUpdate.deactivatedAt).toBeInstanceOf(Date);
    expect(usersUpdate.updatedAt).toBeInstanceOf(Date);

    const orgKeysUpdate = txUpdateCalls[1].value as { revokedAt: Date };
    expect(orgKeysUpdate.revokedAt).toBeInstanceOf(Date);

    // One delete: sessions.
    expect(txDeleteCalls).toHaveLength(1);
  });

  it("rejects when confirmation is missing without entering the transaction", async () => {
    mockGetSession.mockResolvedValue({ user: { id: USER_ID } });

    const response = await POST(buildRequest({ confirmation: "wrong" }));

    expect(response.status).toBe(400);
    expect(txUpdateCalls).toHaveLength(0);
    expect(txDeleteCalls).toHaveLength(0);
  });

  it("rejects when account is already deactivated without entering the transaction", async () => {
    mockGetSession.mockResolvedValue({ user: { id: USER_ID } });
    mockUsersFindFirst.mockResolvedValue({
      id: USER_ID,
      isAnonymous: false,
      deactivatedAt: new Date("2026-01-01T00:00:00Z"),
    });

    const response = await POST(buildRequest({ confirmation: "DEACTIVATE" }));

    expect(response.status).toBe(400);
    expect(txUpdateCalls).toHaveLength(0);
    expect(txDeleteCalls).toHaveLength(0);
  });

  it("rejects unauthenticated callers without entering the transaction", async () => {
    mockGetSession.mockResolvedValue(null);

    const response = await POST(buildRequest({ confirmation: "DEACTIVATE" }));

    expect(response.status).toBe(401);
    expect(txUpdateCalls).toHaveLength(0);
    expect(txDeleteCalls).toHaveLength(0);
  });
});
