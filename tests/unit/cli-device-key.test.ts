import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { inserted, policy } = vi.hoisted(() => ({
  inserted: [] as Record<string, unknown>[],
  policy: { epoch: 0, orgMaxScope: null, memberMaxScope: null } as {
    epoch: number;
    orgMaxScope: string | null;
    memberMaxScope: string | null;
  },
}));
vi.mock("@/lib/db", () => ({
  db: {
    insert: () => ({
      values: (row: Record<string, unknown>) => {
        inserted.push(row);
        return { returning: () => Promise.resolve([{ id: "key-1", ...row }]) };
      },
    }),
  },
}));
vi.mock("@/lib/mcp/scope-policy", async (original) => ({
  ...(await original<typeof import("@/lib/mcp/scope-policy")>()),
  getScopePolicyForMint: () => Promise.resolve(policy),
}));
vi.mock("@/lib/security/api-key-notification", () => ({
  notifyApiKeyChange: vi.fn(),
}));
const audited = vi.hoisted(() => vi.fn());
vi.mock("@/lib/security/audit-log", () => ({ recordAuditEvent: audited }));

import { issueCliDeviceApiKey } from "@/lib/organization-api-key";

const DAY = 24 * 60 * 60 * 1000;

async function issuedTo(role: string): Promise<Record<string, unknown>> {
  await issueCliDeviceApiKey({
    userId: "user-1",
    userEmail: null,
    organizationId: "org-1",
    role,
  });
  return inserted.at(-1) as Record<string, unknown>;
}

describe("the key a CLI login gets", () => {
  beforeEach(() => {
    inserted.length = 0;
    policy.orgMaxScope = null;
    policy.memberMaxScope = null;
  });

  it("lasts 30 days", async () => {
    const before = Date.now();
    const { expiresAt } = await issuedTo("owner");
    const lasts = (expiresAt as Date).getTime() - before;
    expect(lasts).toBeGreaterThanOrEqual(30 * DAY);
    expect(lasts).toBeLessThan(30 * DAY + 60_000);
  });

  it("is recorded with its access and end date", async () => {
    const { expiresAt } = await issuedTo("member");
    expect(audited).toHaveBeenLastCalledWith(
      expect.objectContaining({
        after: expect.objectContaining({
          scope: "mcp:write",
          expiresAt: (expiresAt as Date).toISOString(),
        }),
      })
    );
  });

  it("is full for an Admin or Owner, read and write for a Member", async () => {
    expect((await issuedTo("owner")).scope).toBeNull();
    expect((await issuedTo("admin")).scope).toBeNull();
    expect((await issuedTo("member")).scope).toBe("mcp:write");
  });

  it("never goes above the organization's or the person's agent limit", async () => {
    policy.orgMaxScope = "mcp:write";
    expect((await issuedTo("owner")).scope).toBe("mcp:write");
    policy.memberMaxScope = "mcp:read";
    expect((await issuedTo("owner")).scope).toBe("mcp:read");
    expect((await issuedTo("member")).scope).toBe("mcp:read");
  });
});
