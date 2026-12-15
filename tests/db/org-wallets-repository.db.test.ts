import "dotenv/config";
import { inArray } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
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

// tests/setup.ts mocks @/lib/db; this suite needs the real database and its
// partial unique indexes.
vi.unmock("@/lib/db");

import { db } from "@/lib/db";
import { isConstraintViolationOn, isUniqueViolationOn } from "@/lib/db/errors";
import {
  getIntegration,
  getIntegrationById,
  getIntegrations,
} from "@/lib/db/integrations";
import {
  integrations,
  organization,
  organizationWallets,
  users,
} from "@/lib/db/schema";
import {
  PRIMARY_WALLET_LABEL,
  WALLET_CHECK,
  WALLET_INDEX,
} from "@/lib/org-wallets/constants";
import {
  findPrimaryWallet,
  findPrimaryWalletAddress,
  hasPrimaryWallet,
  insertPrimaryWallet,
  listWalletAddressesEverHeld,
  primaryWalletAddressFor,
  reassignWalletKeyHolder,
} from "@/lib/org-wallets/repository";

const SKIP =
  !process.env.DATABASE_URL || process.env.SKIP_INFRA_TESTS === "true";
const DATABASE_URL = process.env.DATABASE_URL ?? "";
const PREFIX = "test_org_wallets_";
const ORG = `${PREFIX}org`;
const EMPTY_ORG = `${PREFIX}empty`;
const CREATOR = `${PREFIX}creator`;
const OTHER_USER = `${PREFIX}other`;

const address = (n: number): string => `0x${String(n).padStart(40, "0")}`;

const CHECK_VIOLATION = "23514";

