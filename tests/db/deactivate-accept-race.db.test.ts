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

// tests/setup.ts mocks @/lib/db; this suite needs the real database.
vi.unmock("@/lib/db");

import { eq } from "drizzle-orm";
import { invitation, member, organization, users } from "@/lib/db/schema";
import type { Tx } from "@/lib/db/tx";
import { hasActiveOwner } from "@/lib/org/active-owner";
import { claimPendingInvitation } from "@/lib/org/claim-invitation";
import {
  cancelOwnedOrgInvitations,
  ownedOrgsWithOthers,
} from "@/lib/org/owned-orgs";

const SKIP =
  !process.env.DATABASE_URL || process.env.SKIP_INFRA_TESTS === "true";
const DATABASE_URL = process.env.DATABASE_URL ?? "";
const PREFIX = "test_race_deact_";

const ORG = `${PREFIX}org`;
const OWNER = `${PREFIX}owner`;
const WALLET = `${PREFIX}wallet`;
const INVITE = `${PREFIX}invite`;
const INVITEE_MEMBER = `${PREFIX}wallet_member`;
const BLOCK_WAIT_MS = 300;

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

describe.skipIf(SKIP)("deactivation racing a wallet accept (db-backed)", () => {
  let deactClient: ReturnType<typeof postgres>;
  let acceptClient: ReturnType<typeof postgres>;
  let deactDb: ReturnType<typeof drizzle>;
  let acceptDb: ReturnType<typeof drizzle>;

  async function cleanup(): Promise<void> {
    await deactClient`DELETE FROM invitation WHERE organization_id LIKE ${`${PREFIX}%`}`;
    await deactClient`DELETE FROM member WHERE organization_id LIKE ${`${PREFIX}%`}`;
    await deactClient`DELETE FROM organization WHERE id LIKE ${`${PREFIX}%`}`;
    await deactClient`DELETE FROM users WHERE id LIKE ${`${PREFIX}%`}`;
  }

  async function statusOfInvite(): Promise<string | undefined> {
    const [row] = await deactDb
      .select({ status: invitation.status })
      .from(invitation)
      .where(eq(invitation.id, INVITE));
    return row?.status;
  }

  async function inviteeJoined(): Promise<boolean> {
    const rows = await deactDb
      .select({ id: member.id })
      .from(member)
      .where(eq(member.userId, WALLET));
    return rows.length > 0;
  }

  beforeAll(async () => {
    deactClient = postgres(DATABASE_URL);
    acceptClient = postgres(DATABASE_URL);
    deactDb = drizzle(deactClient);
    acceptDb = drizzle(acceptClient);
    await cleanup();
    const now = new Date();
    await deactDb.insert(users).values(
      [OWNER, WALLET].map((id) => ({
        id,
        name: `Name ${id}`,
        email: `${id}@race.test`,
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      }))
    );
    await deactDb
      .insert(organization)
      .values({ id: ORG, name: "Race Org", slug: ORG, createdAt: now });
  });

  beforeEach(async () => {
    await deactClient`DELETE FROM invitation WHERE organization_id LIKE ${`${PREFIX}%`}`;
    await deactClient`DELETE FROM member WHERE organization_id LIKE ${`${PREFIX}%`}`;
    await deactDb.insert(member).values({
      id: `${ORG}_${OWNER}`,
      organizationId: ORG,
      userId: OWNER,
      role: "owner",
      createdAt: new Date(),
    });
    await deactDb.insert(invitation).values({
      id: INVITE,
      organizationId: ORG,
      email: `${WALLET}@race.test`,
      role: "admin",
      status: "pending",
      expiresAt: new Date(Date.now() + 86_400_000),
      inviterId: OWNER,
    });
  });

  afterAll(async () => {
    await cleanup();
    await deactClient.end();
    await acceptClient.end();
  });

  // The wallet-accept route's transaction, on its own connection.
  function runAccept(
    afterClaim: Promise<void> = Promise.resolve()
  ): Promise<{ claimed: boolean; joined: boolean }> {
    return acceptDb.transaction(async (raw) => {
      const tx = raw as unknown as Tx;
      if (!(await claimPendingInvitation(tx, INVITE))) {
        return { claimed: false, joined: false };
      }
      if (!(await hasActiveOwner(tx, ORG))) {
        return { claimed: true, joined: false };
      }
      await tx.insert(member).values({
        id: INVITEE_MEMBER,
        organizationId: ORG,
        userId: WALLET,
        role: "admin",
        createdAt: new Date(),
      });
      await afterClaim;
      return { claimed: true, joined: true };
    });
  }

  it("deactivation first: the accept waits, then finds the invitation canceled", async () => {
    const cancelled = deferred();
    const finish = deferred();
    const deactivation = deactDb.transaction(async (raw) => {
      const tx = raw as unknown as Tx;
      const count = await cancelOwnedOrgInvitations(tx, OWNER);
      cancelled.resolve();
      await finish.promise;
      return { count, blockers: await ownedOrgsWithOthers(tx, OWNER, true) };
    });

    await cancelled.promise;
    const accept = runAccept();
    const acceptState = track(accept);
    await wait(BLOCK_WAIT_MS);
    // The claim is held on the canceled invitation's row lock.
    expect(acceptState.settled()).toBe(false);

    finish.resolve();
    expect(await deactivation).toEqual({ count: 1, blockers: [] });
    expect(await accept).toEqual({ claimed: false, joined: false });
    expect(await statusOfInvite()).toBe("canceled");
    expect(await inviteeJoined()).toBe(false);
  });

  it("accept first: the deactivation waits, then sees the new member and is refused", async () => {
    const commitAccept = deferred();
    const accept = runAccept(commitAccept.promise);
    const acceptState = track(accept);
    // Let the accept claim and insert before the deactivation starts.
    await wait(BLOCK_WAIT_MS);
    expect(acceptState.settled()).toBe(false);

    const cancelDone = deferred();
    const deactivation = deactDb.transaction(async (raw) => {
      const tx = raw as unknown as Tx;
      const count = await cancelOwnedOrgInvitations(tx, OWNER);
      cancelDone.resolve();
      return { count, blockers: await ownedOrgsWithOthers(tx, OWNER, true) };
    });
    const cancelState = track(cancelDone.promise);
    await wait(BLOCK_WAIT_MS);
    // The cancel is held until the accept commits.
    expect(cancelState.settled()).toBe(false);

    commitAccept.resolve();
    expect(await accept).toEqual({ claimed: true, joined: true });
    expect(await deactivation).toEqual({
      count: 0,
      blockers: [{ id: ORG, name: "Race Org" }],
    });
    expect(await statusOfInvite()).toBe("accepted");
    expect(await inviteeJoined()).toBe(true);
  });
});
