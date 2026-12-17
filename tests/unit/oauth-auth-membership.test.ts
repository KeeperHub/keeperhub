import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { mockUsersFindFirst, mockGetRole } = vi.hoisted(() => ({
  mockUsersFindFirst: vi.fn(),
  mockGetRole: vi.fn(),
}));

// The auth path reads the scope epoch and records liveness; neither is what
// these tests exercise, so both are stubbed to their no-change answers.
vi.mock("@/lib/mcp/scope-policy", () => ({
  DEFAULT_EPOCH: 0,
  effectiveScope: (scope: string) => scope,
  getScopePolicy: vi.fn().mockResolvedValue({
    epoch: 0,
    memberMaxScope: null,
    orgMaxScope: null,
  }),
  getScopePolicyForMint: vi.fn().mockResolvedValue({
    epoch: 0,
    memberMaxScope: null,
    orgMaxScope: null,
  }),
}));

vi.mock("@/lib/mcp/connections", () => ({
  touchConnection: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/db", () => ({
  db: { query: { users: { findFirst: mockUsersFindFirst } } },
}));

vi.mock("@/lib/db/schema", () => ({ users: { id: "id" } }));

vi.mock("@sentry/nextjs", () => ({
  captureMessage: vi.fn(),
}));

vi.mock("@/lib/security/org-role", () => ({
  getOrgRole: mockGetRole,
}));

const TEST_SECRET = "test-secret-32-bytes-long-enough-for-hs256";
process.env.OAUTH_JWT_SECRET = TEST_SECRET;

import {
  authenticateOAuthToken,
  createAccessToken,
} from "@/lib/mcp/oauth-auth";

function buildRequestWithToken(
  token: string,
  init?: { method?: string; path?: string }
): Request {
  return new Request(`http://localhost${init?.path ?? "/api/anything"}`, {
    method: init?.method ?? "GET",
    headers: { Authorization: `Bearer ${token}` },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  // Default: the token subject is an active (non-deactivated) user so the
  // membership re-check is the only gate under test.
  mockUsersFindFirst.mockResolvedValue({ deactivatedAt: null });
});

describe("authenticateOAuthToken -- org membership re-check", () => {
  it("rejects a token whose subject is no longer a member of the org", async () => {
    const token = await createAccessToken({
      sub: "user-1",
      org: "org-1",
      scope: "read",
    });
    mockGetRole.mockResolvedValue(null);

    const result = await authenticateOAuthToken(buildRequestWithToken(token));

    expect(result.authenticated).toBe(false);
    expect(result.statusCode).toBe(401);
    expect(result.error).toBe(
      "User is no longer a member of this organization"
    );
    expect(mockGetRole).toHaveBeenCalledWith("user-1", "org-1");
  });

  it("authenticates a token whose subject is a current member", async () => {
    const token = await createAccessToken({
      sub: "user-1",
      org: "org-1",
      scope: "read",
    });
    mockGetRole.mockResolvedValue("member");

    const result = await authenticateOAuthToken(buildRequestWithToken(token));

    expect(result.authenticated).toBe(true);
    expect(result.userId).toBe("user-1");
    expect(result.organizationId).toBe("org-1");
    expect(result.scope).toBe("read");
    expect(result.roleScopeCeiling).toBeUndefined();
  });

  it("ends a viewer's connection that was granted write", async () => {
    const token = await createAccessToken({
      sub: "user-1",
      org: "org-1",
      scope: "mcp:read mcp:write",
    });
    mockGetRole.mockResolvedValue("viewer");

    const result = await authenticateOAuthToken(buildRequestWithToken(token));

    expect(result.authenticated).toBe(false);
    expect(result.statusCode).toBe(401);
  });

  it("lets a viewer's read-only connection read", async () => {
    const token = await createAccessToken({
      sub: "user-1",
      org: "org-1",
      scope: "mcp:read",
    });
    mockGetRole.mockResolvedValue("viewer");

    const result = await authenticateOAuthToken(
      buildRequestWithToken(token, { method: "POST", path: "/mcp" })
    );

    expect(result.authenticated).toBe(true);
    expect(result.scope).toBe("mcp:read");
    expect(result.roleScopeCeiling).toBe("mcp:read");
  });

  it("refuses a viewer's read-only connection on a write", async () => {
    const token = await createAccessToken({
      sub: "user-1",
      org: "org-1",
      scope: "mcp:read",
    });
    mockGetRole.mockResolvedValue("viewer");

    const result = await authenticateOAuthToken(
      buildRequestWithToken(token, { method: "POST", path: "/api/projects" })
    );

    expect(result.authenticated).toBe(false);
    expect(result.statusCode).toBe(403);
    expect(result.code).toBe("viewer_read_only");
  });
});
