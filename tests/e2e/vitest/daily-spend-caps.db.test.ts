/**
 * The two daily spend caps against a real Postgres: the Paid Request cap
 * (lib/payments/x402/daily-cap.ts, table paid_request_daily_spend) and
 * the agentic-wallet /sign cap (lib/agentic-wallet/daily-spend.ts, table
 * agentic_wallet_daily_spend), both over the shared counter in
 * lib/db/daily-spend-counter.ts.
 *
 * This suite replaces the old unit test for the Paid Request cap, whose
 * in-memory fake reimplemented the counter's UPSERT, its GREATEST(0, ...)
 * floor and its day bucket: a mistake in the real SQL could not fail it.
 * Here every assertion runs the production statements against the
 * production schema, so the SQL itself is what is under test.
 *
 * Covered for both tables: reserve and accumulate, refusal past the cap
 * (with the refused increment rolled back), release back to zero, and a
 * release that names an earlier day freeing that day's bucket rather
 * than today's (the cross-midnight case). The Paid Request side also
 * covers the env override, which the deleted unit test carried.
 */
import "dotenv/config";
import { eq } from "drizzle-orm";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// vitest runs in Node, not an SSR context.
vi.mock("server-only", () => ({}));

// tests/setup.ts stubs @/lib/db; this suite must read and write Postgres.
vi.unmock("@/lib/db");

const SKIP =
  !process.env.DATABASE_URL || process.env.SKIP_INFRA_TESTS === "true";
const DATABASE_URL = process.env.DATABASE_URL ?? "";

const PREFIX = "test_daily_spend_";
const RUN = Date.now().toString(36);
const ORG = `${PREFIX}org_${RUN}`;
const ORG_ENV = `${PREFIX}org_env_${RUN}`;
const SUB = `${PREFIX}sub_${RUN}`;

const USDC = BigInt(1_000_000);

type Db = typeof import("@/lib/db")["db"];
type Schema = typeof import("@/lib/db/schema");
type PaidCap = typeof import("@/lib/payments/x402/daily-cap");
type WalletCap = typeof import("@/lib/agentic-wallet/daily-spend");

let db: Db;
let schema: Schema;
let paidCap: PaidCap;
let walletCap: WalletCap;

const todayUtc = (): string => new Date().toISOString().slice(0, 10);
const dayUtcDaysAgo = (days: number): string =>
  new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

async function cleanup(): Promise<void> {
  const client = postgres(DATABASE_URL, { max: 1 });
  try {
    await client`DELETE FROM paid_request_daily_spend WHERE organization_id IN (${ORG}, ${ORG_ENV})`;
    await client`DELETE FROM agentic_wallet_daily_spend WHERE sub_org_id = ${SUB}`;
    await client`DELETE FROM agentic_wallets WHERE sub_org_id = ${SUB}`;
    await client`DELETE FROM organization WHERE id IN (${ORG}, ${ORG_ENV})`;
  } finally {
    await client.end();
  }
}

async function paidRow(
  orgId: string,
  dayUtc: string
): Promise<bigint | undefined> {
  const rows = await db
    .select()
    .from(schema.paidRequestDailySpend)
    .where(eq(schema.paidRequestDailySpend.organizationId, orgId));
  const match = rows.find((r) => String(r.dayUtc).slice(0, 10) === dayUtc);
  return match ? BigInt(String(match.spentRaw)) : undefined;
}

async function walletRow(
  subOrgId: string,
  dayUtc: string
): Promise<bigint | undefined> {
  const rows = await db
    .select()
    .from(schema.agenticWalletDailySpend)
    .where(eq(schema.agenticWalletDailySpend.subOrgId, subOrgId));
  const match = rows.find((r) => String(r.dayUtc).slice(0, 10) === dayUtc);
  return match ? BigInt(String(match.spentMicros)) : undefined;
}

/** Move a counter row to an earlier day, as if it had been reserved then. */
async function moveRowToDay(
  table: "paid" | "wallet",
  key: string,
  fromDay: string,
  toDay: string
): Promise<void> {
  const client = postgres(DATABASE_URL, { max: 1 });
  try {
    if (table === "paid") {
      await client`UPDATE paid_request_daily_spend SET day_utc = ${toDay} WHERE organization_id = ${key} AND day_utc = ${fromDay}`;
    } else {
      await client`UPDATE agentic_wallet_daily_spend SET day_utc = ${toDay} WHERE sub_org_id = ${key} AND day_utc = ${fromDay}`;
    }
  } finally {
    await client.end();
  }
}

