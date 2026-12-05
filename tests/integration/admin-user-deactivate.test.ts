import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const TEST_SECRET = "kha_test-admin-secret-12345";
const TEST_USER_ID = "user-abc123";
const TEST_EMAIL = "blocked@example.com";
const TEST_NAME = "Blocked User";

type MockUser =
  | {
      id: string;
      name: string | null;
      email: string;
      deactivatedAt: Date | null;
    }
  | undefined;

let mockUserForSelect: MockUser;
const { cancelOwnedOrgInvitations, recordAuditEvent, recordAuditEvents } =
  vi.hoisted(() => ({
    cancelOwnedOrgInvitations: vi.fn(),
    recordAuditEvent: vi.fn(),
    recordAuditEvents: vi.fn(),
  }));
let mockShouldThrow = false;
// Rows the guarded users update changed: none when another deactivation won.
let mockUpdated: { id: string }[] = [];

vi.mock("@/lib/db", () => {
  const txMock = {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn(() =>
            Promise.resolve(mockUserForSelect ? [mockUserForSelect] : [])
          ),
        })),
      })),
    })),
    update: vi.fn(() => ({
      set: vi.fn(() => ({
        where: vi.fn(() =>
          Object.assign(Promise.resolve(), {
            returning: vi.fn(() => Promise.resolve(mockUpdated)),
          })
        ),
      })),
    })),
    delete: vi.fn(() => ({
      where: vi.fn(() => Promise.resolve()),
    })),
  };

  return {
    db: {
      transaction: vi.fn((fn: (tx: typeof txMock) => Promise<unknown>) => {
        if (mockShouldThrow) {
          throw new Error("DB error");
        }
        return fn(txMock);
      }),
    },
  };
});

vi.mock("@/lib/db/schema", () => ({
  users: {
    id: "id",
    name: "name",
    email: "email",
    deactivatedAt: "deactivated_at",
    updatedAt: "updated_at",
  },
  sessions: { userId: "user_id" },
  member: { id: "id", userId: "user_id" },
  organizationApiKeys: { createdBy: "created_by", revokedAt: "revoked_at" },
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/org/owned-orgs", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/org/owned-orgs")>()),
  cancelOwnedOrgInvitations,
}));
vi.mock("@/lib/security/audit-log", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/security/audit-log")>()),
  recordAuditEvent,
  recordAuditEvents,
}));

vi.mock("@/lib/logging", () => ({
  ErrorCategory: { DATABASE: "database", EXTERNAL_SERVICE: "external_service" },
  logSystemError: vi.fn(),
}));

const sendAccountDeactivatedEmail = vi.fn(
  (_data: { email: string; name?: string | null }) => Promise.resolve(true)
);
vi.mock("@/lib/email", () => ({
  sendAccountDeactivatedEmail: (data: {
    email: string;
    name?: string | null;
  }) => sendAccountDeactivatedEmail(data),
}));

import { POST } from "@/app/api/admin/users/[userId]/deactivate/route";

function makeRequest(token?: string, body?: unknown): Request {
  const headers: Record<string, string> = {};
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return new Request(
    "http://localhost/api/admin/users/user-abc123/deactivate",
    {
      method: "POST",
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }
  );
}

function makeContext(userId = TEST_USER_ID) {
  return { params: Promise.resolve({ userId }) };
}