describe.skipIf(SKIP)("org-wallets repository (db-backed)", () => {
  let queryClient: ReturnType<typeof postgres>;
  let seedDb: ReturnType<typeof drizzle>;

  type SeedWallet = {
    id: string;
    email: string;
    walletAddress: string;
    isPrimary?: boolean;
    isActive?: boolean;
    label?: string;
    userId?: string;
  };

  async function addWallet(wallet: SeedWallet): Promise<void> {
    await seedDb.insert(organizationWallets).values({
      userId: CREATOR,
      organizationId: ORG,
      ...wallet,
      id: `${PREFIX}${wallet.id}`,
    });
  }

  /** The error a seed insert threw, or null. */
  async function insertError(wallet: SeedWallet): Promise<unknown> {
    try {
      await addWallet(wallet);
    } catch (error) {
      return error;
    }
    return null;
  }

  /** ORG's primary is address(1), EMPTY_ORG's address(7); each has a web3 integration. */
  async function seedTwoOrgsWithIntegrations(): Promise<void> {
    await addWallet({ id: "p", email: "p@x.test", walletAddress: address(1) });
    await seedDb.insert(organizationWallets).values({
      id: `${PREFIX}empty-p`,
      userId: CREATOR,
      organizationId: EMPTY_ORG,
      email: "e@x.test",
      walletAddress: address(7),
    });
    await seedDb.insert(integrations).values(
      [ORG, EMPTY_ORG].map((organizationId) => ({
        id: `${organizationId}_web3`,
        createdBy: CREATOR,
        organizationId,
        name: "wallet",
        type: "web3" as const,
        config: {},
      }))
    );
  }

  async function primaryAddressByOrg(): Promise<Record<string, string | null>> {
    const rows = await db
      .select({
        id: organization.id,
        walletAddress: primaryWalletAddressFor(organization.id),
      })
      .from(organization)
      .where(inArray(organization.id, [ORG, EMPTY_ORG]));
    return Object.fromEntries(rows.map((row) => [row.id, row.walletAddress]));
  }

  async function cleanup(): Promise<void> {
    await queryClient`DELETE FROM integrations WHERE organization_id LIKE ${`${PREFIX}%`}`;
    await queryClient`DELETE FROM organization_wallets WHERE organization_id LIKE ${`${PREFIX}%`}`;
    await queryClient`DELETE FROM organization WHERE id LIKE ${`${PREFIX}%`}`;
    await queryClient`DELETE FROM users WHERE id LIKE ${`${PREFIX}%`}`;
  }

  async function seedUsers(): Promise<void> {
    const now = new Date();
    await seedDb
      .insert(users)
      .values(
        [CREATOR, OTHER_USER].map((id) => ({
          id,
          email: `${id}@org-wallets.test`,
          emailVerified: true,
          createdAt: now,
          updatedAt: now,
        }))
      )
      .onConflictDoNothing();
  }

  beforeAll(async () => {
    queryClient = postgres(DATABASE_URL);
    seedDb = drizzle(queryClient);
    await cleanup();
    const now = new Date();
    await seedUsers();
    await seedDb.insert(organization).values([
      { id: ORG, name: ORG, slug: ORG, createdAt: now },
      { id: EMPTY_ORG, name: EMPTY_ORG, slug: EMPTY_ORG, createdAt: now },
    ]);
  });

  beforeEach(async () => {
    await queryClient`DELETE FROM integrations WHERE organization_id LIKE ${`${PREFIX}%`}`;
    await queryClient`DELETE FROM organization_wallets WHERE organization_id LIKE ${`${PREFIX}%`}`;
    await seedUsers();
  });

  afterAll(async () => {
    await cleanup();
    await queryClient.end();
  });

  it("stores the email lower-cased with the +tag removed", async () => {
    await addWallet({
      id: "p",
      email: "Ann+Ops@Example.COM",
      walletAddress: address(1),
    });
    const wallet = await findPrimaryWallet(ORG);
    expect(wallet?.emailNormalized).toBe("ann@example.com");
    expect(wallet?.label).toBe(PRIMARY_WALLET_LABEL);
    expect(wallet?.isPrimary).toBe(true);
  });

  it("allows one active primary per org; an inactive one does not count", async () => {
    await addWallet({
      id: "old",
      email: "old@x.test",
      walletAddress: address(1),
      isActive: false,
    });
    await addWallet({ id: "p", email: "p@x.test", walletAddress: address(2) });
    expect(
      isUniqueViolationOn(
        await insertError({
          id: "p2",
          email: "p2@x.test",
          walletAddress: address(3),
          label: "Second",
        }),
        WALLET_INDEX.ORG_PRIMARY
      )
    ).toBe(true);
  });

  it("refuses a second active wallet with the same inbox or label", async () => {
    await addWallet({
      id: "p",
      email: "ops@x.test",
      walletAddress: address(1),
    });
    expect(
      isUniqueViolationOn(
        await insertError({
          id: "dup-email",
          email: "OPS+keepers@x.test",
          walletAddress: address(2),
          isPrimary: false,
          label: "Keepers",
        }),
        WALLET_INDEX.ORG_EMAIL
      )
    ).toBe(true);
    expect(
      isUniqueViolationOn(
        await insertError({
          id: "dup-label",
          email: "keepers@x.test",
          walletAddress: address(3),
          isPrimary: false,
          label: PRIMARY_WALLET_LABEL,
        }),
        WALLET_INDEX.ORG_LABEL
      )
    ).toBe(true);
    expect(
      await insertError({
        id: "ok",
        email: "keepers@x.test",
        walletAddress: address(4),
        isPrimary: false,
        label: "Keepers",
      })
    ).toBeNull();
  });

  it("lets an inactive wallet's inbox and label be used again", async () => {
    await addWallet({
      id: "old",
      email: "ops@x.test",
      walletAddress: address(1),
      isActive: false,
    });
    expect(
      await insertError({
        id: "p",
        email: "ops@x.test",
        walletAddress: address(2),
      })
    ).toBeNull();
  });

  it("refuses an empty label or one over 40 characters", async () => {
    await addWallet({ id: "p", email: "p@x.test", walletAddress: address(1) });
    for (const label of ["", "x".repeat(41)]) {
      const error = await insertError({
        id: `bad-${label.length}`,
        email: `bad${label.length}@x.test`,
        walletAddress: address(2),
        isPrimary: false,
        label,
      });
      expect(
        isConstraintViolationOn(
          error,
          CHECK_VIOLATION,
          WALLET_CHECK.LABEL_LENGTH
        )
      ).toBe(true);
    }
    expect(
      await insertError({
        id: "max",
        email: "max@x.test",
        walletAddress: address(3),
        isPrimary: false,
        label: "x".repeat(40),
      })
    ).toBeNull();
  });

  it("never reads an inactive primary, whatever the row order", async () => {
    await addWallet({
      id: "old",
      email: "old@x.test",
      walletAddress: address(8),
      isActive: false,
    });
    expect(await hasPrimaryWallet(ORG)).toBe(false);
    expect(await findPrimaryWallet(ORG)).toBeNull();
    expect(await findPrimaryWalletAddress(ORG)).toBeNull();
    expect(await primaryAddressByOrg()).toEqual({
      [ORG]: null,
      [EMPTY_ORG]: null,
    });

    await addWallet({ id: "p", email: "p@x.test", walletAddress: address(1) });
    expect(await hasPrimaryWallet(ORG)).toBe(true);
    expect((await findPrimaryWallet(ORG))?.walletAddress).toBe(address(1));
    expect(await findPrimaryWalletAddress(ORG)).toBe(address(1));
    expect(await primaryAddressByOrg()).toEqual({
      [ORG]: address(1),
      [EMPTY_ORG]: null,
    });
  });

  it("reads the primary wallet, never a secondary", async () => {
    await addWallet({
      id: "s",
      email: "s@x.test",
      walletAddress: address(9),
      isPrimary: false,
      label: "Keepers",
    });
    expect(await hasPrimaryWallet(ORG)).toBe(false);
    expect(await findPrimaryWallet(ORG)).toBeNull();

    await addWallet({ id: "p", email: "p@x.test", walletAddress: address(1) });
    expect(await hasPrimaryWallet(ORG)).toBe(true);
    expect((await findPrimaryWallet(ORG))?.walletAddress).toBe(address(1));
    expect(await findPrimaryWalletAddress(ORG)).toBe(address(1));
    expect(await findPrimaryWalletAddress(EMPTY_ORG)).toBeNull();
  });

  it("joins one primary address per org row, never a secondary", async () => {
    // The secondary goes in first, so row order alone cannot pick the primary.
    await addWallet({
      id: "s",
      email: "s@x.test",
      walletAddress: address(2),
      isPrimary: false,
      label: "Keepers",
    });
    expect(await primaryAddressByOrg()).toEqual({
      [ORG]: null,
      [EMPTY_ORG]: null,
    });

    await addWallet({ id: "p", email: "p@x.test", walletAddress: address(1) });
    expect(await primaryAddressByOrg()).toEqual({
      [ORG]: address(1),
      [EMPTY_ORG]: null,
    });
  });

  it("gives each integration its own org's primary address", async () => {
    await seedTwoOrgsWithIntegrations();
    const rows = await db
      .select({
        organizationId: integrations.organizationId,
        walletAddress: primaryWalletAddressFor(integrations.organizationId),
      })
      .from(integrations)
      .where(inArray(integrations.organizationId, [ORG, EMPTY_ORG]))
      .orderBy(integrations.organizationId);
    expect(rows).toEqual([
      { organizationId: EMPTY_ORG, walletAddress: address(7) },
      { organizationId: ORG, walletAddress: address(1) },
    ]);
  });

  it("getIntegrations returns each org's own wallet address", async () => {
    await seedTwoOrgsWithIntegrations();
    const [mine] = await getIntegrations(CREATOR, "web3", ORG);
    const [theirs] = await getIntegrations(CREATOR, "web3", EMPTY_ORG);
    expect(mine?.address?.toLowerCase()).toBe(address(1));
    expect(theirs?.address?.toLowerCase()).toBe(address(7));
  });

  it("getIntegration and getIntegrationById return each org's own wallet address", async () => {
    await seedTwoOrgsWithIntegrations();
    for (const [org, expected] of [
      [ORG, address(1)],
      [EMPTY_ORG, address(7)],
    ] as const) {
      const id = `${org}_web3`;
      const byUser = await getIntegration(id, CREATOR, org);
      const byId = await getIntegrationById(id);
      expect(byUser?.address?.toLowerCase()).toBe(expected);
      expect(byId?.address?.toLowerCase()).toBe(expected);
    }
  });

  it("lists every address the org has held, inactive included", async () => {
    await addWallet({
      id: "old",
      email: "old@x.test",
      walletAddress: address(1),
      isActive: false,
    });
    await addWallet({ id: "p", email: "p@x.test", walletAddress: address(2) });
    expect((await listWalletAddressesEverHeld(ORG)).sort()).toEqual([
      address(1),
      address(2),
    ]);
  });

  it("inserts a primary with its creator and a lower-case address", async () => {
    const wallet = {
      createdByUserId: CREATOR,
      organizationId: ORG,
      email: "p@x.test",
      walletAddress: "0xaBCdEf0000000000000000000000000000000001",
      solanaAddress: null,
      turnkeySubOrgId: "sub",
      turnkeyWalletId: "tw",
      turnkeyPrivateKeyId: "pk",
    };
    expect(await insertPrimaryWallet(wallet)).toEqual({ inserted: true });
    expect(await findPrimaryWallet(ORG)).toMatchObject({
      walletAddress: "0xabcdef0000000000000000000000000000000001",
      userId: CREATOR,
      createdByUserId: CREATOR,
      label: PRIMARY_WALLET_LABEL,
      isPrimary: true,
    });

    // A second primary means another provision won, even when the loser also
    // clashes on the email and label indexes (the same user's two provisions).
    expect(
      await insertPrimaryWallet({
        ...wallet,
        email: "P+again@x.test",
        walletAddress: address(2),
      })
    ).toEqual({ inserted: false });
  });

  // Overlapping inserts clash on the label (and same-inbox email) index too,
  // which ON CONFLICT alone does not cover.
  it("lets exactly one simultaneous provision per org win, and none throw", async () => {
    const orgIds = Array.from({ length: 40 }, (_, n) => `${PREFIX}race${n}`);
    const now = new Date();
    await seedDb
      .insert(organization)
      .values(orgIds.map((id) => ({ id, name: id, slug: id, createdAt: now })));
    const attempts = orgIds.flatMap((organizationId, o) =>
      Array.from({ length: 4 }, (_, n) =>
        insertPrimaryWallet({
          createdByUserId: CREATOR,
          organizationId,
          email: "same@x.test",
          walletAddress: address(1000 + o * 10 + n),
          solanaAddress: null,
          turnkeySubOrgId: `sub${n}`,
          turnkeyWalletId: `tw${n}`,
          turnkeyPrivateKeyId: `pk${n}`,
        }).then((result) => ({ organizationId, result }))
      )
    );
    const outcomes = await Promise.all(attempts);
    for (const organizationId of orgIds) {
      const won = outcomes.filter(
        (outcome) =>
          outcome.organizationId === organizationId && outcome.result.inserted
      );
      expect(won).toHaveLength(1);
    }
  });

  // Postgres reports the first unique index (by OID) that clashes. A restore or
  // reindex can put the one-primary index last; a lost race must still count.
  it("treats a clash reported on another index as a lost race", async () => {
    const [{ indexdef }] = await queryClient<{ indexdef: string }[]>`
      SELECT indexdef FROM pg_indexes
      WHERE indexname = ${WALLET_INDEX.ORG_PRIMARY}`;
    // One transaction, so a failed CREATE cannot leave the index dropped. It
    // stays last on purpose: later runs keep testing this order.
    await queryClient.begin(async (tx) => {
      await tx.unsafe(`DROP INDEX ${WALLET_INDEX.ORG_PRIMARY}`);
      await tx.unsafe(indexdef);
    });

    await addWallet({ id: "p", email: "p@x.test", walletAddress: address(1) });
    // The setup holds: a second primary now clashes on the email index first.
    expect(
      isUniqueViolationOn(
        await insertError({
          id: "p2",
          email: "p@x.test",
          walletAddress: address(2),
        }),
        WALLET_INDEX.ORG_EMAIL
      )
    ).toBe(true);
    expect(
      await insertPrimaryWallet({
        createdByUserId: CREATOR,
        organizationId: ORG,
        email: "p@x.test",
        walletAddress: address(3),
        solanaAddress: null,
        turnkeySubOrgId: "sub",
        turnkeyWalletId: "tw",
        turnkeyPrivateKeyId: "pk",
      })
    ).toEqual({ inserted: false });
  });

  it("throws on a clash when the org has no active primary", async () => {
    await addWallet({
      id: "s",
      email: "ops@x.test",
      walletAddress: address(9),
      isPrimary: false,
      label: "Keepers",
    });
    let thrown: unknown = null;
    try {
      await insertPrimaryWallet({
        createdByUserId: CREATOR,
        organizationId: ORG,
        email: "Ops+1@x.test",
        walletAddress: address(1),
        solanaAddress: null,
        turnkeySubOrgId: "sub",
        turnkeyWalletId: "tw",
        turnkeyPrivateKeyId: "pk",
      });
    } catch (error) {
      thrown = error;
    }
    expect(isUniqueViolationOn(thrown, WALLET_INDEX.ORG_EMAIL)).toBe(true);
  });

  it("keeps the wallet row when its creator user is deleted", async () => {
    await seedDb.insert(organizationWallets).values({
      id: `${PREFIX}p`,
      userId: OTHER_USER,
      createdByUserId: OTHER_USER,
      organizationId: ORG,
      email: "p@x.test",
      walletAddress: address(1),
    });
    await queryClient`DELETE FROM users WHERE id = ${OTHER_USER}`;
    const row = await findPrimaryWallet(ORG);
    expect(row?.walletAddress).toBe(address(1));
    expect(row?.userId).toBeNull();
    expect(row?.createdByUserId).toBeNull();
  });

  it("reassigns the key holder and reports earlier ones, skipping deleted users", async () => {
    await addWallet({
      id: "old",
      email: "old@x.test",
      walletAddress: address(1),
      isActive: false,
      userId: OTHER_USER,
    });
    await addWallet({ id: "p", email: "p@x.test", walletAddress: address(2) });
    await queryClient`DELETE FROM users WHERE id = ${OTHER_USER}`;

    const result = await db.transaction((tx) =>
      reassignWalletKeyHolder(tx, ORG, CREATOR)
    );
    expect(result).toEqual({
      hadWallets: true,
      previousKeyHolderIds: [CREATOR],
    });
    const creators = await queryClient`
      SELECT user_id FROM organization_wallets WHERE organization_id = ${ORG}
    `;
    expect(creators.map((r) => r.user_id)).toEqual([CREATOR, CREATOR]);

    const empty = await db.transaction((tx) =>
      reassignWalletKeyHolder(tx, EMPTY_ORG, CREATOR)
    );
    expect(empty).toEqual({ hadWallets: false, previousKeyHolderIds: [] });
  });
});
