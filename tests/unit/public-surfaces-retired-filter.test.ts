import { beforeEach, describe, expect, it, vi } from "vitest";

const { whereArgs, NOT_RETIRED } = vi.hoisted(() => ({
  whereArgs: [] as unknown[],
  NOT_RETIRED: { type: "notRetired" },
}));

type Chain = Promise<unknown[]> & Record<string, unknown>;

function makeChain(): Chain {
  const chain = Promise.resolve([]) as unknown as Chain;
  for (const method of [
    "from",
    "innerJoin",
    "leftJoin",
    "orderBy",
    "groupBy",
    "limit",
    "offset",
  ]) {
    chain[method] = vi.fn(() => chain);
  }
  chain.where = vi.fn((arg: unknown) => {
    whereArgs.push(arg);
    return chain;
  });
  return chain;
}

vi.mock("server-only", () => ({}));

vi.mock("@/lib/db", () => ({
  db: { select: vi.fn(() => makeChain()) },
}));

vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: vi.fn().mockResolvedValue(null) } },
}));

vi.mock("@/lib/workflow/executable", () => ({
  workflowNotRetiredConditions: vi.fn(() => NOT_RETIRED),
}));

vi.mock("drizzle-orm", async (importOriginal) => {
  const actual = await importOriginal<typeof import("drizzle-orm")>();
  return {
    ...actual,
    and: vi.fn((...args: unknown[]) => ({ and: args })),
  };
});

function containsNotRetired(value: unknown): boolean {
  if (value === NOT_RETIRED) {
    return true;
  }
  if (value && typeof value === "object" && "and" in value) {
    return (value as { and: unknown[] }).and.some(containsNotRetired);
  }
  return false;
}

describe("public surfaces filter out retired workflows", () => {
  beforeEach(() => {
    whereArgs.length = 0;
  });

  it("Hub feed", async () => {
    const { GET } = await import("@/app/api/workflows/public/route");

    const response = await GET(
      new Request("http://localhost/api/workflows/public")
    );

    expect(response.status).toBe(200);
    expect(containsNotRetired(whereArgs[0])).toBe(true);
  });

  it("x402 discovery", async () => {
    const { GET } = await import("@/app/.well-known/x402/route");

    await GET();

    expect(containsNotRetired(whereArgs[0])).toBe(true);
  });

  it("public listing lookup by slug", async () => {
    const { getWorkflowListingPublic } = await import("@/lib/mcp/listing");

    const result = await getWorkflowListingPublic("some-slug");

    expect(result).toEqual({ ok: false, error: "NOT_FOUND" });
    expect(containsNotRetired(whereArgs[0])).toBe(true);
  });
});
