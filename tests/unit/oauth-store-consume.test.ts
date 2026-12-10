import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

type Row = Record<string, unknown>;

const rows: { code: Row | null; refresh: Row | null } = {
  code: null,
  refresh: null,
};

// Single-statement delete that hands the row to exactly one caller.
function takeRow(key: "code" | "refresh"): Promise<Row[]> {
  const row = rows[key];
  rows[key] = null;
  return Promise.resolve(row ? [row] : []);
}

vi.mock("@/lib/db/schema", () => ({
  mcpOauthAuthCodes: { code: "code" },
  mcpOauthClients: {},
  mcpOauthRefreshTokens: { tokenHash: "tokenHash" },
}));

vi.mock("@/lib/db", () => ({
  db: {
    delete: (table: { code?: string }) => ({
      where: () => ({
        returning: () => takeRow(table.code ? "code" : "refresh"),
      }),
    }),
  },
}));

import { consumeAuthCode, consumeRefreshToken } from "@/lib/mcp/oauth-store";

const FUTURE = new Date(Date.now() + 100_000);

beforeEach(() => {
  rows.code = {
    clientId: "client-1",
    redirectUri: "https://example.com/cb",
    scope: "mcp:read",
    userId: "user-1",
    organizationId: "org-1",
    codeChallenge: "challenge",
    codeChallengeMethod: "S256",
    expiresAt: FUTURE,
  };
  rows.refresh = {
    clientId: "client-1",
    userId: "user-1",
    organizationId: "org-1",
    scope: "mcp:read",
    expiresAt: FUTURE,
    connectedAt: null,
    createdAt: new Date(),
  };
});

describe("oauth-store single-use consumption", () => {
  it("yields an authorization code to exactly one of two concurrent callers", async () => {
    const results = await Promise.all([
      consumeAuthCode("code-1"),
      consumeAuthCode("code-1"),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it("yields a refresh token to exactly one of two concurrent callers", async () => {
    const results = await Promise.all([
      consumeRefreshToken("refresh-1"),
      consumeRefreshToken("refresh-1"),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it("returns nothing for an expired code but still removes it", async () => {
    rows.code = { ...(rows.code as Row), expiresAt: new Date(Date.now() - 1) };
    expect(await consumeAuthCode("code-1")).toBeUndefined();
    expect(rows.code).toBeNull();
  });

  it("returns nothing for an expired refresh token", async () => {
    rows.refresh = {
      ...(rows.refresh as Row),
      expiresAt: new Date(Date.now() - 1),
    };
    expect(await consumeRefreshToken("refresh-1")).toBeUndefined();
  });
});
