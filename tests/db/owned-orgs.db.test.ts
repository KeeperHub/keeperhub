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
import { db } from "@/lib/db";
import { invitation, member, organization, users } from "@/lib/db/schema";
import { hasActiveOwner } from "@/lib/org/active-owner";
import { claimPendingInvitation } from "@/lib/org/claim-invitation";
import {
  cancelOwnedOrgInvitations,
  ownedOrgsWithOthers,
} from "@/lib/org/owned-orgs";

const SKIP =
  !process.env.DATABASE_URL || process.env.SKIP_INFRA_TESTS === "true";
const DATABASE_URL = process.env.DATABASE_URL ?? "";
const PREFIX = "test_owned_orgs_";

const SHARED = `${PREFIX}shared`;
const SOLO = `${PREFIX}solo`;
const SHARED_2 = `${PREFIX}shared2`;
const ME = `${PREFIX}me`;
const OTHER = `${PREFIX}other`;
const THIRD = `${PREFIX}third`;

describe.skipIf(SKIP)("ownedOrgsWithOthers (db-backed)", () => {
  let queryClient: ReturnType<typeof postgres>;
  let seedDb: ReturnType<typeof drizzle>;

  async function cleanup(): Promise<void> {
    await queryClient`DELETE FROM invitation WHERE organization_id LIKE ${`${PREFIX}%`}`;
    await queryClient`DELETE FROM member WHERE organization_id LIKE ${`${PREFIX}%`}`;
    await queryClient`DELETE FROM organization WHERE id LIKE ${`${PREFIX}%`}`;
    await queryClient`DELETE FROM users WHERE id LIKE ${`${PREFIX}%`}`;
  }

  async function join(org: string, user: string, role: string): Promise<void> {
    await seedDb.insert(member).values({
      id: `${org}_${user}`,
      organizationId: org,
      userId: user,
      role,
      createdAt: new Date(),
    });
  }

  beforeAll(async () => {
    queryClient = postgres(DATABASE_URL);
    seedDb = drizzle(queryClient);
    await cleanup();
    const now = new Date();
    await seedDb.insert(users).values(
      [ME, OTHER, THIRD].map((id) => ({
        id,
        name: `Name ${id}`,
        email: `${id}@owned-orgs.test`,
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      }))
    );
    await seedDb.insert(organization).values([
      { id: SHARED, name: "Shared Org", slug: SHARED, createdAt: now },
      { id: SOLO, name: "Solo Org", slug: SOLO, createdAt: now },
      { id: SHARED_2, name: "Second Org", slug: SHARED_2, createdAt: now },
    ]);
  });

  beforeEach(async () => {
    await queryClient`DELETE FROM invitation WHERE organization_id LIKE ${`${PREFIX}%`}`;
    await queryClient`DELETE FROM member WHERE organization_id LIKE ${`${PREFIX}%`}`;
    await seedDb
      .update(users)
      .set({ deactivatedAt: null })
      .where(eq(users.id, OTHER));
  });

  async function invite(
    org: string,
    id: string,
    status = "pending"
  ): Promise<void> {
    await seedDb.insert(invitation).values({
      id: `${PREFIX}${id}`,
      organizationId: org,
      email: `${id}@owned-orgs.test`,
      role: "admin",
      status,
      expiresAt: new Date(Date.now() + 86_400_000),
      inviterId: ME,
    });
  }

  async function statusOf(id: string): Promise<string | undefined> {
    const [row] = await seedDb
      .select({ status: invitation.status })
      .from(invitation)
      .where(eq(invitation.id, `${PREFIX}${id}`));
    return row?.status;
  }

  afterAll(async () => {
    await cleanup();
    await queryClient.end();
  });

  it("names an owned organization someone else is in", async () => {
    await join(SHARED, ME, "owner");
    await join(SHARED, OTHER, "viewer");

    expect(await ownedOrgsWithOthers(db, ME)).toEqual([
      { id: SHARED, name: "Shared Org", hasAdmin: false },
    ]);
  });

  it("leaves out an organization the user owns alone", async () => {
    await join(SOLO, ME, "owner");

    expect(await ownedOrgsWithOthers(db, ME)).toEqual([]);
  });

  it("leaves out organizations the user is in but does not own", async () => {
    await join(SHARED, ME, "admin");
    await join(SHARED, OTHER, "owner");

    expect(await ownedOrgsWithOthers(db, ME)).toEqual([]);
  });

  it("counts a stored role list that includes owner", async () => {
    await join(SHARED, ME, "admin,owner");
    await join(SHARED, OTHER, "member");

    expect(await ownedOrgsWithOthers(db, ME)).toEqual([
      { id: SHARED, name: "Shared Org", hasAdmin: false },
    ]);
  });

  it("works locked inside a transaction", async () => {
    await join(SHARED, ME, "owner");
    await join(SHARED, OTHER, "admin");
    await join(SOLO, ME, "owner");

    const found = await db.transaction((tx) =>
      ownedOrgsWithOthers(tx, ME, true)
    );

    expect(found).toEqual([{ id: SHARED, name: "Shared Org", hasAdmin: true }]);
  });

  it("leaves out an organization whose only other member is deactivated", async () => {
    await join(SHARED, ME, "owner");
    await join(SHARED, OTHER, "admin");
    await seedDb
      .update(users)
      .set({ deactivatedAt: new Date() })
      .where(eq(users.id, OTHER));

    expect(await ownedOrgsWithOthers(db, ME)).toEqual([]);
  });

  it("counts only an active Admin as one who can take ownership", async () => {
    await join(SHARED, ME, "owner");
    await join(SHARED, OTHER, "admin");
    await join(SHARED, THIRD, "member");
    await seedDb
      .update(users)
      .set({ deactivatedAt: new Date() })
      .where(eq(users.id, OTHER));

    expect(await ownedOrgsWithOthers(db, ME)).toEqual([
      { id: SHARED, name: "Shared Org", hasAdmin: false },
    ]);
  });

  it("tells, per organization, whether an Admin can take ownership", async () => {
    await join(SHARED, ME, "owner");
    await join(SHARED, OTHER, "admin");
    await join(SHARED_2, ME, "owner");
    // A role list is not an Admin the transfer would accept.
    await join(SHARED_2, THIRD, "admin,owner");

    const found = await ownedOrgsWithOthers(db, ME);

    expect(found.sort((a, b) => a.id.localeCompare(b.id))).toEqual([
      { id: SHARED, name: "Shared Org", hasAdmin: true },
      { id: SHARED_2, name: "Second Org", hasAdmin: false },
    ]);
  });

  it("cancels the open invitations of owned organizations only", async () => {
    await join(SOLO, ME, "owner");
    await join(SHARED, ME, "admin");
    await join(SHARED, OTHER, "owner");
    await invite(SOLO, "solo_inv");
    await invite(SHARED, "shared_inv");
    await invite(SOLO, "solo_done", "accepted");

    const cancelled = await db.transaction((tx) =>
      cancelOwnedOrgInvitations(tx, ME)
    );

    expect(cancelled).toEqual([
      {
        id: `${PREFIX}solo_inv`,
        organizationId: SOLO,
        email: "solo_inv@owned-orgs.test",
        role: "admin",
      },
    ]);
    expect(await statusOf("solo_inv")).toBe("canceled");
    expect(await statusOf("shared_inv")).toBe("pending");
    // Only open invitations: an accepted one keeps its status.
    expect(await statusOf("solo_done")).toBe("accepted");
  });

  it("sees an Owner as active until they are deactivated", async () => {
    await join(SHARED, OTHER, "owner");
    await join(SHARED, ME, "admin");

    expect(await hasActiveOwner(db, SHARED)).toBe(true);
    await seedDb
      .update(users)
      .set({ deactivatedAt: new Date() })
      .where(eq(users.id, OTHER));
    expect(await hasActiveOwner(db, SHARED)).toBe(false);
  });

  it("puts the invitations back when the deactivation is refused", async () => {
    await join(SOLO, ME, "owner");
    await invite(SOLO, "solo_back");

    await expect(
      db.transaction(async (tx) => {
        await cancelOwnedOrgInvitations(tx, ME);
        throw new Error("refused");
      })
    ).rejects.toThrow("refused");

    expect(await statusOf("solo_back")).toBe("pending");
  });

  it("claims an invitation only while it is pending and unexpired", async () => {
    await invite(SOLO, "open");
    await invite(SOLO, "closed", "canceled");
    await invite(SOLO, "old");
    await seedDb
      .update(invitation)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(invitation.id, `${PREFIX}old`));

    const claim = (id: string): Promise<boolean> =>
      db.transaction((tx) => claimPendingInvitation(tx, `${PREFIX}${id}`));

    expect(await claim("open")).toBe(true);
    expect(await statusOf("open")).toBe("accepted");
    expect(await claim("open")).toBe(false);
    expect(await claim("closed")).toBe(false);
    expect(await statusOf("closed")).toBe("canceled");
    expect(await claim("old")).toBe(false);
    expect(await statusOf("old")).toBe("pending");
  });
});
