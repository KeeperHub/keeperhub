import "dotenv/config";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
// tests/setup.ts stubs @/lib/db; these tests must read Postgres.
vi.unmock("@/lib/db");

const SKIP =
  !process.env.DATABASE_URL || process.env.SKIP_INFRA_TESTS === "true";
const DATABASE_URL = process.env.DATABASE_URL ?? "";
const PREFIX = `boq_${Date.now().toString(36)}_`;
const USER_ID = `${PREFIX}user`;
const ORG_ID = `${PREFIX}org`;
const OTHER_ORG = `${PREFIX}other`;
// Checksummed in organization_wallets, lowercase in pending_transactions.
const WALLET = `0x${"Ab".repeat(20)}`;
const OTHER_WALLET = `0x${"cd".repeat(20)}`;
const HOUR = 3_600_000;

type Quota = typeof import("@/lib/web3/bundles/org-quota");
let quota: Quota;

async function sql<T>(run: (client: postgres.Sql) => Promise<T>): Promise<T> {
  const client = postgres(DATABASE_URL, { max: 1 });
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}

async function cleanup(): Promise<void> {
  await sql(async (c) => {
    await c`DELETE FROM pending_transactions WHERE execution_id LIKE ${`${PREFIX}%`}`;
    await c`DELETE FROM organization_wallets WHERE user_id = ${USER_ID}`;
    await c`DELETE FROM organization WHERE id LIKE ${`${PREFIX}%`}`;
    await c`DELETE FROM users WHERE id = ${USER_ID}`;
  });
}

/** A nonce row whose bundle entries were signed at these times. */
async function row(
  wallet: string,
  nonce: number,
  signedAt: number[],
  submittedAt: Date
): Promise<void> {
  const runs = signedAt.map((t, i) => ({
    executionId: `${PREFIX}e${nonce}_${i}`,
    hashes: [`0x${"11".repeat(32)}`],
    signedAt: t,
  }));
  await sql(
    (c) =>
      c`INSERT INTO pending_transactions (wallet_address, chain_id, nonce, tx_hash, execution_id, status, submitted_at, bundle_runs)
        VALUES (${wallet.toLowerCase()}, 1, ${nonce}, ${`0x${"22".repeat(32)}`}, ${`${PREFIX}e${nonce}`}, 'dropped', ${submittedAt}, ${c.json(runs)})`
  );
}

describe.skipIf(SKIP)(
  "organization bundle sends in the hour (real Postgres)",
  () => {
    beforeAll(async () => {
      await cleanup();
      vi.resetModules();
      quota = await import("@/lib/web3/bundles/org-quota");
      await sql(async (c) => {
        await c`INSERT INTO users (id, name, email, email_verified, created_at, updated_at) VALUES (${USER_ID}, 'q', ${`${PREFIX}@q.test`}, true, now(), now())`;
        for (const org of [ORG_ID, OTHER_ORG]) {
          await c`INSERT INTO organization (id, name, slug, created_at) VALUES (${org}, ${org}, ${org.replaceAll("_", "-")}, now())`;
        }
        await c`INSERT INTO organization_wallets (id, user_id, organization_id, email, wallet_address, is_active) VALUES (${`${PREFIX}w1`}, ${USER_ID}, ${ORG_ID}, 'q@q.test', ${WALLET}, true)`;
        await c`INSERT INTO organization_wallets (id, user_id, organization_id, email, wallet_address, is_active) VALUES (${`${PREFIX}w2`}, ${USER_ID}, ${OTHER_ORG}, 'q@q.test', ${OTHER_WALLET}, true)`;
      });
    }, 60_000);

    afterAll(async () => {
      await cleanup();
    });

    it("counts the organization's own bundle sends in the last hour, from every nonce row", async () => {
      const now = Date.now();
      await row(
        WALLET,
        1,
        [now - 2 * HOUR, now - 30 * 60_000],
        new Date(now - 60_000)
      );
      await row(WALLET, 2, [now - 10_000, now - 5000], new Date(now - 5000));
      // A row last re-signed over an hour ago holds no send in the hour.
      await row(WALLET, 3, [now - 3 * HOUR], new Date(now - 3 * HOUR));
      // Another organization's sends never count.
      await row(OTHER_WALLET, 1, [now - 1000], new Date(now - 1000));
      expect(await quota.orgBundleSendsInHour(ORG_ID, now)).toEqual({
        sends: 3,
        estimated: false,
      });
      expect(await quota.orgBundleSendsInHour(OTHER_ORG, now)).toEqual({
        sends: 1,
        estimated: false,
      });
      expect(await quota.orgBundleSendsInHour(`${PREFIX}none`, now)).toEqual({
        sends: 0,
        estimated: false,
      });
    });
  }
);
