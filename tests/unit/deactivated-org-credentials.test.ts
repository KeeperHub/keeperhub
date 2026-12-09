import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { state } = vi.hoisted(() => ({
  state: {
    rows: [] as unknown[],
    where: undefined as unknown,
    joins: [] as unknown[],
  },
}));

vi.mock("@/lib/db", () => {
  const chain: Record<string, unknown> = {};
  chain.from = () => chain;
  chain.innerJoin = (table: unknown) => {
    state.joins.push(table);
    return chain;
  };
  chain.leftJoin = () => chain;
  chain.where = (condition: unknown) => {
    state.where = condition;
    return chain;
  };
  chain.limit = () => Promise.resolve(state.rows);
  const update = { set: () => ({ where: () => Promise.resolve() }) };
  return { db: { select: () => chain, update: () => update } };
});

import { authenticateApiKey } from "@/lib/api-key-auth";
import { organization } from "@/lib/db/schema";
import { getOrgRole, isOrgActive } from "@/lib/security/org-role";

const DEACTIVATED_FILTER = '"organization"."deactivated_at" is null';
const dialect = new PgDialect();

function whereSql(): string {
  return dialect.sqlToQuery(state.where as never).sql;
}

beforeEach(() => {
  state.rows = [];
  state.where = undefined;
  state.joins = [];
});

describe("deactivated organization credentials", () => {
  it("scopes role lookups to active organizations", async () => {
    state.rows = [];
    expect(await getOrgRole("user-1", "org-1")).toBeNull();
    expect(state.joins).toContain(organization);
    expect(whereSql()).toContain(DEACTIVATED_FILTER);
  });

  it("returns the role for an active organization", async () => {
    state.rows = [{ role: "admin" }];
    expect(await getOrgRole("user-1", "org-1")).toBe("admin");
  });

  it("reports whether an organization is active", async () => {
    state.rows = [];
    expect(await isOrgActive("org-1")).toBe(false);
    expect(whereSql()).toContain(DEACTIVATED_FILTER);
    state.rows = [{ id: "org-1" }];
    expect(await isOrgActive("org-1")).toBe(true);
  });

  it("refuses an api key whose organization is deactivated", async () => {
    state.rows = [];
    const result = await authenticateApiKey(
      new Request("http://localhost/api/anything", {
        headers: { Authorization: "Bearer kh_test_secret_value_12345" },
      })
    );
    expect(result.authenticated).toBe(false);
    expect(result.statusCode).toBe(401);
    expect(state.joins).toContain(organization);
    expect(whereSql()).toContain(DEACTIVATED_FILTER);
  });

  it("accepts an api key whose organization is active", async () => {
    state.rows = [
      {
        id: "key-1",
        organizationId: "org-1",
        createdBy: null,
        creatorDeactivatedAt: null,
      },
    ];
    const result = await authenticateApiKey(
      new Request("http://localhost/api/anything", {
        headers: { Authorization: "Bearer kh_test_secret_value_12345" },
      })
    );
    expect(result.authenticated).toBe(true);
    expect(result.organizationId).toBe("org-1");
  });
});
