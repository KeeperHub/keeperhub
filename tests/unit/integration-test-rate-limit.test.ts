import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockAuth, mockHandleDatabaseTest, mockHandlePluginTest } = vi.hoisted(
  () => ({
    mockAuth: vi.fn(),
    mockHandleDatabaseTest: vi.fn(),
    mockHandlePluginTest: vi.fn(),
  })
);

vi.mock("server-only", () => ({}));

vi.mock("@/lib/db/test-connection", () => ({
  handleDatabaseTest: mockHandleDatabaseTest,
  handlePluginTest: mockHandlePluginTest,
}));

vi.mock("@/lib/middleware/auth-helpers", () => ({
  getDualAuthContext: mockAuth,
}));

vi.mock("@/lib/middleware/require-scope", () => ({
  requireScope: vi.fn(() => null),
}));

import { __resetIntegrationTestRateLimitForTests } from "@/app/api/integrations/_lib/rate-limit";
import { POST } from "@/app/api/integrations/test/route";

const LIMIT = 20;

function authFor(userId: string | null, apiKeyId: string | null = null) {
  return {
    userId,
    organizationId: "org-1",
    authMethod: userId ? "session" : "api-key",
    apiKeyId,
    isAnonymous: false,
  };
}

function post(): Promise<Response> {
  return POST(
    new Request("http://localhost/api/integrations/test", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "database", config: { host: "x" } }),
    })
  ) as Promise<Response>;
}

describe("POST /api/integrations/test rate limit", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __resetIntegrationTestRateLimitForTests();
    mockAuth.mockResolvedValue(authFor("user-1"));
    mockHandleDatabaseTest.mockResolvedValue({
      status: "success",
      message: "Connection successful",
    });
  });

  it("returns 429 with Retry-After on the 21st request in a minute", async () => {
    for (let i = 0; i < LIMIT; i++) {
      expect((await post()).status).toBe(200);
    }
    const response = await post();

    expect(response.status).toBe(429);
    expect(Number(response.headers.get("Retry-After"))).toBeGreaterThan(0);
    await expect(response.json()).resolves.toEqual({
      error: "Too many connection tests. Please try again shortly.",
    });
  });

  it("keeps a separate bucket per user", async () => {
    for (let i = 0; i < LIMIT; i++) {
      await post();
    }
    expect((await post()).status).toBe(429);

    mockAuth.mockResolvedValue(authFor("user-2"));
    expect((await post()).status).toBe(200);
  });

  it("buckets api key callers by key id", async () => {
    mockAuth.mockResolvedValue(authFor(null, "key-1"));
    for (let i = 0; i < LIMIT; i++) {
      await post();
    }
    expect((await post()).status).toBe(429);

    mockAuth.mockResolvedValue(authFor(null, "key-2"));
    expect((await post()).status).toBe(200);
  });

  it("does not count unauthenticated requests", async () => {
    mockAuth.mockResolvedValue({ error: "Unauthorized", status: 401 });
    for (let i = 0; i < LIMIT + 1; i++) {
      expect((await post()).status).toBe(401);
    }

    mockAuth.mockResolvedValue(authFor("user-1"));
    expect((await post()).status).toBe(200);
  });
});
