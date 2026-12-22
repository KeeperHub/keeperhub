import "dotenv/config";
import { sql } from "drizzle-orm";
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
// one-owner index.
vi.unmock("@/lib/db");

import { db } from "@/lib/db";
import {
  integrations,
  member,
  organization,
  organizationWallets,
  users,
} from "@/lib/db/schema";
import {
  lockTransferRows,
  transferOwnership,
} from "@/lib/org/transfer-ownership";

const SKIP =
  !process.env.DATABASE_URL || process.env.SKIP_INFRA_TESTS === "true";
const DATABASE_URL = process.env.DATABASE_URL ?? "";
const PREFIX = "test_transfer_owner_";

const ORG = `${PREFIX}org`;
const OTHER_ORG = `${PREFIX}other`;
const OWNER = `${PREFIX}owner`;
const ADMIN = `${PREFIX}admin`;
const ADMIN_2 = `${PREFIX}admin2`;
const PLAIN = `${PREFIX}member`;
const GONE = `${PREFIX}deactivated`;
const OUTSIDER = `${PREFIX}outsider`;
const memberId = (user: string): string => `${user}_m`;

describe.skipIf(SKIP)("transferOwnership (db-backed)", () => {
  let queryClient: ReturnType<typeof postgres>;
  let seedDb: ReturnType<typeof drizzle>;

  async function cleanup(): Promise<void> {
    await queryClient`DELETE FROM integrations WHERE organization_id LIKE ${`${PREFIX}%`}`;
    await queryClient`DELETE FROM organization_wallets WHERE organization_id LIKE ${`${PREFIX}%`}`;
    await queryClient`DELETE FROM member WHERE organization_id LIKE ${`${PREFIX}%`}`;
    await queryClient`DELETE FROM organization WHERE id LIKE ${`${PREFIX}%`}`;
    await queryClient`DELETE FROM sessions WHERE user_id LIKE ${`${PREFIX}%`}`;
    await queryClient`DELETE FROM users WHERE id LIKE ${`${PREFIX}%`}`;
  }

  async function rolesOf(orgId: string): Promise<Record<string, string>> {
    const rows = await queryClient`
      SELECT user_id, role FROM member WHERE organization_id = ${orgId}
    `;
    return Object.fromEntries(
      rows.map((row) => [row.user_id as string, row.role as string])
    );
  }

  async function walletCreators(orgId: string): Promise<string[]> {
    const rows = await queryClient`
      SELECT user_id FROM organization_wallets
      WHERE organization_id = ${orgId} ORDER BY id
    `;
    return rows.map((row) => row.user_id as string);
  }

  async function walletEmails(orgId: string): Promise<string[]> {
    const rows = await queryClient`
      SELECT email FROM organization_wallets
      WHERE organization_id = ${orgId} ORDER BY id
    `;
    return rows.map((row) => row.email as string);
  }

  async function addWallet(
    id: string,
    userId: string,
    isActive: boolean,
    organizationId = ORG
  ): Promise<void> {
    await seedDb.insert(organizationWallets).values({
      id: `${PREFIX}${id}`,
      userId,
      organizationId,
      email: `${userId}@transfer-owner.test`,
      walletAddress: `0x${id.padStart(40, "0")}`,
      isActive,
    });
  }

  async function addAddedWallet(id: string, email: string): Promise<void> {
    await seedDb.insert(organizationWallets).values({
      id: `${PREFIX}${id}`,
      userId: OWNER,
      organizationId: ORG,
      email,
      walletAddress: `0x${id.padStart(40, "0")}`,
      isActive: true,
      isPrimary: false,
      label: `Added ${id}`,
    });
  }

  async function addConnection(
    id: string,
    createdBy: string,
    type: "web3" | "discord",
    organizationId = ORG
  ): Promise<void> {
    await seedDb.insert(integrations).values({
      id: `${PREFIX}${id}`,
      createdBy,
      organizationId,
      name: id,
      type,
      config: {},
    });
  }

  async function connectionCreators(orgId: string): Promise<string[]> {
    const rows = await queryClient`
      SELECT created_by FROM integrations
      WHERE organization_id = ${orgId} ORDER BY id
    `;
    return rows.map((row) => row.created_by as string);
  }

  function transfer(
    ownerUserId: string,
    newOwnerMemberId: string,
    organizationId = ORG
  ): ReturnType<typeof transferOwnership> {
    return db.transaction((tx) =>
      transferOwnership(tx, { organizationId, ownerUserId, newOwnerMemberId })
    );
  }

  beforeAll(async () => {
    queryClient = postgres(DATABASE_URL);
    seedDb = drizzle(queryClient);
    await cleanup();
    const now = new Date();
    await seedDb.insert(users).values(
      [OWNER, ADMIN, ADMIN_2, PLAIN, GONE, OUTSIDER].map((id) => ({
        id,
        email: `${id}@transfer-owner.test`,
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      }))
    );
    await seedDb.insert(organization).values([
      { id: ORG, name: ORG, slug: ORG, createdAt: now },
      { id: OTHER_ORG, name: OTHER_ORG, slug: OTHER_ORG, createdAt: now },
    ]);
  });

  beforeEach(async () => {
    await queryClient`DELETE FROM integrations WHERE organization_id LIKE ${`${PREFIX}%`}`;
    await queryClient`DELETE FROM organization_wallets WHERE organization_id LIKE ${`${PREFIX}%`}`;
    await queryClient`DELETE FROM member WHERE organization_id LIKE ${`${PREFIX}%`}`;
    await queryClient`UPDATE users SET deactivated_at = NULL, email_verified = true WHERE id LIKE ${`${PREFIX}%`}`;
    const now = new Date();
    const rows: [string, string, string][] = [
      [ORG, OWNER, "owner"],
      [ORG, ADMIN, "admin"],
      [ORG, ADMIN_2, "admin"],
      [ORG, PLAIN, "member"],
      [ORG, GONE, "admin"],
      [OTHER_ORG, OUTSIDER, "admin"],
    ];
    await seedDb.insert(member).values(
      rows.map(([organizationId, userId, role]) => ({
        id: memberId(userId),
        organizationId,
        userId,
        role,
        createdAt: now,
      }))
    );
  });

  afterAll(async () => {
    await cleanup();
    await queryClient.end();
  });

  it("swaps the roles: the owner becomes an admin, the admin the owner", async () => {
    const result = await transfer(OWNER, memberId(ADMIN));

    expect(result).toEqual({
      success: true,
      previousOwnerMemberId: memberId(OWNER),
      newOwnerMemberId: memberId(ADMIN),
      newOwnerUserId: ADMIN,
      previousWalletKeyHolderIds: [],
      walletsReassigned: false,
      previousWalletEmails: [],
      walletEmail: null,
    });
    expect(await rolesOf(ORG)).toMatchObject({
      [OWNER]: "admin",
      [ADMIN]: "owner",
      [ADMIN_2]: "admin",
      [PLAIN]: "member",
    });
  });

  it("gives the new owner export rights when the old key holder was deleted", async () => {
    await addWallet("d4", OWNER, true);
    // What ON DELETE SET NULL leaves when the key holder's user is deleted.
    await queryClient`UPDATE organization_wallets SET user_id = NULL WHERE organization_id = ${ORG}`;

    const result = await transfer(OWNER, memberId(ADMIN));

    expect(result).toMatchObject({
      success: true,
      previousWalletKeyHolderIds: [],
      walletsReassigned: true,
    });
    expect(await walletCreators(ORG)).toEqual([ADMIN]);
  });

  it("moves the wallet's key holder, which gates key export, to the new owner", async () => {
    // An old inactive wallet made by someone else, and the active one.
    await addWallet("a1", ADMIN_2, false);
    await addWallet("b2", OWNER, true);
    await addWallet("c3", OUTSIDER, true, OTHER_ORG);
    // The wallet's web3 connection moves; other connections keep their maker.
    await addConnection("w1", OWNER, "web3");
    await addConnection("w2", ADMIN_2, "discord");
    await addConnection("w3", OUTSIDER, "web3", OTHER_ORG);

    const result = await transfer(OWNER, memberId(ADMIN));

    expect(result.success).toBe(true);
    expect(
      result.success && [...result.previousWalletKeyHolderIds].sort()
    ).toEqual([ADMIN_2, OWNER].sort());
    expect(await walletCreators(ORG)).toEqual([ADMIN, ADMIN]);
    expect(await walletCreators(OTHER_ORG)).toEqual([OUTSIDER]);
    expect(await connectionCreators(ORG)).toEqual([ADMIN, ADMIN_2]);
    expect(await connectionCreators(OTHER_ORG)).toEqual([OUTSIDER]);
  });

  it("moves the wallet's email to the new owner", async () => {
    await addWallet("b2", OWNER, true);
    await addWallet("c3", OUTSIDER, true, OTHER_ORG);

    const result = await transfer(OWNER, memberId(ADMIN));
    expect(result).toMatchObject({
      success: true,
      previousWalletEmails: [`${OWNER}@transfer-owner.test`],
      walletEmail: `${ADMIN}@transfer-owner.test`,
    });
    expect(await walletEmails(ORG)).toEqual([`${ADMIN}@transfer-owner.test`]);
    expect(await walletEmails(OTHER_ORG)).toEqual([
      `${OUTSIDER}@transfer-owner.test`,
    ]);
  });

  it("moves only the primary wallet's email; added wallets keep theirs", async () => {
    await addWallet("b2", OWNER, true);
    await addAddedWallet("d4", "ops@transfer-owner.test");

    const result = await transfer(OWNER, memberId(ADMIN));
    expect(result).toMatchObject({
      success: true,
      previousWalletEmails: [`${OWNER}@transfer-owner.test`],
      walletEmail: `${ADMIN}@transfer-owner.test`,
    });
    expect(await walletEmails(ORG)).toEqual([
      `${ADMIN}@transfer-owner.test`,
      "ops@transfer-owner.test",
    ]);
  });

  it("keeps the primary's email when an added wallet already uses the new owner's", async () => {
    await addWallet("b2", OWNER, true);
    await addAddedWallet("d4", `${ADMIN}@transfer-owner.test`);

    const result = await transfer(OWNER, memberId(ADMIN));
    expect(result).toMatchObject({ success: true, walletEmail: null });
    expect(await walletEmails(ORG)).toEqual([
      `${OWNER}@transfer-owner.test`,
      `${ADMIN}@transfer-owner.test`,
    ]);
  });

  it("keeps the wallet's email when the new owner has no address to show", async () => {
    await addWallet("b2", OWNER, true);
    await queryClient`UPDATE users SET email_verified = false WHERE id = ${ADMIN}`;

    const result = await transfer(OWNER, memberId(ADMIN));
    expect(result).toMatchObject({ success: true, walletEmail: null });
    expect(await walletCreators(ORG)).toEqual([ADMIN]);
    expect(await walletEmails(ORG)).toEqual([`${OWNER}@transfer-owner.test`]);
  });

  it("leaves the wallet alone when the transfer is refused", async () => {
    await addWallet("b2", OWNER, true);
    await addConnection("w1", OWNER, "web3");

    const result = await transfer(OWNER, memberId(PLAIN));

    expect(result.success).toBe(false);
    expect(await walletCreators(ORG)).toEqual([OWNER]);
    expect(await walletEmails(ORG)).toEqual([`${OWNER}@transfer-owner.test`]);
    expect(await connectionCreators(ORG)).toEqual([OWNER]);
  });

  it("lets the new owner hand it back", async () => {
    await transfer(OWNER, memberId(ADMIN));
    const back = await transfer(ADMIN, memberId(OWNER));

    expect(back.success).toBe(true);
    expect((await rolesOf(ORG))[OWNER]).toBe("owner");
    expect((await rolesOf(ORG))[ADMIN]).toBe("admin");
  });

  it.each([
    [
      "a member who is not an admin",
      OWNER,
      memberId(PLAIN),
      "TARGET_NOT_ADMIN",
    ],
    ["the owner themselves", OWNER, memberId(OWNER), "TARGET_IS_SELF"],
    [
      "a member of another organization",
      OWNER,
      memberId(OUTSIDER),
      "TARGET_NOT_FOUND",
    ],
    ["an unknown member id", OWNER, `${PREFIX}nobody`, "TARGET_NOT_FOUND"],
    ["a caller who is only an admin", ADMIN, memberId(ADMIN_2), "NOT_OWNER"],
    [
      "a caller outside the organization",
      OUTSIDER,
      memberId(ADMIN),
      "NOT_MEMBER",
    ],
  ])("refuses %s and changes nothing", async (_case, caller, target, error) => {
    const before = await rolesOf(ORG);

    const result = await transfer(caller, target);

    expect(result).toEqual({ success: false, error });
    expect(await rolesOf(ORG)).toEqual(before);
  });

  it("refuses an admin whose account is deactivated", async () => {
    await queryClient`UPDATE users SET deactivated_at = now() WHERE id = ${GONE}`;

    const result = await transfer(OWNER, memberId(GONE));

    expect(result).toEqual({ success: false, error: "TARGET_DEACTIVATED" });
    expect((await rolesOf(ORG))[OWNER]).toBe("owner");
  });

  it("leaves exactly one owner when two transfers race", async () => {
    const results = await Promise.all([
      transfer(OWNER, memberId(ADMIN)),
      transfer(OWNER, memberId(ADMIN_2)),
    ]);

    expect(results.filter((result) => result.success)).toHaveLength(1);
    expect(results.filter((result) => !result.success)).toEqual([
      { success: false, error: "NOT_OWNER" },
    ]);
    const owners = Object.values(await rolesOf(ORG)).filter(
      (role) => role === "owner"
    );
    expect(owners).toHaveLength(1);
    expect((await rolesOf(ORG))[OWNER]).toBe("admin");
  });

  it("waits for a removal in progress and then refuses the removed admin", async () => {
    let pending: ReturnType<typeof transfer> | undefined;
    await db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT id FROM member WHERE id = ${memberId(ADMIN)} FOR UPDATE`
      );
      pending = transfer(OWNER, memberId(ADMIN));
      await new Promise((resolve) => setTimeout(resolve, 200));
      await tx.execute(sql`DELETE FROM member WHERE id = ${memberId(ADMIN)}`);
    });

    const result = await pending;

    expect(result).toEqual({ success: false, error: "TARGET_NOT_FOUND" });
    expect((await rolesOf(ORG))[OWNER]).toBe("owner");
  });

  it("lets a session for either user be created while a transfer holds their rows", async () => {
    await db.transaction(async (tx) => {
      await lockTransferRows(tx, {
        organizationId: ORG,
        ownerUserId: OWNER,
        newOwnerMemberId: memberId(ADMIN),
      });
      // A sign-in meanwhile must not wait for the accept to commit.
      const signIn = await queryClient.reserve();
      try {
        await signIn`BEGIN`;
        await signIn`SET LOCAL lock_timeout = '1s'`;
        for (const userId of [OWNER, ADMIN]) {
          await signIn`
            INSERT INTO sessions (id, token, user_id, expires_at, created_at, updated_at)
            VALUES (${`${userId}_s`}, ${`${userId}_t`}, ${userId}, now() + interval '1 minute', now(), now())
          `;
        }
        await signIn`COMMIT`;
      } finally {
        await signIn`ROLLBACK`.catch(() => undefined);
        signIn.release();
      }
    });

    const [row] = await queryClient`
      SELECT count(*)::int AS n FROM sessions WHERE user_id IN (${OWNER}, ${ADMIN})
    `;
    expect(row?.n).toBe(2);
  });
});
