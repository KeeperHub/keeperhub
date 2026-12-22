import "dotenv/config";
import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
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

// tests/setup.ts mocks @/lib/db; this suite needs the real database.
vi.unmock("@/lib/db");

import { db } from "@/lib/db";
import {
  member,
  organization,
  ownershipTransferRequest,
  users,
} from "@/lib/db/schema";
import {
  acceptRequest,
  cancelRequest,
  closeRequest,
  openRequest,
  REQUEST_TTL_MS,
  RESEND_GAP_MS,
  renewToken,
  requestByToken,
  saveRequest,
} from "@/lib/org/transfer-request";

const SKIP =
  !process.env.DATABASE_URL || process.env.SKIP_INFRA_TESTS === "true";
const DATABASE_URL = process.env.DATABASE_URL ?? "";
const PREFIX = "test_transfer_req_";

const ORG = `${PREFIX}org`;
const OWNER = `${PREFIX}owner`;
const ADMIN = `${PREFIX}admin`;
const ADMIN_2 = `${PREFIX}admin2`;
const PLAIN = `${PREFIX}member`;
const memberId = (user: string): string => `${user}_m`;

const sha256 = (value: string): string =>
  createHash("sha256").update(value).digest("hex");

type StoredRequest = typeof ownershipTransferRequest.$inferSelect;

