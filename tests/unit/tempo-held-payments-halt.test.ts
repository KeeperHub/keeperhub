import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { statements } = vi.hoisted(() => ({ statements: [] as string[] }));
// A real drizzle client over a fake wire, so the statements are the real ones.
vi.mock("@/lib/db", async () => {
  const { drizzle } = await import("drizzle-orm/pg-proxy");
  return {
    db: drizzle((sql) => {
      statements.push(sql);
      return Promise.resolve({ rows: [] });
    }),
  };
});

import {
  claimHeldPayment,
  selectDueHeldPayments,
} from "@/lib/tempo/held-payments";

const NOT_HALTED =
  /not exists \(select "id" from "organization" where \("organization"\."id" = "tempo_held_payments"\."organization_id" and "organization"\."halted_at" is not null\)\)/;

describe("held payments of a halted organization", () => {
  beforeEach(() => {
    statements.length = 0;
  });

  it("are not claimed: the claim itself reads the halt", async () => {
    await claimHeldPayment("payment-1");
    expect(statements).toHaveLength(1);
    expect(statements[0]).toMatch(/^update "tempo_held_payments"/);
    expect(statements[0]).toMatch(NOT_HALTED);
  });

  it("are left out of the due list, before its limit", async () => {
    await selectDueHeldPayments(10);
    expect(statements).toHaveLength(1);
    expect(statements[0]).toMatch(NOT_HALTED);
  });
});
