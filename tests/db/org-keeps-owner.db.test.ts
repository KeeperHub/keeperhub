import "dotenv/config";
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
vi.mock("@/lib/email", () => ({ sendAccountDeactivatedEmail: vi.fn() }));

// tests/setup.ts mocks @/lib/db; this suite needs the real database.
vi.unmock("@/lib/db");

import { and, eq, isNull, type SQL, sql } from "drizzle-orm";
import { POST as staffDeactivate } from "@/app/api/admin/users/[userId]/deactivate/route";
import { db } from "@/lib/db";
import {
  invitation,
  member,
  organization,
  sessions,
  users,
} from "@/lib/db/schema";
import type { Tx } from "@/lib/db/tx";
import { lockOwnerRows } from "@/lib/org/active-owner";
import { InvitationClosed, joinByInvitation } from "@/lib/org/claim-invitation";
import { keepJoinIfOwnerActive } from "@/lib/org/join-guard";
import { isKeepsOwnerRefusal } from "@/lib/org/keeps-owner";
import {
  cancelOwnedOrgInvitations,
  ownedOrgsBlockingDeactivation,
} from "@/lib/org/owned-orgs";
import { transferOwnership } from "@/lib/org/transfer-ownership";

const SKIP =
  !process.env.DATABASE_URL || process.env.SKIP_INFRA_TESTS === "true";
const DATABASE_URL = process.env.DATABASE_URL ?? "";
// Per run, so a run's own cleanup touches only its rows; setup also clears
// rows a killed run left behind (DB tests run one file at a time).
const BASE = "test_keeps_owner_";
const PREFIX = `${BASE}${Date.now().toString(36)}_`;

const ORG = `${PREFIX}org`;
const OWNER = `${PREFIX}owner`;
const ADMIN = `${PREFIX}admin`;
const JOINER = `${PREFIX}joiner`;
const OWNER_ROW = `${ORG}_${OWNER}`;
const ADMIN_ROW = `${ORG}_${ADMIN}`;
const JOINER_ROW = `${ORG}_${JOINER}`;
const ORG_2 = `${PREFIX}org2`;
const INVITE = `${PREFIX}invite`;
const SESSION = `${PREFIX}session`;
const BLOCK_WAIT_MS = 5000;
const STALE_RUN_MS = 10 * 60_000;
const KEEPS_OWNER = "23514";

type Deferred = { promise: Promise<void>; resolve: () => void };