describe.skipIf(SKIP)("transfer requests (db-backed)", () => {
  let queryClient: ReturnType<typeof postgres>;
  let seedDb: ReturnType<typeof drizzle>;

  async function cleanup(): Promise<void> {
    await queryClient`DELETE FROM ownership_transfer_request WHERE organization_id LIKE ${`${PREFIX}%`}`;
    await queryClient`DELETE FROM member WHERE organization_id LIKE ${`${PREFIX}%`}`;
    await queryClient`DELETE FROM organization WHERE id LIKE ${`${PREFIX}%`}`;
    await queryClient`DELETE FROM users WHERE id LIKE ${`${PREFIX}%`}`;
  }

  // Read through drizzle so the zone-less timestamps come back as UTC.
  async function storedRows(): Promise<StoredRequest[]> {
    return await seedDb
      .select()
      .from(ownershipTransferRequest)
      .where(eq(ownershipTransferRequest.organizationId, ORG));
  }

  async function stored(): Promise<StoredRequest | undefined> {
    const [row] = await storedRows();
    return row;
  }

  async function setTimes(times: {
    expiresAt?: Date;
    sentAt?: Date;
  }): Promise<void> {
    await seedDb
      .update(ownershipTransferRequest)
      .set(times)
      .where(eq(ownershipTransferRequest.organizationId, ORG));
  }

  async function rolesOf(): Promise<Record<string, string>> {
    const rows = await queryClient`
      SELECT user_id, role FROM member WHERE organization_id = ${ORG}
    `;
    return Object.fromEntries(
      rows.map((row) => [row.user_id as string, row.role as string])
    );
  }

  async function setRole(userId: string, role: string): Promise<void> {
    await queryClient`UPDATE member SET role = ${role} WHERE id = ${memberId(userId)}`;
  }

  // In one transaction: the database refuses an organization left without an Owner.
  async function makeOwner(userId: string): Promise<void> {
    await queryClient.begin(async (sql) => {
      await sql`UPDATE member SET role = 'admin' WHERE id = ${memberId(OWNER)}`;
      await sql`UPDATE member SET role = 'owner' WHERE id = ${memberId(userId)}`;
    });
  }

  // The link of the last request sent; accept uses it unless told otherwise.
  let lastToken = "";

  async function ask(toUser: string = ADMIN): ReturnType<typeof saveRequest> {
    const saved = await saveRequest({
      organizationId: ORG,
      fromUserId: OWNER,
      toMemberId: memberId(toUser),
    });
    lastToken = saved.token;
    return saved;
  }

  function accept(
    requestId: string,
    userId: string,
    token: string = lastToken
  ): ReturnType<typeof acceptRequest> {
    return db.transaction((tx) =>
      acceptRequest(tx, { requestId, token, userId })
    );
  }

  async function requestId(): Promise<string> {
    const row = await stored();
    if (!row) {
      throw new Error("no request stored");
    }
    return row.id;
  }

  const past = (): Date => new Date(Date.now() - 1000);

  beforeAll(async () => {
    queryClient = postgres(DATABASE_URL);
    seedDb = drizzle(queryClient);
    await cleanup();
    const now = new Date();
    await seedDb.insert(users).values(
      [OWNER, ADMIN, ADMIN_2, PLAIN].map((id) => ({
        id,
        name: `Name ${id}`,
        email: `${id}@transfer-request.test`,
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      }))
    );
    await seedDb
      .insert(organization)
      .values({ id: ORG, name: "Request Org", slug: ORG, createdAt: now });
  });

  beforeEach(async () => {
    await queryClient`DELETE FROM ownership_transfer_request WHERE organization_id LIKE ${`${PREFIX}%`}`;
    await queryClient`DELETE FROM member WHERE organization_id LIKE ${`${PREFIX}%`}`;
    await queryClient`UPDATE users SET deactivated_at = NULL WHERE id LIKE ${`${PREFIX}%`}`;
    const now = new Date();
    const rows: [string, string][] = [
      [OWNER, "owner"],
      [ADMIN, "admin"],
      [ADMIN_2, "admin"],
      [PLAIN, "member"],
    ];
    await seedDb.insert(member).values(
      rows.map(([userId, role]) => ({
        id: memberId(userId),
        organizationId: ORG,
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

  describe("saveRequest", () => {
    it("stores the token's hash, never the token", async () => {
      const { token } = await ask();

      const row = await stored();
      expect(token.length).toBeGreaterThan(20);
      expect(row?.tokenHash).toBe(sha256(token));
      expect(JSON.stringify(row)).not.toContain(token);
    });

    it("expires the request in 7 days", async () => {
      const before = Date.now();
      const { expiresAt } = await ask();
      const after = Date.now();

      expect(REQUEST_TTL_MS).toBe(7 * 24 * 60 * 60 * 1000);
      expect(expiresAt.getTime()).toBeGreaterThanOrEqual(
        before + REQUEST_TTL_MS
      );
      expect(expiresAt.getTime()).toBeLessThanOrEqual(after + REQUEST_TTL_MS);
      expect((await stored())?.expiresAt.getTime()).toBe(expiresAt.getTime());
    });

    it("replaces an earlier request: one row per org, the old link dead", async () => {
      const first = await ask(ADMIN);
      await setTimes({ sentAt: new Date(Date.now() - 10 * 60 * 1000) });
      const second = await ask(ADMIN_2);

      const rows = await storedRows();
      expect(rows).toHaveLength(1);
      expect(rows[0].toMemberId).toBe(memberId(ADMIN_2));
      expect(rows[0].tokenHash).toBe(sha256(second.token));
      // The replacement counts as a fresh email for the resend gap.
      expect(Date.now() - rows[0].sentAt.getTime()).toBeLessThan(5000);
      expect(await requestByToken(first.token)).toBeNull();
      expect((await requestByToken(second.token))?.toUserId).toBe(ADMIN_2);
    });

    it.each([
      ["the same admin", ADMIN],
      ["another admin", ADMIN_2],
    ])(
      "gives a replacement for %s a new id, so the old id is closed",
      async (_case, toUser) => {
        await ask(ADMIN);
        const oldId = await requestId();
        await ask(toUser);
        const before = await rolesOf();

        expect(await requestId()).not.toBe(oldId);
        expect(await accept(oldId, ADMIN)).toEqual({
          success: false,
          error: "REQUEST_GONE",
        });
        expect(await closeRequest(oldId)).toBe(false);
        expect(await rolesOf()).toEqual(before);
        expect(await storedRows()).toHaveLength(1);
      }
    );
  });

  describe("requestByToken", () => {
    it("finds the request its token points at", async () => {
      const { token, expiresAt } = await ask();

      expect(await requestByToken(token)).toEqual({
        id: await requestId(),
        organizationId: ORG,
        organizationName: "Request Org",
        fromUserId: OWNER,
        fromName: `Name ${OWNER}`,
        fromEmail: `${OWNER}@transfer-request.test`,
        toMemberId: memberId(ADMIN),
        toUserId: ADMIN,
        expiresAt,
      });
    });

    it("is null for a wrong or empty token", async () => {
      const { token } = await ask();

      expect(await requestByToken(`${token}x`)).toBeNull();
      expect(await requestByToken("")).toBeNull();
    });

    it("is null once the request has expired", async () => {
      const { token } = await ask();
      await setTimes({ expiresAt: past() });

      expect(await requestByToken(token)).toBeNull();
    });
  });

  describe("openRequest", () => {
    it("returns the pending admin", async () => {
      const { id, expiresAt } = await ask();

      expect(await openRequest(ORG)).toEqual({
        id,
        toMemberId: memberId(ADMIN),
        toUserId: ADMIN,
        toName: `Name ${ADMIN}`,
        toEmail: `${ADMIN}@transfer-request.test`,
        fromUserId: OWNER,
        expiresAt,
      });
      expect(await stored()).toBeDefined();
    });

    it("is null when there is no request", async () => {
      expect(await openRequest(ORG)).toBeNull();
    });

    it.each([
      [
        "the request has expired",
        async (): Promise<void> => {
          await setTimes({ expiresAt: past() });
        },
      ],
      [
        "the admin was demoted",
        async (): Promise<void> => {
          await setRole(ADMIN, "member");
        },
      ],
      [
        "the admin was removed",
        async (): Promise<void> => {
          await queryClient`DELETE FROM member WHERE id = ${memberId(ADMIN)}`;
        },
      ],
      [
        "the admin's account was deactivated",
        async (): Promise<void> => {
          await queryClient`UPDATE users SET deactivated_at = now() WHERE id = ${ADMIN}`;
        },
      ],
      [
        "the requester's account was deactivated",
        async (): Promise<void> => {
          await queryClient`UPDATE users SET deactivated_at = now() WHERE id = ${OWNER}`;
        },
      ],
      [
        "the requester is no longer the owner",
        async (): Promise<void> => {
          await makeOwner(ADMIN_2);
        },
      ],
    ])("is null and deletes the request when %s", async (_case, breakIt) => {
      const { token } = await ask();
      await breakIt();

      expect(await openRequest(ORG)).toBeNull();
      expect(await storedRows()).toHaveLength(0);
      expect(await requestByToken(token)).toBeNull();
    });
  });

  describe("renewToken", () => {
    it("refuses inside the resend gap and keeps the link", async () => {
      const { token } = await ask();

      expect(RESEND_GAP_MS).toBe(60 * 1000);
      expect(await renewToken(ORG)).toBe("too_soon");
      expect((await stored())?.tokenHash).toBe(sha256(token));
    });

    it("refuses just inside the gap", async () => {
      await ask();
      await setTimes({ sentAt: new Date(Date.now() - RESEND_GAP_MS + 5000) });

      expect(await renewToken(ORG)).toBe("too_soon");
    });

    it("issues a new link after the gap: old link dead, expiry kept", async () => {
      const first = await ask();
      await setTimes({ sentAt: new Date(Date.now() - RESEND_GAP_MS - 1000) });

      const renewed = await renewToken(ORG);

      // It names the request it renewed, so the email goes to its admin.
      expect(renewed).toEqual({
        token: expect.any(String),
        undo: expect.any(Function),
        request: expect.objectContaining({
          toMemberId: memberId(ADMIN),
          toUserId: ADMIN,
          fromUserId: OWNER,
        }),
      });
      const token = (renewed as { token: string }).token;
      expect(token).not.toBe(first.token);
      expect(await requestByToken(first.token)).toBeNull();
      expect((await requestByToken(token))?.toUserId).toBe(ADMIN);
      const row = await stored();
      expect(row?.tokenHash).toBe(sha256(token));
      expect(row?.expiresAt.getTime()).toBe(first.expiresAt.getTime());
      expect(Date.now() - (row?.sentAt.getTime() ?? 0)).toBeLessThan(5000);
      // The renewal restarts the gap.
      expect(await renewToken(ORG)).toBe("too_soon");
    });

    it("undo puts the earlier link back and lifts the gap", async () => {
      const first = await ask();
      await setTimes({ sentAt: new Date(Date.now() - RESEND_GAP_MS - 1000) });
      const renewed = await renewToken(ORG);
      if (!renewed || renewed === "too_soon") {
        throw new Error("not renewed");
      }

      expect(await renewed.undo()).toBe(true);

      expect((await requestByToken(first.token))?.toUserId).toBe(ADMIN);
      expect(await requestByToken(renewed.token)).toBeNull();
      // The email that failed does not count against the gap.
      expect(await renewToken(ORG)).toEqual(
        expect.objectContaining({ token: expect.any(String) })
      );
    });

    it("undo leaves a request sent meanwhile alone", async () => {
      await ask();
      await setTimes({ sentAt: new Date(Date.now() - RESEND_GAP_MS - 1000) });
      const renewed = await renewToken(ORG);
      if (!renewed || renewed === "too_soon") {
        throw new Error("not renewed");
      }
      const newer = await ask(ADMIN_2);

      expect(await renewed.undo()).toBe(false);

      expect((await stored())?.tokenHash).toBe(sha256(newer.token));
    });

    it("undo leaves a later Resend's link alone", async () => {
      await ask();
      const gap = (): Promise<void> =>
        setTimes({ sentAt: new Date(Date.now() - RESEND_GAP_MS - 1000) });
      await gap();
      const first = await renewToken(ORG);
      await gap();
      const second = await renewToken(ORG);
      if (!(first && second) || first === "too_soon" || second === "too_soon") {
        throw new Error("not renewed");
      }

      expect(await first.undo()).toBe(false);

      expect((await stored())?.tokenHash).toBe(sha256(second.token));
    });

    it("is null when there is no request", async () => {
      expect(await renewToken(ORG)).toBeNull();
    });

    it("is null for an expired request, and deletes it", async () => {
      await ask();
      await setTimes({
        expiresAt: past(),
        sentAt: new Date(Date.now() - RESEND_GAP_MS - 1000),
      });

      expect(await renewToken(ORG)).toBeNull();
      expect(await storedRows()).toHaveLength(0);
    });

    it("is null, not too_soon, when the admin was demoted inside the gap", async () => {
      await ask();
      await setRole(ADMIN, "member");

      expect(await renewToken(ORG)).toBeNull();
      expect(await storedRows()).toHaveLength(0);
    });
  });

  describe("cancelRequest", () => {
    it("is true when a request was open, then false", async () => {
      const { token } = await ask();

      expect(await cancelRequest(ORG)).toBe(true);
      expect(await requestByToken(token)).toBeNull();
      expect(await cancelRequest(ORG)).toBe(false);
    });
  });

  describe("acceptRequest", () => {
    it("swaps the roles and closes the request", async () => {
      await ask();
      const id = await requestId();

      const result = await accept(id, ADMIN);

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
      expect(await rolesOf()).toMatchObject({
        [OWNER]: "admin",
        [ADMIN]: "owner",
        [ADMIN_2]: "admin",
      });
      expect(await storedRows()).toHaveLength(0);
    });

    it("refuses a link a Resend retired, then takes the new one", async () => {
      const first = await ask();
      const id = await requestId();
      await setTimes({ sentAt: new Date(Date.now() - RESEND_GAP_MS - 1000) });
      const renewed = await renewToken(ORG);
      if (!renewed || renewed === "too_soon") {
        throw new Error("not renewed");
      }
      const before = await rolesOf();

      expect(await accept(id, ADMIN, first.token)).toEqual({
        success: false,
        error: "REQUEST_GONE",
      });
      expect(await rolesOf()).toEqual(before);
      expect(await storedRows()).toHaveLength(1);
      expect((await accept(id, ADMIN, renewed.token)).success).toBe(true);
    });

    it("waits for a member removal under way instead of deadlocking with it", async () => {
      await ask();
      const id = await requestId();
      // A removal has the asked Admin's member row; its cascade will need the request row.
      const removal = await queryClient.reserve();
      let accepting: ReturnType<typeof accept> | undefined;
      try {
        await removal`BEGIN`;
        await removal`SELECT id FROM member WHERE id = ${memberId(ADMIN)} FOR UPDATE`;
        const [{ pid }] = await removal`SELECT pg_backend_pid() AS pid`;
        accepting = accept(id, ADMIN);
        // Some session (the accept) is blocked by the removal's lock.
        let waiting = false;
        for (let i = 0; i < 100 && !waiting; i += 1) {
          const [row] = await queryClient`
            SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE ${pid}::int = ANY(pg_blocking_pids(pid))
          `;
          waiting = (row?.n as number) > 0;
          if (!waiting) {
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
        }
        expect(waiting).toBe(true);
        // The cascade gets the request row: the accept has not taken it yet.
        await removal`SET LOCAL lock_timeout = '3s'`;
        await removal`DELETE FROM member WHERE id = ${memberId(ADMIN)}`;
        await removal`COMMIT`;

        expect(await accepting).toEqual({
          success: false,
          error: "REQUEST_GONE",
        });
      } finally {
        // On a failure above: end the removal and let the accept settle.
        await removal`ROLLBACK`.catch(() => undefined);
        removal.release();
        await accepting?.catch(() => undefined);
      }
      expect(await storedRows()).toHaveLength(0);
      expect((await rolesOf())[OWNER]).toBe("owner");
    });

    it("is REQUEST_GONE when the request does not exist", async () => {
      const before = await rolesOf();

      expect(await accept(`${PREFIX}nope`, ADMIN)).toEqual({
        success: false,
        error: "REQUEST_GONE",
      });
      expect(await rolesOf()).toEqual(before);
    });

    it("is REQUEST_GONE when the request has expired, and leaves the row", async () => {
      await ask();
      const id = await requestId();
      await setTimes({ expiresAt: past() });
      const before = await rolesOf();

      expect(await accept(id, ADMIN)).toEqual({
        success: false,
        error: "REQUEST_GONE",
      });
      expect(await rolesOf()).toEqual(before);
      expect(await storedRows()).toHaveLength(1);
    });

    it("refuses an admin who was demoted and closes the request", async () => {
      await ask();
      const id = await requestId();
      await setRole(ADMIN, "member");
      const before = await rolesOf();

      expect(await accept(id, ADMIN)).toEqual({
        success: false,
        error: "TARGET_NOT_ADMIN",
      });
      expect(await rolesOf()).toEqual(before);
      expect(await storedRows()).toHaveLength(0);
    });

    it("refuses when the requester is no longer the owner", async () => {
      await ask();
      const id = await requestId();
      await makeOwner(ADMIN_2);

      expect(await accept(id, ADMIN)).toEqual({
        success: false,
        error: "NOT_OWNER",
      });
      expect((await rolesOf())[ADMIN_2]).toBe("owner");
    });

    it("refuses another account before any swap, and keeps the request", async () => {
      await ask();
      const id = await requestId();
      const before = await rolesOf();

      expect(await accept(id, ADMIN_2)).toEqual({
        success: false,
        error: "REQUEST_GONE",
      });
      expect(await rolesOf()).toEqual(before);
      expect(await storedRows()).toHaveLength(1);
    });

    it("lets exactly one of two concurrent accepts through", async () => {
      await ask();
      const id = await requestId();

      const results = await Promise.all([accept(id, ADMIN), accept(id, ADMIN)]);

      expect(results.filter((result) => result.success)).toHaveLength(1);
      expect(results.filter((result) => !result.success)).toEqual([
        { success: false, error: "REQUEST_GONE" },
      ]);
      const roles = await rolesOf();
      expect(Object.values(roles).filter((role) => role === "owner")).toEqual([
        "owner",
      ]);
      expect(roles[ADMIN]).toBe("owner");
      expect(await storedRows()).toHaveLength(0);
    });
  });

  describe("closeRequest", () => {
    it("is true when the request was open, then false", async () => {
      const { token } = await ask();
      const id = await requestId();

      expect(await closeRequest(id)).toBe(true);
      expect(await requestByToken(token)).toBeNull();
      expect(await closeRequest(id)).toBe(false);
      expect((await rolesOf())[OWNER]).toBe("owner");
    });
  });
});