describe.skipIf(SKIP)("daily spend caps (real Postgres)", () => {
  let savedCapEnv: string | undefined;

  beforeAll(async () => {
    savedCapEnv = process.env.PAID_REQUEST_DAILY_CAP_RAW;
    delete process.env.PAID_REQUEST_DAILY_CAP_RAW;
    await cleanup();
    // The cap modules read the env at call time, but @/lib/db binds
    // DATABASE_URL at load, so the app modules load after the env is set.
    vi.resetModules();
    ({ db } = await import("@/lib/db"));
    schema = await import("@/lib/db/schema");
    paidCap = await import("@/lib/payments/x402/daily-cap");
    walletCap = await import("@/lib/agentic-wallet/daily-spend");

    await db.insert(schema.organization).values([
      {
        id: ORG,
        name: `Daily spend ${RUN}`,
        slug: ORG.replaceAll("_", "-"),
        createdAt: new Date(),
      },
      {
        id: ORG_ENV,
        name: `Daily spend env ${RUN}`,
        slug: ORG_ENV.replaceAll("_", "-"),
        createdAt: new Date(),
      },
    ]);
    await db.insert(schema.agenticWallets).values({
      subOrgId: SUB,
      walletAddressBase: "0x0000000000000000000000000000000000000001",
      walletAddressTempo: "0x0000000000000000000000000000000000000002",
    });
  }, 60_000);

  afterAll(async () => {
    await cleanup();
    if (savedCapEnv === undefined) {
      delete process.env.PAID_REQUEST_DAILY_CAP_RAW;
    } else {
      process.env.PAID_REQUEST_DAILY_CAP_RAW = savedCapEnv;
    }
  }, 60_000);

  describe("Paid Request cap", () => {
    it("defaults to a 100 USDC cap", () => {
      expect(paidCap.getPaidRequestDailyCapRaw()).toBe(BigInt(100) * USDC);
    });

    it("reserves against the day and accumulates in the table", async () => {
      const first = await paidCap.reservePaidRequestSpend(
        ORG,
        BigInt(40) * USDC
      );
      expect(first).toEqual({
        ok: true,
        totalAfterRaw: BigInt(40) * USDC,
        dayUtc: todayUtc(),
      });
      const second = await paidCap.reservePaidRequestSpend(
        ORG,
        BigInt(25) * USDC
      );
      expect(second).toEqual({
        ok: true,
        totalAfterRaw: BigInt(65) * USDC,
        dayUtc: todayUtc(),
      });
      expect(await paidRow(ORG, todayUtc())).toBe(BigInt(65) * USDC);
    });

    it("refuses past the cap and rolls the increment back", async () => {
      const refused = await paidCap.reservePaidRequestSpend(
        ORG,
        BigInt(40) * USDC
      );
      expect(refused).toEqual({
        ok: false,
        totalBeforeRaw: BigInt(65) * USDC,
        dayUtc: todayUtc(),
      });
      // The refused increment did not stand in the table.
      expect(await paidRow(ORG, todayUtc())).toBe(BigInt(65) * USDC);
      const fits = await paidCap.reservePaidRequestSpend(
        ORG,
        BigInt(35) * USDC
      );
      expect(fits.ok).toBe(true);
      expect(await paidRow(ORG, todayUtc())).toBe(BigInt(100) * USDC);
    });

    it("releases a reservation back to zero", async () => {
      await paidCap.releasePaidRequestSpend(
        ORG,
        BigInt(100) * USDC,
        todayUtc()
      );
      expect(await paidRow(ORG, todayUtc())).toBe(BigInt(0));
      // The whole cap is available again.
      const full = await paidCap.reservePaidRequestSpend(
        ORG,
        BigInt(100) * USDC
      );
      expect(full.ok).toBe(true);
    });

    it("releases against the reserved day, not the current day", async () => {
      const yesterday = dayUtcDaysAgo(1);
      // A reservation made yesterday, released after midnight: the row
      // is moved to yesterday to stand for it, and a fresh reservation
      // opens today's bucket alongside it.
      await moveRowToDay("paid", ORG, todayUtc(), yesterday);
      const fresh = await paidCap.reservePaidRequestSpend(
        ORG,
        BigInt(5) * USDC
      );
      expect(fresh).toEqual({
        ok: true,
        totalAfterRaw: BigInt(5) * USDC,
        dayUtc: todayUtc(),
      });

      await paidCap.releasePaidRequestSpend(ORG, BigInt(100) * USDC, yesterday);
      expect(await paidRow(ORG, yesterday)).toBe(BigInt(0));
      expect(await paidRow(ORG, todayUtc())).toBe(BigInt(5) * USDC);
    });

    it("reads the cap from the env override", async () => {
      process.env.PAID_REQUEST_DAILY_CAP_RAW = "50000000";
      try {
        expect(paidCap.getPaidRequestDailyCapRaw()).toBe(BigInt(50) * USDC);
        const refused = await paidCap.reservePaidRequestSpend(
          ORG_ENV,
          BigInt(60) * USDC
        );
        expect(refused.ok).toBe(false);
        const fits = await paidCap.reservePaidRequestSpend(
          ORG_ENV,
          BigInt(50) * USDC
        );
        expect(fits.ok).toBe(true);
      } finally {
        delete process.env.PAID_REQUEST_DAILY_CAP_RAW;
      }
    });
  });

  describe("agentic wallet cap", () => {
    it("defaults to a 200 USDC cap", () => {
      expect(walletCap.getDailyCapMicros()).toBe(BigInt(200) * USDC);
    });

    it("reserves against the day and accumulates in the table", async () => {
      const first = await walletCap.reserveSpend(SUB, BigInt(80) * USDC);
      expect(first).toEqual({
        ok: true,
        totalAfterMicros: BigInt(80) * USDC,
        capMicros: BigInt(200) * USDC,
        dayUtc: todayUtc(),
      });
      const second = await walletCap.reserveSpend(SUB, BigInt(20) * USDC);
      expect(second.ok).toBe(true);
      expect(await walletRow(SUB, todayUtc())).toBe(BigInt(100) * USDC);
    });

    it("refuses past the cap and rolls the increment back", async () => {
      const refused = await walletCap.reserveSpend(SUB, BigInt(150) * USDC);
      expect(refused.ok).toBe(false);
      if (!refused.ok) {
        expect(refused.totalBeforeMicros).toBe(BigInt(100) * USDC);
        expect(refused.capMicros).toBe(BigInt(200) * USDC);
      }
      expect(await walletRow(SUB, todayUtc())).toBe(BigInt(100) * USDC);
    });

    it("rolls a reservation back to zero against its day", async () => {
      const reservation = await walletCap.reserveSpend(SUB, BigInt(10) * USDC);
      expect(reservation.ok).toBe(true);
      if (!reservation.ok) {
        return;
      }
      await walletCap.rollbackSpend(SUB, BigInt(10) * USDC, reservation.dayUtc);
      expect(await walletRow(SUB, todayUtc())).toBe(BigInt(100) * USDC);
    });

    it("rolls back against the reserved day, not the current day", async () => {
      const yesterday = dayUtcDaysAgo(1);
      await walletCap.rollbackSpend(SUB, BigInt(100) * USDC, todayUtc());
      expect(await walletRow(SUB, todayUtc())).toBe(BigInt(0));

      const reservation = await walletCap.reserveSpend(SUB, BigInt(60) * USDC);
      expect(reservation.ok).toBe(true);
      await moveRowToDay("wallet", SUB, todayUtc(), yesterday);
      const fresh = await walletCap.reserveSpend(SUB, BigInt(7) * USDC);
      expect(fresh.ok).toBe(true);

      await walletCap.rollbackSpend(SUB, BigInt(60) * USDC, yesterday);
      expect(await walletRow(SUB, yesterday)).toBe(BigInt(0));
      expect(await walletRow(SUB, todayUtc())).toBe(BigInt(7) * USDC);
    });
  });
});
