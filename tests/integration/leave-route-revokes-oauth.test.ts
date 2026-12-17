import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
// Policy has its own suites, including one against a real database. Here it
// must not stand between the request and the behaviour under test.
vi.mock("@/lib/security/org-role", () => ({
  getOrgRole: async () => "owner",
}));
vi.mock("@/lib/policy/control-plane", () => ({
  enforceControlPlane: async () => null,
  decideControlPlane: async () => ({ blocked: false, reason: "unmanaged" }),
}));

const USER_ID = "user-1";
const ORG_ID = "org-1";

const {
  mockGetSession,
  mockGetActiveOrgId,
  mockRecordAudit,
  mockLogWarn,
  selectState,
  txDeleteCalls,
  txUpdateCalls,
} = vi.hoisted(() => ({
  mockGetSession: vi.fn(),
  mockGetActiveOrgId: vi.fn(),
  mockRecordAudit: vi.fn(),
  mockLogWarn: vi.fn(),
  selectState: {
    currentMember: [] as unknown[],
    lockedWith: undefined as string | undefined,
  },
  txDeleteCalls: [] as Array<{ table: unknown; whereArg: unknown }>,
  txUpdateCalls: [] as Array<{ table: unknown; values: unknown }>,
}));

vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: mockGetSession } },
}));

vi.mock("@/lib/auth-session-token-hash", () => ({
  hashSessionToken: (token: string): string => `hashed:${token}`,
}));

vi.mock("@/lib/middleware/org-context", () => ({
  getActiveOrgId: mockGetActiveOrgId,
}));

vi.mock("@/lib/security/audit-log", () => ({
  buildAuditMetadata: () => ({}),
  recordAuditEvent: mockRecordAudit,
}));

vi.mock("@/lib/logging", () => ({
  ErrorCategory: { DATABASE: "DATABASE" },
  logSystemError: vi.fn(),
  logSystemWarn: mockLogWarn,
}));

// Capture the structured filter objects so the test can assert exactly which
// rows the route targets.
vi.mock("drizzle-orm", () => ({
  and: (...conditions: unknown[]) => ({ op: "and", conditions }),
  eq: (column: unknown, value: unknown) => ({ op: "eq", column, value }),
}));

vi.mock("@/lib/db/schema", () => ({
  member: {
    id: "member.id",
    organizationId: "member.organizationId",
    userId: "member.userId",
    role: "member.role",
  },
  sessions: { token: "sessions.token" },
  mcpOauthRefreshTokens: {
    userId: "mcp.userId",
    organizationId: "mcp.organizationId",
  },
}));

const txStub = {
  select: vi.fn(() => ({
    from: vi.fn(() => ({
      where: vi.fn(() => ({
        limit: vi.fn(() => ({
          for: vi.fn((strength: string) => {
            selectState.lockedWith = strength;
            return Promise.resolve(selectState.currentMember);
          }),
        })),
      })),
    })),
  })),
  delete: vi.fn((table: unknown) => ({
    where: vi.fn((whereArg: unknown) => {
      txDeleteCalls.push({ table, whereArg });
      return Promise.resolve(undefined);
    }),
  })),
  update: vi.fn((table: unknown) => ({
    set: vi.fn((values: unknown) => {
      txUpdateCalls.push({ table, values });
      return { where: vi.fn().mockResolvedValue(undefined) };
    }),
  })),
};

vi.mock("@/lib/db", () => ({
  db: {
    transaction: vi.fn(async (cb: (tx: typeof txStub) => Promise<unknown>) => {
      return await cb(txStub);
    }),
  },
}));

import { POST } from "@/app/api/organizations/[organizationId]/leave/route";

// No body by default: leaving takes none.
function buildRequest(body?: string): Request {
  return new Request(`http://localhost/api/organizations/${ORG_ID}/leave`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });
}

function buildContext(): { params: Promise<{ organizationId: string }> } {
  return { params: Promise.resolve({ organizationId: ORG_ID }) };
}

type EqCondition = { op: "eq"; column: string; value: unknown };
type AndCondition = { op: "and"; conditions: EqCondition[] };

beforeEach(() => {
  vi.clearAllMocks();
  selectState.lockedWith = undefined;
  txDeleteCalls.length = 0;
  txUpdateCalls.length = 0;
  selectState.currentMember = [];
  mockGetActiveOrgId.mockReturnValue(null);
  mockGetSession.mockResolvedValue({
    user: { id: USER_ID },
    session: { token: "raw-token" },
  });
});

const deletedTables = (): unknown[] => txDeleteCalls.map((c) => c.table);

describe("POST /api/organizations/[id]/leave -- OAuth refresh token revocation", () => {
  it("deletes the leaving user's MCP OAuth refresh tokens for the org", async () => {
    selectState.currentMember = [{ id: "member-1", role: "member" }];

    const response = await POST(buildRequest("{}"), buildContext());

    expect(response.status).toBe(200);

    const oauthDelete = txDeleteCalls.find((call) => {
      const where = call.whereArg as AndCondition;
      return (
        where?.op === "and" &&
        where.conditions.some((c) => c.column === "mcp.userId")
      );
    });

    expect(oauthDelete).toBeDefined();
    const conditions = (
      (oauthDelete as { whereArg: unknown }).whereArg as AndCondition
    ).conditions;
    expect(conditions).toContainEqual({
      op: "eq",
      column: "mcp.userId",
      value: USER_ID,
    });
    expect(conditions).toContainEqual({
      op: "eq",
      column: "mcp.organizationId",
      value: ORG_ID,
    });
  });
});

