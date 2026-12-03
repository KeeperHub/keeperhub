import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { mockAuth, mockRole, mockSetOrgMaxScope, mockSetMemberScopeCeiling } =
  vi.hoisted(() => ({
    mockAuth: vi.fn(),
    mockRole: vi.fn(),
    mockSetOrgMaxScope: vi.fn(),
    mockSetMemberScopeCeiling: vi.fn(),
  }));

vi.mock("@/lib/middleware/auth-helpers", () => ({
  getDualAuthContext: mockAuth,
}));

vi.mock("@/lib/db", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({ limit: () => Promise.resolve(mockRole()) }),
      }),
    }),
  },
}));

vi.mock("@/lib/mcp/connections", () => ({
  connectionsAboveCeiling: vi.fn().mockResolvedValue([]),
  exceedsCeiling: vi.fn().mockReturnValue(false),
  getMemberScopeCeiling: vi.fn().mockResolvedValue(null),
  getOrgMaxScope: vi.fn().mockResolvedValue(null),
  isSupportedScope: (s: unknown) =>
    s === "mcp:read" || s === "mcp:write" || s === "mcp:admin",
  setMemberScopeCeiling: mockSetMemberScopeCeiling,
  setOrgMaxScope: mockSetOrgMaxScope,
}));

vi.mock("@/lib/security/audit-log", () => ({
  buildAuditMetadata: () => ({}),
  recordAuditEvent: vi.fn().mockResolvedValue(undefined),
}));

import { PATCH } from "@/app/api/mcp/members/[userId]/route";
import { PUT } from "@/app/api/mcp/policy/route";

type Credential = { authMethod: string; scope?: string };

function authAs({ authMethod, scope }: Credential): void {
  mockAuth.mockResolvedValue({
    apiKeyId: authMethod === "api-key" ? "key-1" : null,
    authMethod,
    organizationId: "org-1",
    scope,
    userId: "user-1",
  });
}

function putPolicy(): Promise<Response> {
  return PUT(
    new Request("http://localhost/api/mcp/policy", {
      body: JSON.stringify({ maxScope: "mcp:read" }),
      method: "PUT",
    })
  );
}

function patchMember(): Promise<Response> {
  return PATCH(
    new Request("http://localhost/api/mcp/members/user-2", {
      body: JSON.stringify({ scope: "mcp:read" }),
      method: "PATCH",
    }),
    { params: Promise.resolve({ userId: "user-2" }) }
  );
}

const handlers = [
  { call: putPolicy, name: "PUT /api/mcp/policy", spy: mockSetOrgMaxScope },
  {
    call: patchMember,
    name: "PATCH /api/mcp/members/[userId]",
    spy: mockSetMemberScopeCeiling,
  },
];

describe.each(handlers)("$name admin scope", ({ call, spy }) => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRole.mockReturnValue([{ role: "admin" }]);
  });

  it.each([
    ["api-key", "mcp:read"],
    ["api-key", "mcp:write"],
    ["oauth", "mcp:read"],
    ["oauth", "mcp:write"],
  ])("refuses %s credential scoped %s", async (authMethod, scope) => {
    authAs({ authMethod, scope });
    const res = await call();
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error).toBe("insufficient_scope");
    expect(body.required_scope).toBe("mcp:admin");
    expect(spy).not.toHaveBeenCalled();
  });

  it.each(["api-key", "oauth"])(
    "allows %s credential with admin",
    async (m) => {
      authAs({ authMethod: m, scope: "mcp:admin" });
      const res = await call();
      expect(res.status).toBe(200);
      expect(spy).toHaveBeenCalledTimes(1);
    }
  );

  it("allows an admin session", async () => {
    authAs({ authMethod: "session" });
    const res = await call();
    expect(res.status).toBe(200);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("allows an api key with no scope", async () => {
    authAs({ authMethod: "api-key" });
    const res = await call();
    expect(res.status).toBe(200);
  });

  it("still refuses a non-admin member with admin scope", async () => {
    mockRole.mockReturnValue([{ role: "member" }]);
    authAs({ authMethod: "oauth", scope: "mcp:admin" });
    const res = await call();
    expect(res.status).toBe(403);
    expect(spy).not.toHaveBeenCalled();
  });
});
