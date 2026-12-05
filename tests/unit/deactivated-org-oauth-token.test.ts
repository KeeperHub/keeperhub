import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { mockUsersFindFirst, mockGetRole } = vi.hoisted(() => ({
  mockUsersFindFirst: vi.fn(),
  mockGetRole: vi.fn(),
}));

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

vi.mock("@sentry/nextjs", () => ({ captureMessage: vi.fn() }));

vi.mock("@/lib/security/org-role", () => ({ getOrgRole: mockGetRole }));

process.env.OAUTH_JWT_SECRET = "test-secret-32-bytes-long-enough-for-hs256";

import {
  authenticateOAuthToken,
  createAccessToken,
} from "@/lib/mcp/oauth-auth";

async function authenticate(): Promise<
  Awaited<ReturnType<typeof authenticateOAuthToken>>
> {
  const token = await createAccessToken({
    sub: "user-1",
    org: "org-1",
    scope: "read",
  });
  return await authenticateOAuthToken(
    new Request("http://localhost/api/anything", {
      headers: { Authorization: `Bearer ${token}` },
    })
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mockUsersFindFirst.mockResolvedValue({ deactivatedAt: null });
});

describe("oauth token for a deactivated organization", () => {
  it("is refused when the role lookup finds no active membership", async () => {
    mockGetRole.mockResolvedValue(null);
    const result = await authenticate();
    expect(result.authenticated).toBe(false);
    expect(result.statusCode).toBe(401);
  });

  it("is accepted when the organization is active", async () => {
    mockGetRole.mockResolvedValue("admin");
    const result = await authenticate();
    expect(result.authenticated).toBe(true);
    expect(result.organizationId).toBe("org-1");
  });
});
