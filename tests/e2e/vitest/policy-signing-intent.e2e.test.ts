import crypto from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { ethers } from "ethers";
import postgres from "postgres";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

vi.mock("server-only", () => ({}));

// The real engine against the real database. Only the connection is redirected.
vi.mock("@/lib/db", async () => {
  const { drizzle: realDrizzle } = await import("drizzle-orm/postgres-js");
  const pg = (await import("postgres")).default;
  const connection =
    process.env.DATABASE_URL ??
    "postgresql://postgres:postgres@localhost:5433/keeperhub_test";
  return { db: realDrizzle(pg(connection, { max: 2, idle_timeout: 1 })) };
});

// The only stub in this file. A price feed is an external dependency, not part
// of the logic under test, and without a deterministic price a dollar ceiling
// can never be measured, so every case would read as a refusal and the suite
// could not tell a working ceiling from a blanket one. $2,000 an ether.
vi.mock("@/lib/safe/price-oracle", () => ({
  weiToUsd: ({ amountWei }: { amountWei: bigint }) =>
    Promise.resolve((Number(amountWei) / 1e18) * 2000),
}));

import {
  organization,
  organizationPolicies,
  organizationWallets,
  policyDecisions,
  users,
} from "@/lib/db/schema";
import { POLICY_SCHEMA_VERSION } from "@/lib/policy";
import {
  assertSigningAllowed,
  assertSigningAllowedForPayload,
} from "@/lib/policy/signing-guard";
import { invalidateAllPolicies } from "@/lib/policy/store";

/**
 * What a signature actually asks for, judged by the real engine.
 *
 * The unit suites each mock one side of this: the engine, or the store, or the
 * decoder. None of them answers the question that matters before release, which
 * is whether a policy an organization actually wrote, stored as a real row,
 * stops a real transaction. These do, across the four things a rule is written
 * about: who is acting, what the call does, why the verdict came out that way,
 * and how much it moves.
 */

const shouldSkip = process.env.SKIP_INFRA_TESTS === "true";
const id = () => crypto.randomBytes(11).toString("base64url");

const CHAIN = 8453;
const REFUSED_CONTRACT = "0x1111111111111111111111111111111111111111";
const OPEN_CONTRACT = "0x2222222222222222222222222222222222222222";
const CAPPED_CONTRACT = "0x4444444444444444444444444444444444444444";

// transfer(address,uint256)
const TRANSFER_SELECTOR = "0xa9059cbb";
const TRANSFER_CALLDATA = `${TRANSFER_SELECTOR}${"0".repeat(128)}`;

/** A real signed transaction, so the sender is recovered and not asserted. */
const SENDER_KEY =
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";

async function signedTransaction(to: string, data: string): Promise<string> {
  return await new ethers.Wallet(SENDER_KEY).signTransaction({
    to,
    data,
    chainId: CHAIN,
    nonce: 0,
    gasLimit: BigInt(120_000),
    maxFeePerGas: BigInt(1_000_000_000),
    maxPriorityFeePerGas: BigInt(1_000_000_000),
  });
}