describe("POST /api/admin/users/:userId/deactivate", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    cancelOwnedOrgInvitations.mockResolvedValue([]);
    mockUserForSelect = undefined;
    mockShouldThrow = false;
    mockUpdated = [{ id: TEST_USER_ID }];
    vi.stubEnv("KH_ADMIN_SECRET", TEST_SECRET);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe("authentication", () => {
    it("returns 401 when KH_ADMIN_SECRET is not configured", async () => {
      vi.stubEnv("KH_ADMIN_SECRET", "");
      const res = await POST(makeRequest(TEST_SECRET), makeContext());
      expect(res.status).toBe(401);
    });

    it("returns 401 when Authorization header is missing", async () => {
      const res = await POST(makeRequest(), makeContext());
      expect(res.status).toBe(401);
    });

    it("returns 401 when secret is wrong", async () => {
      const res = await POST(makeRequest("wrong-secret"), makeContext());
      expect(res.status).toBe(401);
      const data = await res.json();
      expect(data.error).toBe("Invalid KH admin secret");
    });
  });

  describe("happy path", () => {
    it("deactivates the user and returns userId and deactivatedAt", async () => {
      mockUserForSelect = {
        id: TEST_USER_ID,
        name: TEST_NAME,
        email: TEST_EMAIL,
        deactivatedAt: null,
      };

      const res = await POST(makeRequest(TEST_SECRET), makeContext());
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.userId).toBe(TEST_USER_ID);
      expect(data.deactivatedAt).toBeDefined();
      expect(data.email).toBeUndefined();
      // Locks the member rows and cancels the owned orgs' invitations.
      expect(cancelOwnedOrgInvitations).toHaveBeenCalledWith(
        expect.anything(),
        TEST_USER_ID
      );
    });

    it("records each cancelled invitation under the deactivation's correlation id", async () => {
      mockUserForSelect = {
        id: TEST_USER_ID,
        name: TEST_NAME,
        email: TEST_EMAIL,
        deactivatedAt: null,
      };
      cancelOwnedOrgInvitations.mockResolvedValueOnce([
        { id: "inv1", organizationId: "o1", email: "a@x.test", role: "admin" },
        { id: "inv2", organizationId: "o2", email: "b@x.test", role: "member" },
      ]);

      const res = await POST(makeRequest(TEST_SECRET), makeContext());

      expect(res.status).toBe(200);
      // Written in the transaction, with the cancels.
      const [events, executor] = recordAuditEvents.mock.calls[0];
      expect(executor).toBeDefined();
      expect(events).toHaveLength(2);
      expect(events[0]).toMatchObject({
        action: "member.invitation_cancelled",
        resourceType: "invitation",
        resourceId: "inv1",
        actor: { organizationId: "o1", authMethod: "kh-admin" },
        before: { email: "a@x.test", role: "admin" },
        metadata: { reason: "owner_deactivated" },
      });
      const root = recordAuditEvent.mock.calls[0][0];
      expect(root.action).toBe("account.deactivated");
      expect(root.metadata.invitationsCancelled).toBe(2);
      const ids = new Set([
        root.correlationId,
        ...events.map((e: { correlationId: string }) => e.correlationId),
      ]);
      expect(ids.size).toBe(1);
      expect(root.correlationId).toBeTruthy();
    });
  });

  describe("two deactivations at once", () => {
    it("answers 409 when another one got there first, and records nothing", async () => {
      mockUserForSelect = {
        id: TEST_USER_ID,
        name: TEST_NAME,
        email: TEST_EMAIL,
        deactivatedAt: null,
      };
      mockUpdated = [];

      const res = await POST(makeRequest(TEST_SECRET), makeContext());

      expect(res.status).toBe(409);
      expect(recordAuditEvent).not.toHaveBeenCalled();
      expect(recordAuditEvents).not.toHaveBeenCalled();
      expect(sendAccountDeactivatedEmail).not.toHaveBeenCalled();
    });
  });

  describe("deactivation email", () => {
    it("emails the user once on a successful deactivation", async () => {
      mockUserForSelect = {
        id: TEST_USER_ID,
        name: TEST_NAME,
        email: TEST_EMAIL,
        deactivatedAt: null,
      };

      const res = await POST(makeRequest(TEST_SECRET), makeContext());
      expect(res.status).toBe(200);
      expect(sendAccountDeactivatedEmail).toHaveBeenCalledTimes(1);
      expect(sendAccountDeactivatedEmail).toHaveBeenCalledWith({
        email: TEST_EMAIL,
        name: TEST_NAME,
      });
    });

    it("does not email when notifyUser is false", async () => {
      mockUserForSelect = {
        id: TEST_USER_ID,
        name: TEST_NAME,
        email: TEST_EMAIL,
        deactivatedAt: null,
      };

      const res = await POST(
        makeRequest(TEST_SECRET, { notifyUser: false }),
        makeContext()
      );
      expect(res.status).toBe(200);
      expect(sendAccountDeactivatedEmail).not.toHaveBeenCalled();
    });

    it("does not email on a 404", async () => {
      mockUserForSelect = undefined;
      const res = await POST(makeRequest(TEST_SECRET), makeContext());
      expect(res.status).toBe(404);
      expect(sendAccountDeactivatedEmail).not.toHaveBeenCalled();
    });

    it("does not email on a 409", async () => {
      mockUserForSelect = {
        id: TEST_USER_ID,
        name: TEST_NAME,
        email: TEST_EMAIL,
        deactivatedAt: new Date(),
      };
      const res = await POST(makeRequest(TEST_SECRET), makeContext());
      expect(res.status).toBe(409);
      expect(sendAccountDeactivatedEmail).not.toHaveBeenCalled();
    });

    it("still returns 200 when the email send throws", async () => {
      mockUserForSelect = {
        id: TEST_USER_ID,
        name: TEST_NAME,
        email: TEST_EMAIL,
        deactivatedAt: null,
      };
      sendAccountDeactivatedEmail.mockRejectedValueOnce(
        new Error("sendgrid down")
      );

      const res = await POST(makeRequest(TEST_SECRET), makeContext());
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.userId).toBe(TEST_USER_ID);
    });
  });

  describe("error cases", () => {
    it("returns 404 when user does not exist", async () => {
      mockUserForSelect = undefined;

      const res = await POST(makeRequest(TEST_SECRET), makeContext());
      expect(res.status).toBe(404);
      const data = await res.json();
      expect(data.error).toBe("User not found");
    });

    it("returns 409 when user is already deactivated", async () => {
      mockUserForSelect = {
        id: TEST_USER_ID,
        name: TEST_NAME,
        email: TEST_EMAIL,
        deactivatedAt: new Date(),
      };

      const res = await POST(makeRequest(TEST_SECRET), makeContext());
      expect(res.status).toBe(409);
      const data = await res.json();
      expect(data.error).toBe("User is already deactivated");
    });

    it("returns 500 on database error", async () => {
      mockShouldThrow = true;
      const res = await POST(makeRequest(TEST_SECRET), makeContext());
      expect(res.status).toBe(500);
      const data = await res.json();
      expect(data.error).toBe("Internal server error");
    });
  });
});
