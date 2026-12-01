/**
 * Tests for the Paid Request daily cap (lib/payments/x402/daily-cap.ts)
 * against the shared counter helper (lib/db/daily-spend-counter.ts).
 *
 * Strategy, following tests/unit/agentic-wallet-rate-limit.test.ts:
 * mock `@/lib/db` with an in-memory store that emulates the counter
 * table's UPSERT and UPDATE semantics. Statements are recovered with
 * PgDialect.sqlToQuery, which yields the SQL text and the bound params
 * in order, so the fake branches on INSERT vs UPDATE and reads the key,
 * amount and day params positionally. The fake owns the clock the SQL
 * would read server-side (`(now() AT TIME ZONE 'UTC')::date`): tests set
 * `clock.today` to decide which bucket an INSERT lands in, which is
 * what makes the UTC day boundary testable.
 */
import { PgDialect } from "drizzle-orm/pg-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { store, clock } = vi.hoisted(() => ({
  store: new Map<string, bigint>(),
  clock: { today: "2026-12-01" },
}));

const dialect = new PgDialect();

vi.mock("@/lib/db", () => ({
  db: {
    execute: vi.fn((sqlValue: unknown) => {
      const { sql: text, params } = dialect.sqlToQuery(
        sqlValue as Parameters<PgDialect["sqlToQuery"]>[0]
      );
      if (text.includes("INSERT INTO")) {
        // Params in order: key, amount, amount (the DO UPDATE repeats it).
        const key = String(params[0]);
        const amount = BigInt(String(params[1]));
        const bucket = `${key}|${clock.today}`;
        const total = (store.get(bucket) ?? BigInt(0)) + amount;
        store.set(bucket, total);
        return Promise.resolve([
          { total_spent: total.toString(), spend_day: clock.today },
        ]);
      }
      if (text.includes("UPDATE")) {
        // Params in order: amount, key, day. Subtract with the same
        // GREATEST(0, ...) floor the real statement applies.
        const amount = BigInt(String(params[0]));
        const key = String(params[1]);
        const day = String(params[2]);
        const bucket = `${key}|${day}`;
        const current = store.get(bucket) ?? BigInt(0);
        store.set(bucket, current > amount ? current - amount : BigInt(0));
        return Promise.resolve([]);
      }
      throw new Error(`Unexpected statement in daily-cap test: ${text}`);
    }),
  },
}));

import {
  getPaidRequestDailyCapRaw,
  releasePaidRequestSpend,
  reservePaidRequestSpend,
} from "@/lib/payments/x402/daily-cap";

const ORG = "org-1";
const USDC = BigInt(1_000_000);

function bucketOf(org: string, day: string): bigint {
  return store.get(`${org}|${day}`) ?? BigInt(0);
}

describe("paid request daily cap", () => {
  let originalCapEnv: string | undefined;

  beforeEach(() => {
    store.clear();
    clock.today = "2026-12-01";
    originalCapEnv = process.env.PAID_REQUEST_DAILY_CAP_RAW;
    delete process.env.PAID_REQUEST_DAILY_CAP_RAW;
  });

  afterEach(() => {
    if (originalCapEnv === undefined) {
      delete process.env.PAID_REQUEST_DAILY_CAP_RAW;
    } else {
      process.env.PAID_REQUEST_DAILY_CAP_RAW = originalCapEnv;
    }
  });

  it("defaults to a 100 USDC cap", () => {
    expect(getPaidRequestDailyCapRaw()).toBe(BigInt(100) * USDC);
  });

  it("reserves against the day and accumulates", async () => {
    const first = await reservePaidRequestSpend(ORG, BigInt(40) * USDC);
    expect(first).toEqual({
      ok: true,
      totalAfterRaw: BigInt(40) * USDC,
      dayUtc: "2026-12-01",
    });
    const second = await reservePaidRequestSpend(ORG, BigInt(25) * USDC);
    expect(second).toEqual({
      ok: true,
      totalAfterRaw: BigInt(65) * USDC,
      dayUtc: "2026-12-01",
    });
    expect(bucketOf(ORG, "2026-12-01")).toBe(BigInt(65) * USDC);
  });

  it("refuses past the cap and rolls the increment back", async () => {
    await reservePaidRequestSpend(ORG, BigInt(99_995_000));
    const refused = await reservePaidRequestSpend(ORG, BigInt(10_000));
    expect(refused).toEqual({
      ok: false,
      totalBeforeRaw: BigInt(99_995_000),
      dayUtc: "2026-12-01",
    });
    // The refused increment did not stand: the bucket is exactly where
    // it was, and a smaller reservation that fits still succeeds.
    expect(bucketOf(ORG, "2026-12-01")).toBe(BigInt(99_995_000));
    const fits = await reservePaidRequestSpend(ORG, BigInt(5000));
    expect(fits.ok).toBe(true);
    expect(bucketOf(ORG, "2026-12-01")).toBe(BigInt(100_000_000));
  });

  it("releases a reservation back to zero", async () => {
    const reservation = await reservePaidRequestSpend(ORG, BigInt(10) * USDC);
    expect(reservation.ok).toBe(true);
    if (!reservation.ok) {
      return;
    }
    await releasePaidRequestSpend(ORG, BigInt(10) * USDC, reservation.dayUtc);
    expect(bucketOf(ORG, "2026-12-01")).toBe(BigInt(0));
    // The whole cap is available again.
    const full = await reservePaidRequestSpend(ORG, BigInt(100) * USDC);
    expect(full.ok).toBe(true);
  });

  it("releases against the reserved day across the UTC boundary", async () => {
    const reservation = await reservePaidRequestSpend(ORG, BigInt(60) * USDC);
    expect(reservation.ok).toBe(true);
    if (!reservation.ok) {
      return;
    }
    expect(reservation.dayUtc).toBe("2026-12-01");

    // The run fails to sign just after midnight: the release names the
    // reserved day, so it must free day 1's bucket, not day 2's.
    clock.today = "2026-12-02";
    await releasePaidRequestSpend(ORG, BigInt(60) * USDC, reservation.dayUtc);
    expect(bucketOf(ORG, "2026-12-01")).toBe(BigInt(0));
    expect(bucketOf(ORG, "2026-12-02")).toBe(BigInt(0));

    // Day 2 starts with its full cap, and day 1's bucket really is empty
    // (a fresh 100 USDC reservation fits there too).
    const dayTwo = await reservePaidRequestSpend(ORG, BigInt(100) * USDC);
    expect(dayTwo).toEqual({
      ok: true,
      totalAfterRaw: BigInt(100) * USDC,
      dayUtc: "2026-12-02",
    });
    clock.today = "2026-12-01";
    const dayOne = await reservePaidRequestSpend(ORG, BigInt(100) * USDC);
    expect(dayOne.ok).toBe(true);
  });

  it("reads the cap from the env override without a deploy", async () => {
    process.env.PAID_REQUEST_DAILY_CAP_RAW = "50000000";
    expect(getPaidRequestDailyCapRaw()).toBe(BigInt(50) * USDC);
    const refused = await reservePaidRequestSpend(ORG, BigInt(60) * USDC);
    expect(refused.ok).toBe(false);
  });
});
