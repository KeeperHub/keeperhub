/**
 * Visibility and creator-freeze enforcement on user-facing integration routes.
 * The real authorization module runs against a mocked db; the route handlers
 * are imported as shipped.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

type Row = {
  id: string;
  createdBy: string;
  organizationId: string | null;
  visibility: "private" | "specific_members" | "organization";
};

const fx = vi.hoisted(() => ({
  rows: [] as unknown[],
  grants: [] as unknown[],
  deactivated: [] as unknown[],
}));

const DRIZZLE_NAME = Symbol.for("drizzle:Name");
vi.mock("@/lib/db", () => ({
  db: {
    select: () => ({
      from: (table: Record<symbol, string>) => ({
        where: () => {
          const name = table[DRIZZLE_NAME];
          if (name === "integrations") {
            return Promise.resolve(fx.rows);
          }
          if (name === "integration_grants") {
            return Promise.resolve(fx.grants);
          }
          if (name === "users") {
            return Promise.resolve(fx.deactivated);
          }
          return Promise.resolve([]);
        },
      }),
    }),
  },
}));

const dbFns = vi.hoisted(() => ({
  getIntegration: vi.fn(),
  updateIntegration: vi.fn(),
  deleteIntegration: vi.fn(),
}));
vi.mock("@/lib/db/integrations", () => dbFns);

const authMock = vi.hoisted(() => ({ getDualAuthContext: vi.fn() }));
vi.mock("@/lib/middleware/auth-helpers", () => authMock);
vi.mock("@/lib/middleware/require-scope", () => ({
  requireScope: () => null,
}));
vi.mock("@/lib/security/audit-log", () => ({
  recordAuditEvent: vi.fn(),
  buildAuditMetadata: () => ({}),
}));
vi.mock("@/lib/logging", () => ({
  ErrorCategory: { DATABASE: "database" },
  logSystemError: vi.fn(),
}));
vi.mock("@/lib/db/test-connection", () => ({
  handleDatabaseTest: vi.fn(),
  handlePluginTest: vi.fn(() => Promise.resolve({ status: "success" })),
}));

import { DELETE, GET, PUT } from "@/app/api/integrations/[integrationId]/route";
import { POST as TEST } from "@/app/api/integrations/[integrationId]/test/route";
import {
  canCallerSeeIntegration,
  isIntegrationVisibleToCaller,
} from "@/lib/integrations/authorization";

const params = { params: Promise.resolve({ integrationId: "int_1" }) };

function setRow(overrides: Partial<Row>): void {
  const row: Row = {
    id: "int_1",
    createdBy: "creator",
    organizationId: "org_1",
    visibility: "organization",
    ...overrides,
  };
  fx.rows = [row];
  dbFns.getIntegration.mockResolvedValue({
    id: row.id,
    createdBy: row.createdBy,
    name: "n",
    type: "slack",
    config: {},
    createdAt: new Date(),
    updatedAt: new Date(),
  });
}

function asUser(userId: string | null): void {
  authMock.getDualAuthContext.mockResolvedValue({
    userId,
    organizationId: "org_1",
    scope: "*",
    authMethod: userId ? "session" : "api-key",
  });
}

function req(method: string): Request {
  return new Request("https://x.test/api/integrations/int_1", {
    method,
    headers: { "content-type": "application/json" },
    body: method === "GET" || method === "DELETE" ? undefined : "{}",
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  fx.rows = [];
  fx.grants = [];
  fx.deactivated = [];
  dbFns.updateIntegration.mockResolvedValue({
    id: "int_1",
    name: "n",
    type: "slack",
    config: {},
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  dbFns.deleteIntegration.mockResolvedValue(true);
});

describe("isIntegrationVisibleToCaller", () => {
  const base = {
    id: "int_1",
    createdBy: "creator",
    organizationId: "org_1",
  } as const;
  const member = { userId: "u2", organizationId: "org_1" };

  it("lets the creator see a private integration", () => {
    expect(
      isIntegrationVisibleToCaller(
        { ...base, visibility: "private" },
        { userId: "creator", organizationId: "org_1" },
        false
      )
    ).toBe(true);
  });

  it("hides a private integration from other members", () => {
    expect(
      isIntegrationVisibleToCaller(
        { ...base, visibility: "private" },
        member,
        false
      )
    ).toBe(false);
  });

  it("requires a grant for specific_members", () => {
    const row = { ...base, visibility: "specific_members" } as const;
    expect(isIntegrationVisibleToCaller(row, member, false)).toBe(false);
    expect(isIntegrationVisibleToCaller(row, member, true)).toBe(true);
  });

  it("shows organization integrations to org members only", () => {
    const row = { ...base, visibility: "organization" } as const;
    expect(isIntegrationVisibleToCaller(row, member, false)).toBe(true);
    expect(
      isIntegrationVisibleToCaller(
        row,
        { userId: "u2", organizationId: "org_2" },
        false
      )
    ).toBe(false);
  });

  it("gives the org principal organization visibility only", () => {
    const org = { userId: null, organizationId: "org_1" };
    expect(
      isIntegrationVisibleToCaller(
        { ...base, visibility: "organization" },
        org,
        false
      )
    ).toBe(true);
    expect(
      isIntegrationVisibleToCaller(
        { ...base, visibility: "specific_members" },
        org,
        true
      )
    ).toBe(false);
    expect(
      isIntegrationVisibleToCaller(
        { ...base, visibility: "private" },
        org,
        false
      )
    ).toBe(false);
  });
});

describe("canCallerSeeIntegration", () => {
  it("honours a stored grant", async () => {
    setRow({ visibility: "specific_members" });
    expect(
      await canCallerSeeIntegration("int_1", {
        userId: "u2",
        organizationId: "org_1",
      })
    ).toBe(false);
    fx.grants = [{ integrationId: "int_1" }];
    expect(
      await canCallerSeeIntegration("int_1", {
        userId: "u2",
        organizationId: "org_1",
      })
    ).toBe(true);
  });
});

describe("integration routes", () => {
  it("allows organization visibility for any member", async () => {
    setRow({ visibility: "organization" });
    asUser("u2");
    expect((await GET(req("GET"), params)).status).toBe(200);
    expect((await PUT(req("PUT"), params)).status).toBe(200);
    expect((await TEST(req("POST"), params)).status).toBe(200);
    expect((await DELETE(req("DELETE"), params)).status).toBe(200);
  });

  it("returns 404 on every route for another member's private integration", async () => {
    setRow({ visibility: "private" });
    asUser("u2");
    expect((await GET(req("GET"), params)).status).toBe(404);
    expect((await PUT(req("PUT"), params)).status).toBe(404);
    expect((await TEST(req("POST"), params)).status).toBe(404);
    expect((await DELETE(req("DELETE"), params)).status).toBe(404);
    expect(dbFns.updateIntegration).not.toHaveBeenCalled();
    expect(dbFns.deleteIntegration).not.toHaveBeenCalled();
  });

  it("lets the creator use a private integration", async () => {
    setRow({ visibility: "private" });
    asUser("creator");
    expect((await GET(req("GET"), params)).status).toBe(200);
  });

  it("returns 404 for specific_members without a grant and 200 with one", async () => {
    setRow({ visibility: "specific_members" });
    asUser("u2");
    expect((await GET(req("GET"), params)).status).toBe(404);
    fx.grants = [{ integrationId: "int_1" }];
    expect((await GET(req("GET"), params)).status).toBe(200);
  });

  it("limits a caller without a user to organization visibility", async () => {
    asUser(null);
    setRow({ visibility: "organization" });
    expect((await GET(req("GET"), params)).status).toBe(200);
    setRow({ visibility: "specific_members" });
    fx.grants = [{ integrationId: "int_1" }];
    expect((await GET(req("GET"), params)).status).toBe(404);
  });

  it("returns 403 on update and test when the creator is deactivated", async () => {
    setRow({ visibility: "organization" });
    fx.deactivated = [{ id: "creator" }];
    asUser("u2");
    expect((await PUT(req("PUT"), params)).status).toBe(403);
    expect((await TEST(req("POST"), params)).status).toBe(403);
    expect(dbFns.updateIntegration).not.toHaveBeenCalled();
  });
});
