import "dotenv/config";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { assertTestDatabase } from "../utils/assert-test-database";

vi.mock("server-only", () => ({}));
// tests/setup.ts globally mocks @/lib/db; the link hook needs the real one.
vi.unmock("@/lib/db");

import { auth } from "@/lib/auth";
import { member, organization, users, workflows } from "@/lib/db/schema";

const DATABASE_URL = process.env.DATABASE_URL ?? "";
const PREFIX = "test_wf_key_link_";

type LinkHook = (data: {
  anonymousUser: { user: { id: string } };
  newUser: { user: { id: string } };
}) => Promise<void>;

function linkHook(): LinkHook {
  const plugin = auth.options.plugins?.find((p) => p.id === "anonymous") as
    | { options?: { onLinkAccount?: LinkHook } }
    | undefined;
  const hook = plugin?.options?.onLinkAccount;
  if (!hook) {
    throw new Error("anonymous onLinkAccount hook not found");
  }
  return hook;
}

describe("account link and workflow keys", () => {
  let queryClient: ReturnType<typeof postgres>;
  let db: ReturnType<typeof drizzle>;
  const anon = `${PREFIX}anon`;
  const real = `${PREFIX}real`;
  const anonOrg = `${PREFIX}org_anon`;
  const realOrg = `${PREFIX}org_real`;

  async function cleanup(): Promise<void> {
    await queryClient`DELETE FROM workflows WHERE id LIKE ${`${PREFIX}%`}`;
    await queryClient`DELETE FROM member WHERE id LIKE ${`${PREFIX}%`}`;
    await queryClient`DELETE FROM organization WHERE id LIKE ${`${PREFIX}%`}`;
    await queryClient`DELETE FROM sessions WHERE id LIKE ${`${PREFIX}%`}`;
    await queryClient`DELETE FROM users WHERE id LIKE ${`${PREFIX}%`}`;
  }

  beforeAll(async () => {
    assertTestDatabase(DATABASE_URL);
    queryClient = postgres(DATABASE_URL, { max: 2 });
    db = drizzle(queryClient);
    await cleanup();
    const now = new Date();
    for (const id of [anon, real]) {
      await db.insert(users).values({
        id,
        email: `${id}@link.test`,
        emailVerified: false,
        createdAt: now,
        updatedAt: now,
      });
    }
    for (const id of [anonOrg, realOrg]) {
      await db
        .insert(organization)
        .values({ id, name: id, slug: id, createdAt: now });
    }
    await db.insert(member).values({
      id: `${PREFIX}member`,
      organizationId: realOrg,
      userId: real,
      role: "owner",
      createdAt: now,
    });
    for (const [id, userId, organizationId] of [
      [`${PREFIX}wf_real`, real, realOrg],
      [`${PREFIX}wf_anon`, anon, anonOrg],
    ] as const) {
      await db.insert(workflows).values({
        id,
        name: id,
        userId,
        organizationId,
        nodes: [],
        edges: [],
        key: "same-key",
      });
    }
  });

  afterAll(async () => {
    await cleanup();
    await queryClient.end();
  });

  it("ends the anonymous user's sessions, and no others", async () => {
    for (const userId of [anon, real]) {
      await queryClient`
        INSERT INTO sessions (id, user_id, token, expires_at, created_at, updated_at)
        VALUES (${`${userId}-s`}, ${userId}, ${`${userId}-token`}, now() + interval '1 hour', now(), now())`;
    }
    // The same user on both sides keeps the session just made.
    await linkHook()({
      anonymousUser: { user: { id: real } },
      newUser: { user: { id: real } },
    });
    await linkHook()({
      anonymousUser: { user: { id: anon } },
      newUser: { user: { id: real } },
    });
    const left = await queryClient`
      SELECT user_id FROM sessions WHERE user_id IN (${anon}, ${real})`;
    expect(left.map((row) => row.user_id)).toEqual([real]);
  });

  it("re-parents a workflow whose key exists in the target org", async () => {
    await linkHook()({
      anonymousUser: { user: { id: anon } },
      newUser: { user: { id: real } },
    });

    const [moved] = await queryClient`
      SELECT organization_id, key FROM workflows WHERE id = ${`${PREFIX}wf_anon`}`;
    expect(moved).toMatchObject({ organization_id: realOrg, key: null });
    const [kept] = await queryClient`
      SELECT key FROM workflows WHERE id = ${`${PREFIX}wf_real`}`;
    expect(kept.key).toBe("same-key");
  });
});
