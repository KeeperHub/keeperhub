import { drizzle } from "drizzle-orm/pg-proxy";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

// Real query text, answered from a queue.
const h = vi.hoisted(() => ({
  asked: [] as { sql: string; params: unknown[] }[],
  answers: [] as unknown[][][],
}));
vi.mock("@/lib/db", () => {
  const db = drizzle((sql, params) => {
    h.asked.push({ sql, params });
    return Promise.resolve({
      rows:
        sql.startsWith("select") || sql.includes("returning")
          ? (h.answers.shift() ?? [])
          : [],
    });
  });
  Object.assign(db, {
    transaction: (run: (tx: unknown) => unknown) => run(db),
  });
  return { db };
});

import { createHash } from "node:crypto";
import {
  keepCliLoginOrganization,
  takeCliLoginOrganization,
} from "@/lib/cli-login-organization";

const keyOf = (code: string): string =>
  `cli-login:${createHash("sha256").update(code).digest("hex")}`;

const KEEP = {
  userCode: "abcd-1234",
  userId: "user-1",
  organizationId: "org-1",
};

describe("the organization a CLI login was approved for", () => {
  beforeEach(() => {
    h.asked.length = 0;
    h.answers.length = 0;
  });

  it("is kept under the person's own code, replacing an earlier one", async () => {
    h.answers.push([["dev-1", "2026-12-24 10:00:00"]]);
    expect(await keepCliLoginOrganization(KEEP)).toBe(true);
    const [find, drop, add] = h.asked;
    expect(find.params).toEqual(["ABCD1234", "user-1", 1]);
    expect(drop.sql).toContain("delete from");
    expect(drop.params).toEqual([keyOf("dev-1")]);
    expect(add.params).toEqual(
      expect.arrayContaining([keyOf("dev-1"), "org-1"])
    );
  });

  it("is not kept for a code this person does not hold", async () => {
    expect(await keepCliLoginOrganization(KEEP)).toBe(false);
    expect(h.asked).toHaveLength(1);
  });

  it("is taken once by the CLI's own code, only while it lasts", async () => {
    h.answers.push([["org-1"]]);
    expect(await takeCliLoginOrganization("dev-1")).toBe("org-1");
    expect(h.asked).toHaveLength(1);
    expect(h.asked[0].sql).toContain("delete from");
    expect(h.asked[0].sql).toContain('"expires_at" > ');
    expect(h.asked[0].params[0]).toBe(keyOf("dev-1"));
    expect(await takeCliLoginOrganization("unknown")).toBeNull();
  });
});
