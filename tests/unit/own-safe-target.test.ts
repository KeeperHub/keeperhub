import { ethers } from "ethers";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { query } = vi.hoisted(() => ({
  query:
    vi.fn<(sql: string, params: unknown[]) => Promise<{ rows: unknown[] }>>(),
}));
// A real drizzle client over a fake wire, so the query itself is checked.
vi.mock("@/lib/db", async () => {
  const { drizzle } = await import("drizzle-orm/pg-proxy");
  return {
    db: drizzle(
      (sql, params) => query(sql, params) as Promise<{ rows: any[] }>
    ),
  };
});
vi.mock("@/lib/logging", () => ({
  ErrorCategory: { DATABASE: "database" },
  logSystemError: vi.fn(),
}));

import { ownSafeTargetRefusal } from "@/lib/safe/own-safe-target";

const SAFE = ethers.getAddress("0xabcdef0000000000000000000000000000000001");
const ROLES = ethers.getAddress("0xabcdef0000000000000000000000000000000002");
const OTHER = "0x9999999999999999999999999999999999999999";

const check = (targets: string[]) =>
  ownSafeTargetRefusal({ organizationId: "org-1", chainId: 1, targets });

describe("ownSafeTargetRefusal", () => {
  beforeEach(() => {
    query.mockReset();
    query.mockResolvedValue({ rows: [[SAFE, ROLES]] });
  });

  it("refuses the Safe and its role contract, however the address is cased", async () => {
    for (const target of [
      SAFE,
      SAFE.toLowerCase(),
      ROLES,
      ROLES.toLowerCase(),
      SAFE.slice(2),
      ethers.getIcapAddress(SAFE.toLowerCase()),
    ]) {
      expect(await check([target])).toMatchObject({
        errorClass: "user",
        index: 0,
      });
    }
  });

  it("refuses a target that is no address, which could be looked up", async () => {
    expect(await check(["my-safe.eth"])).toMatchObject({ index: 0 });
  });

  it("names the call refused in a batch", async () => {
    expect(await check([OTHER, SAFE])).toMatchObject({ index: 1 });
  });

  it("lets any other contract through, with a Safe, without roles and with none", async () => {
    expect(await check([OTHER])).toBeUndefined();
    query.mockResolvedValue({ rows: [[SAFE, null]] });
    expect(await check([OTHER, ROLES])).toBeUndefined();
    query.mockResolvedValue({ rows: [] });
    expect(await check([SAFE])).toBeUndefined();
  });

  it("reads this organization's Safes on this chain only", async () => {
    await check([OTHER]);
    const [sql, params] = query.mock.calls[0];
    // Left: most Safes have no role contract, and those matter most.
    expect(sql).toContain('left join "safe_roles"');
    expect(sql).toContain('"organization_id" = $1');
    expect(sql).toContain('"chain_id" = $2');
    expect(params).toEqual(["org-1", 1]);
  });

  it("refuses when the Safes cannot be read", async () => {
    query.mockRejectedValue(new Error("db down"));
    const refusal = await check([OTHER]);
    expect(refusal).toMatchObject({ errorClass: "system" });
    expect(refusal?.index).toBeUndefined();
  });
});