function deferred(): Deferred {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

// Tracks whether a promise has settled, to show it is blocked on a lock.
function track<T>(promise: Promise<T>): { settled: () => boolean } {
  let done = false;
  promise.then(
    () => {
      done = true;
    },
    () => {
      done = true;
    }
  );
  return { settled: () => done };
}

const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

// The backend of a transaction, to see who waits on it.
async function backendPid(executor: {
  execute: (query: SQL) => Promise<unknown>;
}): Promise<number> {
  const rows = (await executor.execute(
    sql`SELECT pg_backend_pid() AS pid`
  )) as { pid: number }[];
  return rows[0].pid;
}

// The Postgres error code, or "ok" when the statement went through.
async function outcome(work: Promise<unknown>): Promise<string> {
  try {
    await work;
    return "ok";
  } catch (error) {
    const code = (error as { code?: string; cause?: { code?: string } }).code;
    return (
      code ?? (error as { cause?: { code?: string } }).cause?.code ?? "error"
    );
  }
}

describe.skipIf(SKIP)("an organization keeps its Owner (db-backed)", () => {
  let mainClient: ReturnType<typeof postgres>;
  let otherClient: ReturnType<typeof postgres>;
  let mainDb: ReturnType<typeof drizzle>;
  let otherDb: ReturnType<typeof drizzle>;

  // Waits until another session is blocked by the given backend.
  async function untilBlocked(holder: number): Promise<void> {
    const deadline = Date.now() + BLOCK_WAIT_MS;
    while (Date.now() < deadline) {
      const [row] = await mainClient`
        SELECT count(*)::int AS waiting FROM pg_stat_activity
        WHERE ${holder} = ANY (pg_blocking_pids(pid))`;
      if (row.waiting > 0) {
        return;
      }
      await wait(20);
    }
    throw new Error("nothing waited on the holding transaction");
  }

  // Rows a killed run left behind; a run still going is younger than this.
  async function cleanupStaleRuns(): Promise<void> {
    const rows =
      await mainClient`SELECT id FROM users WHERE id LIKE ${`${BASE}%`}`;
    const stamps = new Set(
      rows.map((row) => String(row.id).slice(BASE.length).split("_")[0])
    );
    for (const stamp of stamps) {
      if (Date.now() - Number.parseInt(stamp, 36) > STALE_RUN_MS) {
        await cleanup(`${BASE}${stamp}_`);
      }
    }
  }

  async function cleanup(prefix = PREFIX): Promise<void> {
    await mainClient`DELETE FROM sessions WHERE id LIKE ${`${prefix}%`}`;
    await mainClient`DELETE FROM invitation WHERE organization_id LIKE ${`${prefix}%`}`;
    await mainClient`DELETE FROM member WHERE organization_id LIKE ${`${prefix}%`}`;
    await mainClient`DELETE FROM organization WHERE id LIKE ${`${prefix}%`}`;
    await mainClient`DELETE FROM users WHERE id LIKE ${`${prefix}%`}`;
  }

  async function roles(): Promise<Record<string, string>> {
    const rows = await mainDb
      .select({ id: member.id, role: member.role })
      .from(member)
      .where(eq(member.organizationId, ORG));
    return Object.fromEntries(rows.map((row) => [row.id, row.role]));
  }

  async function addMember(id: string, userId: string, role: string) {
    await mainDb.insert(member).values({
      id,
      organizationId: ORG,
      userId,
      role,
      createdAt: new Date(),
    });
  }

  beforeAll(async () => {
    mainClient = postgres(DATABASE_URL);
    otherClient = postgres(DATABASE_URL);
    mainDb = drizzle(mainClient);
    otherDb = drizzle(otherClient);
    await cleanupStaleRuns();
    const now = new Date();
    await mainDb.insert(users).values(
      [OWNER, ADMIN, JOINER].map((id) => ({
        id,
        name: `Name ${id}`,
        email: `${id}@keeps-owner.test`,
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      }))
    );
  });

  beforeEach(async () => {
    await mainClient`DELETE FROM sessions WHERE id LIKE ${`${PREFIX}%`}`;
    await mainClient`DELETE FROM invitation WHERE organization_id LIKE ${`${PREFIX}%`}`;
    // All members at once: an organization with nobody left needs no Owner.
    await mainClient`DELETE FROM member WHERE organization_id LIKE ${`${PREFIX}%`}`;
    await mainClient`DELETE FROM organization WHERE id LIKE ${`${PREFIX}%`}`;
    await mainDb
      .update(users)
      .set({ deactivatedAt: null })
      .where(eq(users.id, OWNER));
    await mainDb
      .insert(organization)
      .values({ id: ORG, name: "Keeps Org", slug: ORG, createdAt: new Date() });
    await addMember(OWNER_ROW, OWNER, "owner");
    await addMember(ADMIN_ROW, ADMIN, "admin");
  });

  afterAll(async () => {
    await cleanup();
    await mainClient.end({ timeout: 5 });
    await otherClient.end({ timeout: 5 });
  });

  describe("the database check", () => {
    it("lets a transfer through: demote and promote commit together", async () => {
      const result = await db.transaction((tx) =>
        transferOwnership(tx, {
          organizationId: ORG,
          ownerUserId: OWNER,
          newOwnerMemberId: ADMIN_ROW,
        })
      );

      expect(result.success).toBe(true);
      expect(await roles()).toEqual({
        [OWNER_ROW]: "admin",
        [ADMIN_ROW]: "owner",
      });
    });

    it("refuses demoting the Owner while others remain", async () => {
      expect(
        await outcome(
          mainDb
            .update(member)
            .set({ role: "admin" })
            .where(eq(member.id, OWNER_ROW))
        )
      ).toBe(KEEPS_OWNER);
      expect((await roles())[OWNER_ROW]).toBe("owner");
    });

    it("refuses removing the Owner while others remain", async () => {
      expect(
        await outcome(mainDb.delete(member).where(eq(member.id, OWNER_ROW)))
      ).toBe(KEEPS_OWNER);
      expect((await roles())[OWNER_ROW]).toBe("owner");
    });

    it("names itself in the error, so the app can answer it", async () => {
      let caught: unknown;
      try {
        await db.delete(member).where(eq(member.id, OWNER_ROW));
      } catch (error) {
        caught = error;
      }
      expect(isKeepsOwnerRefusal(caught)).toBe(true);
    });

    it("refuses moving the Owner to another organization", async () => {
      await mainDb.insert(organization).values({
        id: ORG_2,
        name: "Other Org",
        slug: ORG_2,
        createdAt: new Date(),
      });

      expect(
        await outcome(
          mainDb
            .update(member)
            .set({ organizationId: ORG_2 })
            .where(eq(member.id, OWNER_ROW))
        )
      ).toBe(KEEPS_OWNER);
    });

    it("refuses deleting the Owner's account while others remain", async () => {
      expect(
        await outcome(mainDb.delete(users).where(eq(users.id, OWNER)))
      ).toBe(KEEPS_OWNER);
      expect((await roles())[OWNER_ROW]).toBe("owner");
    });

    it("counts an Owner in a stored role list", async () => {
      await mainClient`UPDATE member SET role = 'admin, owner' WHERE id = ${OWNER_ROW}`;

      expect(
        await outcome(
          mainDb
            .update(member)
            .set({ role: "admin" })
            .where(eq(member.id, OWNER_ROW))
        )
      ).toBe(KEEPS_OWNER);
    });

    it("lets the last members go, and the organization be deleted", async () => {
      expect(
        await outcome(mainDb.delete(member).where(eq(member.id, ADMIN_ROW)))
      ).toBe("ok");
      // The Owner is the last one in it now.
      expect(
        await outcome(mainDb.delete(member).where(eq(member.id, OWNER_ROW)))
      ).toBe("ok");

      await addMember(OWNER_ROW, OWNER, "owner");
      await addMember(ADMIN_ROW, ADMIN, "admin");
      expect(
        await outcome(
          mainDb.delete(organization).where(eq(organization.id, ORG))
        )
      ).toBe("ok");
    });

    it("refuses the second of two Owners leaving at once", async () => {
      // An older role list can hold a second Owner.
      await mainClient`UPDATE member SET role = 'admin,owner' WHERE id = ${ADMIN_ROW}`;
      const checked = deferred();
      const commit = deferred();
      let holder = 0;
      const first = mainClient.begin(async (tx) => {
        [{ pid: holder }] = await tx`SELECT pg_backend_pid() AS pid`;
        await tx`DELETE FROM member WHERE id = ${OWNER_ROW}`;
        // Runs the check now, while the other Owner is still there.
        await tx`SET CONSTRAINTS member_org_keeps_owner IMMEDIATE`;
        checked.resolve();
        await commit.promise;
      });
      try {
        await Promise.race([checked.promise, first]);
        const second = outcome(
          otherClient.begin(async (tx) => {
            await tx`UPDATE member SET role = 'admin' WHERE id = ${ADMIN_ROW}`;
            await tx`SET CONSTRAINTS member_org_keeps_owner IMMEDIATE`;
          })
        );
        const secondState = track(second);
        // Its check waits for the first to finish, then sees it.
        await untilBlocked(holder);
        expect(secondState.settled()).toBe(false);

        commit.resolve();
        await first;
        expect(await second).toBe(KEEPS_OWNER);
        expect(await roles()).toEqual({ [ADMIN_ROW]: "admin,owner" });
      } finally {
        commit.resolve();
      }
    });

    it.each([
      [
        "a role change",
        (raw: ReturnType<typeof drizzle>) =>
          raw
            .update(member)
            .set({ role: "member" })
            .where(eq(member.id, ADMIN_ROW)),
      ],
      [
        "a removal",
        (raw: ReturnType<typeof drizzle>) =>
          raw.delete(member).where(eq(member.id, ADMIN_ROW)),
      ],
    ])(
      "refuses %s of the new Owner read before the transfer committed",
      async (_label, change) => {
        const transferred = deferred();
        const commit = deferred();
        let holder = 0;
        const transfer = db.transaction(async (tx) => {
          holder = await backendPid(tx);
          const result = await transferOwnership(tx, {
            organizationId: ORG,
            ownerUserId: OWNER,
            newOwnerMemberId: ADMIN_ROW,
          });
          transferred.resolve();
          await commit.promise;
          return result;
        });
        try {
          await Promise.race([transferred.promise, transfer]);
          // better-auth read the row as an Admin; its write waits on the lock.
          const stale = outcome(change(otherDb));
          const staleState = track(stale);
          await untilBlocked(holder);
          expect(staleState.settled()).toBe(false);

          commit.resolve();
          expect((await transfer).success).toBe(true);
          expect(await stale).toBe(KEEPS_OWNER);
          expect(await roles()).toEqual({
            [OWNER_ROW]: "admin",
            [ADMIN_ROW]: "owner",
          });
        } finally {
          commit.resolve();
        }
      }
    );
  });

  describe("an invitation accepted through better-auth", () => {
    async function joinAsBetterAuth(): Promise<void> {
      await mainDb.insert(invitation).values({
        id: INVITE,
        organizationId: ORG,
        email: `${JOINER}@keeps-owner.test`,
        role: "member",
        status: "accepted",
        expiresAt: new Date(Date.now() + 86_400_000),
        inviterId: OWNER,
      });
      await addMember(JOINER_ROW, JOINER, "member");
      const now = new Date();
      await mainDb.insert(sessions).values({
        id: SESSION,
        token: SESSION,
        userId: JOINER,
        activeOrganizationId: ORG,
        expiresAt: new Date(Date.now() + 86_400_000),
        createdAt: now,
        updatedAt: now,
      });
    }

    const guard = (): Promise<boolean> =>
      keepJoinIfOwnerActive({
        organizationId: ORG,
        memberId: JOINER_ROW,
        userId: JOINER,
        invitationId: INVITE,
      });

    async function joinState() {
      const [invite] = await mainDb
        .select({ status: invitation.status })
        .from(invitation)
        .where(eq(invitation.id, INVITE));
      const [session] = await mainDb
        .select({ org: sessions.activeOrganizationId })
        .from(sessions)
        .where(eq(sessions.id, SESSION));
      return {
        joined: JOINER_ROW in (await roles()),
        invitation: invite?.status,
        activeOrg: session?.org ?? null,
      };
    }

    it("keeps the join while the Owner is active", async () => {
      await joinAsBetterAuth();

      expect(await guard()).toBe(true);
      expect(await joinState()).toEqual({
        joined: true,
        invitation: "accepted",
        activeOrg: ORG,
      });
    });

    it("keeps the join when the Owner deactivation it waited for rolls back", async () => {
      await mainDb.delete(member).where(eq(member.id, ADMIN_ROW));
      const checked = deferred();
      const abort = deferred();
      let holder = 0;
      const deactivation = otherDb.transaction(async (raw) => {
        holder = await backendPid(raw);
        await ownedOrgsBlockingDeactivation(raw as unknown as Tx, OWNER);
        await raw
          .update(users)
          .set({ deactivatedAt: new Date() })
          .where(eq(users.id, OWNER));
        checked.resolve();
        await abort.promise;
        throw new Error("rolled back");
      });
      try {
        await Promise.race([checked.promise, deactivation]);
        await joinAsBetterAuth();

        const kept = guard();
        const keptState = track(kept);
        await untilBlocked(holder);
        expect(keptState.settled()).toBe(false);

        abort.resolve();
        await expect(deactivation).rejects.toThrow("rolled back");
        expect(await kept).toBe(true);
        expect(await joinState()).toEqual({
          joined: true,
          invitation: "accepted",
          activeOrg: ORG,
        });
      } finally {
        abort.resolve();
      }
    });

    it("waits for an Owner deactivation in progress, then undoes the join", async () => {
      // The Owner is alone, so their deactivation is allowed.
      await mainDb.delete(member).where(eq(member.id, ADMIN_ROW));
      const checked = deferred();
      const commit = deferred();
      // It counted the members before the join landed.
      let holder = 0;
      const deactivation = otherDb.transaction(async (raw) => {
        holder = await backendPid(raw);
        const blockers = await ownedOrgsBlockingDeactivation(
          raw as unknown as Tx,
          OWNER
        );
        await raw
          .update(users)
          .set({ deactivatedAt: new Date() })
          .where(eq(users.id, OWNER));
        checked.resolve();
        await commit.promise;
        return blockers;
      });
      try {
        await Promise.race([checked.promise, deactivation]);
        await joinAsBetterAuth();

        const kept = guard();
        const keptState = track(kept);
        await untilBlocked(holder);
        // Held on the Owner's member row until the deactivation ends.
        expect(keptState.settled()).toBe(false);

        commit.resolve();
        expect((await deactivation).blocking).toEqual([]);
        expect(await kept).toBe(false);
        expect(await joinState()).toEqual({
          joined: false,
          // As deactivation leaves the organization's other invitations.
          invitation: "canceled",
          activeOrg: null,
        });
      } finally {
        commit.resolve();
      }
    });
  });

  describe("locking the Owner rows", () => {
    it("follows a transfer that commits while it waits to the new Owner", async () => {
      const transferred = deferred();
      const commit = deferred();
      const release = deferred();
      const locked = deferred();
      let holder = 0;
      const transfer = db.transaction(async (tx) => {
        holder = await backendPid(tx);
        await transferOwnership(tx, {
          organizationId: ORG,
          ownerUserId: OWNER,
          newOwnerMemberId: ADMIN_ROW,
        });
        transferred.resolve();
        await commit.promise;
      });
      const guard = otherDb.transaction(async (raw) => {
        await transferred.promise;
        await lockOwnerRows(raw as unknown as Tx, ORG);
        locked.resolve();
        await release.promise;
      });
      try {
        await Promise.race([transferred.promise, transfer]);
        await untilBlocked(holder);
        commit.resolve();
        await transfer;
        await locked.promise;

        // The new Owner's row is held, so their deactivation would wait.
        const takeNewOwner = outcome(
          mainClient`SELECT id FROM member WHERE id = ${ADMIN_ROW} FOR UPDATE NOWAIT`
        );
        expect(await takeNewOwner).toBe("55P03");
      } finally {
        commit.resolve();
        release.resolve();
        await guard;
      }
    });
  });

  describe("cancelling an Owner's invitations on deactivation", () => {
    it("leaves them open while another active Owner keeps the organization", async () => {
      // One plain "owner" per organization: a second is a stored role list.
      await addMember(JOINER_ROW, JOINER, "admin,owner");
      await mainDb.insert(invitation).values({
        id: INVITE,
        organizationId: ORG,
        email: `${PREFIX}new@keeps-owner.test`,
        role: "member",
        status: "pending",
        expiresAt: new Date(Date.now() + 86_400_000),
        inviterId: OWNER,
      });
      const status = async (): Promise<string> => {
        const [row] = await mainDb
          .select({ status: invitation.status })
          .from(invitation)
          .where(eq(invitation.id, INVITE));
        return row.status;
      };

      const kept = await db.transaction((tx) =>
        cancelOwnedOrgInvitations(tx, OWNER)
      );
      expect(kept).toEqual([]);
      expect(await status()).toBe("pending");

      // The other Owner deactivated: now nobody keeps it.
      await mainDb
        .update(users)
        .set({ deactivatedAt: new Date() })
        .where(eq(users.id, JOINER));
      try {
        const cancelled = await db.transaction((tx) =>
          cancelOwnedOrgInvitations(tx, OWNER)
        );
        expect(cancelled.map((row) => row.id)).toEqual([INVITE]);
        expect(await status()).toBe("canceled");
      } finally {
        await mainDb
          .update(users)
          .set({ deactivatedAt: null })
          .where(eq(users.id, JOINER));
      }
    });
  });

  describe("a staff deactivation racing another", () => {
    it("waits for the one holding the Owner's rows, then answers 409 and keeps the invitations", async () => {
      const secret = "kha_keeps_owner_test";
      vi.stubEnv("KH_ADMIN_SECRET", secret);
      await mainDb.insert(invitation).values({
        id: INVITE,
        organizationId: ORG,
        email: `${PREFIX}new@keeps-owner.test`,
        role: "member",
        status: "pending",
        expiresAt: new Date(Date.now() + 86_400_000),
        inviterId: OWNER,
      });
      const locked = deferred();
      const commit = deferred();
      let holder = 0;
      // The first deactivation, as the routes take it: member rows, then users.
      const first = otherDb.transaction(async (raw) => {
        holder = await backendPid(raw);
        await raw
          .select({ id: member.id })
          .from(member)
          .where(eq(member.userId, OWNER))
          .orderBy(member.id)
          .for("update");
        await raw
          .update(users)
          .set({ deactivatedAt: new Date() })
          .where(and(eq(users.id, OWNER), isNull(users.deactivatedAt)));
        locked.resolve();
        await commit.promise;
      });
      try {
        await Promise.race([locked.promise, first]);
        const second = staffDeactivate(
          new Request("http://localhost/api/admin/users/x/deactivate", {
            method: "POST",
            headers: { Authorization: `Bearer ${secret}` },
            body: JSON.stringify({ notifyUser: false }),
          }),
          { params: Promise.resolve({ userId: OWNER }) }
        );
        await untilBlocked(holder);

        commit.resolve();
        await first;
        expect((await second).status).toBe(409);
        // Its cancels rolled back with it.
        const [invite] = await mainDb
          .select({ status: invitation.status })
          .from(invitation)
          .where(eq(invitation.id, INVITE));
        expect(invite.status).toBe("pending");
      } finally {
        commit.resolve();
        vi.unstubAllEnvs();
      }
    });
  });

  describe("a wallet invitation accept", () => {
    it("waits for a staff deactivation of the Owner, then finds the invitation cancelled", async () => {
      await mainDb.delete(member).where(eq(member.id, ADMIN_ROW));
      await mainDb.insert(invitation).values({
        id: INVITE,
        organizationId: ORG,
        email: `${JOINER}@keeps-owner.test`,
        role: "member",
        status: "pending",
        expiresAt: new Date(Date.now() + 86_400_000),
        inviterId: OWNER,
      });
      const locked = deferred();
      const commit = deferred();
      let holder = 0;
      // What the staff route does: lock the member rows and cancel the owned
      // orgs' invitations, then deactivate only if not already.
      const deactivation = otherDb.transaction(async (raw) => {
        holder = await backendPid(raw);
        await cancelOwnedOrgInvitations(raw as unknown as Tx, OWNER);
        await raw
          .update(users)
          .set({ deactivatedAt: new Date() })
          .where(and(eq(users.id, OWNER), isNull(users.deactivatedAt)));
        locked.resolve();
        await commit.promise;
      });
      try {
        await Promise.race([locked.promise, deactivation]);
        const accept = db
          .transaction(async (tx) => {
            await joinByInvitation(tx, {
              invitationId: INVITE,
              organizationId: ORG,
              userId: JOINER,
              role: "member",
            });
            return "joined";
          })
          .catch((error: unknown) =>
            error instanceof InvitationClosed ? error.reason : "error"
          );
        const acceptState = track(accept);
        await untilBlocked(holder);
        expect(acceptState.settled()).toBe(false);

        commit.resolve();
        await deactivation;
        expect(await accept).toBe("not_pending");
        const [invite] = await mainDb
          .select({ status: invitation.status })
          .from(invitation)
          .where(eq(invitation.id, INVITE));
        expect(invite.status).toBe("canceled");
        const joined = await mainDb
          .select({ id: member.id })
          .from(member)
          .where(eq(member.userId, JOINER));
        expect(joined).toEqual([]);
      } finally {
        commit.resolve();
      }
    });
  });
});
