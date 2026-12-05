import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  roleRows: [] as { role: string }[],
  getConnection: vi.fn(),
  revokeConnection: vi.fn(),
}));

vi.mock("@/lib/middleware/auth-helpers", () => ({
  getDualAuthContext: (...args: unknown[]) => mocks.auth(...args),
}));

vi.mock("@/lib/db", () => ({
  db: {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({ limit: vi.fn(async () => mocks.roleRows) })),
      })),
    })),
  },
}));

vi.mock("@/lib/mcp/connections", () => ({
  getConnection: (...args: unknown[]) => mocks.getConnection(...args),
  revokeConnection: (...args: unknown[]) => mocks.revokeConnection(...args),
}));

vi.mock("@/lib/mcp/scope-policy", () => ({ bumpScopeEpoch: vi.fn() }));
vi.mock("@/lib/security/audit-log", () => ({
  buildAuditMetadata: () => ({}),
  recordAuditEvent: vi.fn(),
}));

import { DELETE } from "@/app/api/mcp/connections/[connectionId]/route";
import { GET } from "@/app/api/organizations/[organizationId]/wallet-lookup/route";
import { isCrossOrgTokenCaller } from "@/lib/middleware/org-binding";

describe("isCrossOrgTokenCaller", () => {
  it("refuses oauth and api-key callers on another org", () => {
    expect(isCrossOrgTokenCaller("oauth", "org-a", "org-b")).toBe(true);
    expect(isCrossOrgTokenCaller("api-key", "org-a", "org-b")).toBe(true);
  });

  it("accepts token callers on their own org", () => {
    expect(isCrossOrgTokenCaller("oauth", "org-a", "org-a")).toBe(false);
    expect(isCrossOrgTokenCaller("api-key", "org-a", "org-a")).toBe(false);
  });

  it("leaves session callers to the membership check", () => {
    expect(isCrossOrgTokenCaller("session", "org-a", "org-b")).toBe(false);
  });
});

describe("wallet-lookup org binding", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.roleRows = [{ role: "owner" }];
  });

  const call = (): Promise<Response> =>
    GET(new Request("http://localhost/api/organizations/org-b/wallet-lookup"), {
      params: Promise.resolve({ organizationId: "org-b" }),
    });

  it("refuses an oauth token minted for another org", async () => {
    mocks.auth.mockResolvedValue({
      authMethod: "oauth",
      organizationId: "org-a",
      userId: "u1",
    });
    expect((await call()).status).toBe(403);
  });

  it("lets an oauth token for the same org reach the membership check", async () => {
    mocks.auth.mockResolvedValue({
      authMethod: "oauth",
      organizationId: "org-b",
      userId: "u1",
    });
    expect((await call()).status).not.toBe(403);
  });

  it("leaves a session caller on another active org to the membership check", async () => {
    mocks.auth.mockResolvedValue({
      authMethod: "session",
      organizationId: "org-a",
      userId: "u1",
    });
    expect((await call()).status).not.toBe(403);
  });
});

describe("mcp connection DELETE scope", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.roleRows = [{ role: "owner" }];
    mocks.getConnection.mockResolvedValue({
      userId: "u1",
      clientName: "c",
      scope: "mcp:read",
    });
  });

  const call = (): Promise<Response> =>
    DELETE(new Request("http://localhost/api/mcp/connections/c1"), {
      params: Promise.resolve({ connectionId: "c1" }),
    });

  it("refuses a read-only token", async () => {
    mocks.auth.mockResolvedValue({
      authMethod: "oauth",
      organizationId: "org-a",
      userId: "u1",
      scope: "mcp:read",
    });
    expect((await call()).status).toBe(403);
    expect(mocks.revokeConnection).not.toHaveBeenCalled();
  });

  it("allows a write-scoped token and a session caller", async () => {
    mocks.auth.mockResolvedValue({
      authMethod: "oauth",
      organizationId: "org-a",
      userId: "u1",
      scope: "mcp:write",
    });
    expect((await call()).status).toBe(200);
    mocks.auth.mockResolvedValue({
      authMethod: "session",
      organizationId: "org-a",
      userId: "u1",
    });
    expect((await call()).status).toBe(200);
  });
});
