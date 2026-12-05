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
import { InvitationClosed, joinByInvitation } from "@/lib/org/claim-invitation";
import { ownedOrgsBlockingDeactivation } from "@/lib/org/owned-orgs";

const SKIP =
  !process.env.DATABASE_URL || process.env.SKIP_INFRA_TESTS === "true";
const DATABASE_URL = process.env.DATABASE_URL ?? "";
// Per run, so a run's own cleanup touches only its rows; setup also clears
// rows a killed run left behind (DB tests run one file at a time).
const BASE = "test_race_deact_";
const PREFIX = `${BASE}${Date.now().toString(36)}_`;

const ORG = `${PREFIX}org`;
const OWNER = `${PREFIX}owner`;
const WALLET = `${PREFIX}wallet`;
const INVITE = `${PREFIX}invite`;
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

  async function cleanup(prefix = PREFIX): Promise<void> {
    await deactClient`DELETE FROM invitation WHERE organization_id LIKE ${`${prefix}%`}`;
    await deactClient`DELETE FROM member WHERE organization_id LIKE ${`${prefix}%`}`;
    await deactClient`DELETE FROM organization WHERE id LIKE ${`${prefix}%`}`;
    await deactClient`DELETE FROM users WHERE id LIKE ${`${prefix}%`}`;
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
    await cleanup(BASE);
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
    await deactClient.end({ timeout: 5 });
    await acceptClient.end({ timeout: 5 });
  });

  // The wallet-accept route's join, on its own connection; it stays open
  // after the insert until `commit` resolves.
  function runAccept(
    joined: Deferred,
    commit: Promise<void>
  ): Promise<"joined" | "not_pending" | "no_active_owner"> {
    return acceptDb
      .transaction(async (raw) => {
        await joinByInvitation(raw as unknown as Tx, {
          invitationId: INVITE,
          organizationId: ORG,
          userId: WALLET,
          role: "admin",
        });
        joined.resolve();
        await commit;
        return "joined" as const;
      })
      .catch((error: unknown) => {
        if (error instanceof InvitationClosed) {
          return error.reason;
        }
        throw error;
      });
  }

  it("deactivation first: the accept waits, then finds the invitation canceled", async () => {
    const checked = deferred();
    const finish = deferred();
    const deactivation = deactDb.transaction(async (raw) => {
      const blockers = await ownedOrgsBlockingDeactivation(
        raw as unknown as Tx,
        OWNER
      );
      checked.resolve();
      await finish.promise;
      return blockers;
    });
    try {
      // A failing check reports its error, not a timeout.
      await Promise.race([checked.promise, deactivation]);
      const accept = runAccept(deferred(), Promise.resolve());
      const acceptState = track(accept);
      await wait(BLOCK_WAIT_MS);
      // The claim is held on the canceled invitation's row lock.
      expect(acceptState.settled()).toBe(false);

      finish.resolve();
      expect(await deactivation).toEqual({
        blocking: [],
        cancelled: [
          {
            id: INVITE,
            organizationId: ORG,
            email: `${WALLET}@race.test`,
            role: "admin",
          },
        ],
      });
      expect(await accept).toBe("not_pending");
      expect(await statusOfInvite()).toBe("canceled");
      expect(await inviteeJoined()).toBe(false);
    } finally {
      // A failed check must not leave a transaction holding locks.
      finish.resolve();
    }
  });

  it("accept first: the deactivation waits, then sees the new member and is refused", async () => {
    const joined = deferred();
    const commitAccept = deferred();
    try {
      const accept = runAccept(joined, commitAccept.promise);
      // A refused accept settles first and names its reason here.
      expect(
        await Promise.race([joined.promise.then(() => "joined"), accept])
      ).toBe("joined");

      const deactivation = deactDb.transaction((raw) =>
        ownedOrgsBlockingDeactivation(raw as unknown as Tx, OWNER)
      );
      const deactivationState = track(deactivation);
      await wait(BLOCK_WAIT_MS);
      // The invitation cancel is held until the accept commits.
      expect(deactivationState.settled()).toBe(false);

      commitAccept.resolve();
      expect(await accept).toBe("joined");
      // The accept took the invitation, so none is left to cancel.
      expect(await deactivation).toEqual({
        blocking: [{ id: ORG, name: "Race Org", hasAdmin: true }],
        cancelled: [],
      });
      expect(await statusOfInvite()).toBe("accepted");
      expect(await inviteeJoined()).toBe(true);
    } finally {
      commitAccept.resolve();
    }
  });
});
