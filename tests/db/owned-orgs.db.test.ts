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

import { db } from "@/lib/db";
import { member, organization, users } from "@/lib/db/schema";
import { ownedOrgsWithOthers } from "@/lib/org/owned-orgs";

const SKIP =
  !process.env.DATABASE_URL || process.env.SKIP_INFRA_TESTS === "true";
const DATABASE_URL = process.env.DATABASE_URL ?? "";
const PREFIX = "test_owned_orgs_";

const SHARED = `${PREFIX}shared`;
const SOLO = `${PREFIX}solo`;
const ME = `${PREFIX}me`;
const OTHER = `${PREFIX}other`;

describe.skipIf(SKIP)("ownedOrgsWithOthers (db-backed)", () => {
  let queryClient: ReturnType<typeof postgres>;
  let seedDb: ReturnType<typeof drizzle>;

  async function cleanup(): Promise<void> {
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
      [ME, OTHER].map((id) => ({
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
    ]);
  });

  beforeEach(async () => {
    await queryClient`DELETE FROM member WHERE organization_id LIKE ${`${PREFIX}%`}`;
  });

  afterAll(async () => {
    await cleanup();
    await queryClient.end();
  });

  it("names an owned organization someone else is in", async () => {
    await join(SHARED, ME, "owner");
    await join(SHARED, OTHER, "viewer");

    expect(await ownedOrgsWithOthers(db, ME)).toEqual([
      { id: SHARED, name: "Shared Org" },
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
      { id: SHARED, name: "Shared Org" },
    ]);
  });

  it("works locked inside a transaction", async () => {
    await join(SHARED, ME, "owner");
    await join(SHARED, OTHER, "admin");
    await join(SOLO, ME, "owner");

    const found = await db.transaction((tx) =>
      ownedOrgsWithOthers(tx, ME, true)
    );

    expect(found).toEqual([{ id: SHARED, name: "Shared Org" }]);
  });
});