describe("POST /api/organizations/[id]/leave -- who can leave", () => {
  it("refuses the owner with owner_must_transfer and removes nothing", async () => {
    selectState.currentMember = [{ id: "member-1", role: "owner" }];
    mockGetActiveOrgId.mockReturnValue(ORG_ID);

    const response = await POST(buildRequest(), buildContext());

    expect(response.status).toBe(409);
    const body = (await response.json()) as { error: string; code: string };
    expect(body.code).toBe("owner_must_transfer");
    expect(body.error).toBe(
      "You are the Owner, so you cannot leave. If there is no Admin yet, make someone an Admin or invite one. Transfer ownership to an Admin (they accept by email), then leave. Or delete the organization (withdraw its funds first)."
    );
    expect(txDeleteCalls).toEqual([]);
    expect(txUpdateCalls).toEqual([]);
    expect(mockRecordAudit).not.toHaveBeenCalled();
  });

  it("answers the keep-an-Owner refusal with a 409, not a 500", async () => {
    selectState.currentMember = [{ id: "member-1", role: "member" }];
    txStub.delete.mockImplementationOnce(() => {
      throw Object.assign(new Error("would leave no owner"), {
        code: "23514",
        constraint_name: "member_org_keeps_owner",
      });
    });

    const response = await POST(buildRequest(), buildContext());

    expect(response.status).toBe(409);
    const body = (await response.json()) as { code: string };
    expect(body.code).toBe("ORGANIZATION_MUST_KEEP_OWNER");
    expect(mockRecordAudit).not.toHaveBeenCalled();
    expect(mockLogWarn).toHaveBeenCalledWith(
      "DATABASE",
      "[Org] Refused a leave that would leave no Owner",
      expect.anything()
    );
  });

  it("locks the member row it reads, so an accept committing meanwhile is seen", async () => {
    selectState.currentMember = [{ id: "member-1", role: "member" }];

    await POST(buildRequest(), buildContext());

    expect(selectState.lockedWith).toBe("update");
  });

  it("refuses a stored role list that includes owner", async () => {
    selectState.currentMember = [{ id: "member-1", role: "admin,owner" }];

    const response = await POST(buildRequest(), buildContext());

    expect(response.status).toBe(409);
    expect(txDeleteCalls).toEqual([]);
  });

  it("ignores a newOwnerMemberId: the owner is still refused and nobody is promoted", async () => {
    selectState.currentMember = [{ id: "member-1", role: "owner" }];

    const response = await POST(
      buildRequest(JSON.stringify({ newOwnerMemberId: "member-2" })),
      buildContext()
    );

    expect(response.status).toBe(409);
    expect(((await response.json()) as { code: string }).code).toBe(
      "owner_must_transfer"
    );
    expect(txDeleteCalls).toEqual([]);
    expect(txUpdateCalls).toEqual([]);
    expect(mockRecordAudit).not.toHaveBeenCalled();
  });

  it.each([
    ["no body", undefined],
    ["an empty body", ""],
    ["a body that is not JSON", "not json"],
  ])("lets a non-owner leave with %s", async (_label, body) => {
    selectState.currentMember = [{ id: "member-1", role: "admin" }];

    const response = await POST(buildRequest(body), buildContext());

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true });
  });

  it("removes a non-owner's membership and tokens, clears the active org and records member.left", async () => {
    selectState.currentMember = [{ id: "member-1", role: "viewer" }];
    mockGetActiveOrgId.mockReturnValue(ORG_ID);

    const response = await POST(buildRequest(), buildContext());

    expect(response.status).toBe(200);
    expect(deletedTables()).toHaveLength(2);
    expect(txDeleteCalls[0]?.whereArg).toEqual({
      op: "eq",
      column: "member.id",
      value: "member-1",
    });
    // Only the session's active org changes; no role is touched.
    expect(txUpdateCalls).toEqual([
      {
        table: { token: "sessions.token" },
        values: { activeOrganizationId: null },
      },
    ]);
    expect(mockRecordAudit).toHaveBeenCalledOnce();
    expect(mockRecordAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "member.left",
        resourceId: USER_ID,
        actor: expect.objectContaining({ organizationId: ORG_ID }),
      })
    );
  });

  it("leaves the session alone when the org left is not the active one", async () => {
    selectState.currentMember = [{ id: "member-1", role: "member" }];

    const response = await POST(buildRequest(), buildContext());

    expect(response.status).toBe(200);
    expect(txUpdateCalls).toEqual([]);
  });

  it("refuses someone who is not a member with not_member", async () => {
    const response = await POST(buildRequest(), buildContext());

    expect(response.status).toBe(403);
    expect(((await response.json()) as { code: string }).code).toBe(
      "not_member"
    );
    expect(txDeleteCalls).toEqual([]);
    expect(mockRecordAudit).not.toHaveBeenCalled();
  });

  it("refuses a caller who is not signed in", async () => {
    mockGetSession.mockResolvedValue(null);

    const response = await POST(buildRequest(), buildContext());

    expect(response.status).toBe(401);
    expect(txDeleteCalls).toEqual([]);
  });
});