describe.skipIf(shouldSkip)("a signing intent, end to end", () => {
  let client: ReturnType<typeof postgres>;
  let testDb: ReturnType<typeof drizzle>;
  let orgId: string;
  let otherOrgId: string;
  let userId: string;
  let ourWallet: string;
  let theirWallet: string;

  beforeAll(async () => {
    client = postgres(
      process.env.DATABASE_URL ??
        "postgresql://postgres:postgres@localhost:5433/keeperhub_test",
      { max: 5 }
    );
    testDb = drizzle(client);

    userId = id();
    orgId = id();
    otherOrgId = id();
    ourWallet = new ethers.Wallet(SENDER_KEY).address;
    theirWallet = "0x3333333333333333333333333333333333333333";
    const now = new Date();

    await testDb.insert(users).values({
      id: userId,
      name: "Signing intent",
      email: `${userId}@example.test`,
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    });
    for (const [oid, slug] of [
      [orgId, `intent-${userId.toLowerCase()}`],
      [otherOrgId, `intent-other-${userId.toLowerCase()}`],
    ]) {
      await testDb.insert(organization).values({
        id: oid,
        name: `Signing intent ${slug}`,
        slug,
        createdAt: now,
      });
    }

    // Two real wallet rows: one ours, one another organization's. The sender
    // check reads these, so the cross-organization case is a real lookup.
    await testDb.insert(organizationWallets).values([
      {
        id: id(),
        userId,
        organizationId: orgId,
        email: `${userId}@example.test`,
        walletAddress: ourWallet.toLowerCase(),
        isActive: true,
      },
      {
        id: id(),
        userId,
        organizationId: otherOrgId,
        email: `${userId}-other@example.test`,
        walletAddress: theirWallet.toLowerCase(),
        isActive: true,
      },
    ]);

    await testDb.insert(organizationPolicies).values([
      {
        id: id(),
        organizationId: orgId,
        name: "This contract is refused",
        enabled: true,
        enforcement: "enforce",
        createdBy: userId,
        document: {
          schemaVersion: POLICY_SCHEMA_VERSION,
          name: "This contract is refused",
          enforcement: "enforce",
          manages: [`kh:chain/*/contract/${REFUSED_CONTRACT}/**`],
          statements: [
            {
              sid: "no-writes-here",
              effect: "deny",
              capability: ["contract.write"],
            },
          ],
        },
      },
      {
        id: id(),
        organizationId: orgId,
        name: "A ceiling on what this contract may move",
        enabled: true,
        enforcement: "enforce",
        createdBy: userId,
        document: {
          schemaVersion: POLICY_SCHEMA_VERSION,
          name: "A ceiling on what this contract may move",
          enforcement: "enforce",
          manages: [`kh:chain/*/contract/${CAPPED_CONTRACT}/**`],
          statements: [
            {
              sid: "small-writes-only",
              effect: "allow",
              capability: ["contract.write", "asset.transfer.native"],
              limit: [
                {
                  metric: "usd",
                  window: "1d",
                  max: "100",
                  scope: "organization",
                },
              ],
            },
          ],
        },
      },
    ]);

    invalidateAllPolicies();
  });

  afterAll(async () => {
    await testDb
      .delete(policyDecisions)
      .where(eq(policyDecisions.organizationId, orgId));
    await testDb
      .delete(organizationPolicies)
      .where(eq(organizationPolicies.organizationId, orgId));
    await testDb
      .delete(organizationWallets)
      .where(eq(organizationWallets.userId, userId));
    await testDb.delete(organization).where(eq(organization.id, orgId));
    await testDb.delete(organization).where(eq(organization.id, otherOrgId));
    await testDb.delete(users).where(eq(users.id, userId));
    await client.end();
  });

  beforeEach(() => {
    invalidateAllPolicies();
  });

  // WHAT THE CALL DOES ------------------------------------------------------

  describe("what the call does, however it arrives", () => {
    it("refuses a contract write the organization denied", async () => {
      await expect(
        assertSigningAllowed(
          { organizationId: orgId, chainId: CHAIN },
          { to: REFUSED_CONTRACT, data: TRANSFER_CALLDATA, value: BigInt(0) }
        )
      ).rejects.toThrow();
    });

    it("refuses the identical write when it arrives already signed", async () => {
      const raw = await signedTransaction(REFUSED_CONTRACT, TRANSFER_CALLDATA);

      // The same transaction, handed over as wire bytes rather than as fields.
      // A rule that binds on one and not the other is not a rule.
      await expect(
        assertSigningAllowedForPayload(
          { organizationId: orgId, chainId: CHAIN },
          raw
        )
      ).rejects.toThrow();
    });

    it("refuses the identical write when it arrives as base64", async () => {
      const raw = await signedTransaction(REFUSED_CONTRACT, TRANSFER_CALLDATA);
      const base64 = Buffer.from(raw.slice(2), "hex").toString("base64");

      await expect(
        assertSigningAllowedForPayload(
          { organizationId: orgId, chainId: CHAIN },
          base64
        )
      ).rejects.toThrow();
    });

    it("refuses a payload nothing can read rather than trusting it", async () => {
      await expect(
        assertSigningAllowedForPayload(
          { organizationId: orgId, chainId: CHAIN },
          "sign this please"
        )
      ).rejects.toThrow();
    });

    it("lets a write through on a contract no policy claims", async () => {
      await assertSigningAllowedForPayload(
        { organizationId: orgId, chainId: CHAIN },
        await signedTransaction(OPEN_CONTRACT, TRANSFER_CALLDATA)
      );
    });
  });

  // WHOSE MONEY --------------------------------------------------------------

  describe("whose wallet it spends from", () => {
    it("refuses a signature that would spend another organization's wallet", async () => {
      await expect(
        assertSigningAllowed(
          { organizationId: orgId, chainId: CHAIN },
          {
            from: theirWallet,
            to: OPEN_CONTRACT,
            data: TRANSFER_CALLDATA,
            value: BigInt(0),
          }
        )
      ).rejects.toThrow();
    });

    it("allows the same call from this organization's own wallet", async () => {
      await assertSigningAllowed(
        { organizationId: orgId, chainId: CHAIN },
        {
          from: ourWallet,
          to: OPEN_CONTRACT,
          data: TRANSFER_CALLDATA,
          value: BigInt(0),
        }
      );
    });

    it("recovers the sender from a signed blob and judges it", async () => {
      // Nobody told the check who the sender is; it came out of the signature.
      const raw = await signedTransaction(OPEN_CONTRACT, TRANSFER_CALLDATA);

      // Signed by our wallet's key, so this is our organization's own spend.
      await assertSigningAllowedForPayload(
        { organizationId: orgId, chainId: CHAIN },
        raw
      );

      // The same bytes judged as the other organization: the sender now belongs
      // to somebody else, and the rules consulted would be the wrong ones.
      await expect(
        assertSigningAllowedForPayload(
          { organizationId: otherOrgId, chainId: CHAIN },
          raw
        )
      ).rejects.toThrow();
    });
  });

  // HOW MUCH -----------------------------------------------------------------

  describe("how much it moves", () => {
    it("refuses a native transfer the ceiling cannot accommodate", async () => {
      // A thousand ether against a hundred dollar daily ceiling. A plain value
      // transfer is priced at the signer, so the ceiling is measured and bites.
      await expect(
        assertSigningAllowed(
          { organizationId: orgId, chainId: CHAIN },
          {
            to: CAPPED_CONTRACT,
            data: null,
            value: ethers.parseEther("1000"),
          }
        )
      ).rejects.toMatchObject({ reason: "limit_exceeded" });
    });

    it("allows a native transfer the ceiling leaves room for", async () => {
      // The case that tells a working ceiling from a blanket refusal: if this
      // were denied too, "at most $100 a day" would just mean "never".
      await assertSigningAllowed(
        { organizationId: orgId, chainId: CHAIN },
        {
          to: CAPPED_CONTRACT,
          data: null,
          value: ethers.parseEther("0.000001"),
        }
      );
    });

    it("refuses a call it cannot price rather than counting it as nothing", async () => {
      // With calldata and no ABI there is no telling what tokens move, so the
      // dollar value stays absent. A ceiling that cannot be measured refuses:
      // pricing only the native value would put a token transfer under it at
      // zero, which is the cap failing open on the case it understands least.
      await expect(
        assertSigningAllowed(
          { organizationId: orgId, chainId: CHAIN },
          { to: CAPPED_CONTRACT, data: TRANSFER_CALLDATA, value: BigInt(0) }
        )
      ).rejects.toMatchObject({ reason: "limit_exceeded" });
    });
  });

  // WHY ----------------------------------------------------------------------

  describe("why the verdict came out that way", () => {
    it("records the refusal, its reason and the statement that matched", async () => {
      await expect(
        assertSigningAllowed(
          { organizationId: orgId, chainId: CHAIN },
          { to: REFUSED_CONTRACT, data: TRANSFER_CALLDATA, value: BigInt(0) }
        )
      ).rejects.toThrow();

      const [row] = await testDb
        .select({
          outcome: policyDecisions.outcome,
          reason: policyDecisions.reason,
          capability: policyDecisions.capability,
          checkpoint: policyDecisions.checkpoint,
          matched: policyDecisions.matchedSids,
          principalKind: policyDecisions.principalKind,
        })
        .from(policyDecisions)
        .where(
          and(
            eq(policyDecisions.organizationId, orgId),
            eq(policyDecisions.capability, "contract.write")
          )
        )
        .orderBy(desc(policyDecisions.createdAt))
        .limit(1);

      // A refusal nobody can explain afterwards is not an answer. The row names
      // the rule, so an owner can see which one it was.
      expect(row).toBeDefined();
      expect(row?.outcome).toBe("deny");
      expect(row?.reason).toBe("explicit_deny");
      expect(row?.checkpoint).toBe("signing");
      expect(row?.matched).toContain("no-writes-here");
      expect(row?.principalKind).toBe("service");
    });

    it("records a cross-organization sender under its own reason", async () => {
      await expect(
        assertSigningAllowed(
          { organizationId: orgId, chainId: CHAIN },
          {
            from: theirWallet,
            to: OPEN_CONTRACT,
            data: TRANSFER_CALLDATA,
            value: BigInt(0),
          }
        )
      ).rejects.toMatchObject({ reason: "cross_organization_sender" });
    });
  });
});
