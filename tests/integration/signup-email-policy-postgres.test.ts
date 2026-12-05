import { randomUUID } from "node:crypto";
import { inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { sharesRootWithDeactivatedUser } from "@/lib/auth/signup-email-policy";
import { db } from "@/lib/db";
import { users } from "@/lib/db/schema";

vi.unmock("@/lib/db");
vi.mock("server-only", () => ({}));
vi.hoisted(() => {
  if (process.env.SIGNUP_POLICY_TEST_DATABASE_URL) {
    const url = new URL(process.env.SIGNUP_POLICY_TEST_DATABASE_URL);
    if (
      !(
        ["localhost", "127.0.0.1"].includes(url.hostname) &&
        url.pathname.endsWith("_test")
      )
    ) {
      throw new Error(
        "Signup policy integration tests require a local *_test database"
      );
    }
    process.env.DATABASE_URL = process.env.SIGNUP_POLICY_TEST_DATABASE_URL;
  }
});

describe.skipIf(!process.env.SIGNUP_POLICY_TEST_DATABASE_URL)(
  "sharesRootWithDeactivatedUser (real Postgres)",
  () => {
    const tag = randomUUID().slice(0, 8);
    const domain = `policy-${tag}.example`;
    const ids = [`sp-${tag}-1`, `sp-${tag}-2`, `sp-${tag}-3`];

    beforeAll(async () => {
      const now = new Date();
      await db.insert(users).values([
        {
          id: ids[0],
          email: `Banned+one@${domain}`,
          createdAt: now,
          updatedAt: now,
          deactivatedAt: now,
        },
        {
          id: ids[1],
          email: `active@${domain}`,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: ids[2],
          email: `under_score@${domain}`,
          createdAt: now,
          updatedAt: now,
          deactivatedAt: now,
        },
      ]);
    });

    afterAll(async () => {
      await db.delete(users).where(inArray(users.id, ids));
    });

    it("matches the root and other aliases of a deactivated alias", async () => {
      expect(await sharesRootWithDeactivatedUser(`banned@${domain}`)).toBe(
        true
      );
      expect(await sharesRootWithDeactivatedUser(`BANNED+two@${domain}`)).toBe(
        true
      );
    });

    it("does not match active accounts, other roots or other domains", async () => {
      expect(await sharesRootWithDeactivatedUser(`active+x@${domain}`)).toBe(
        false
      );
      expect(await sharesRootWithDeactivatedUser(`bannedx@${domain}`)).toBe(
        false
      );
      expect(
        await sharesRootWithDeactivatedUser(`banned+x@other-${domain}`)
      ).toBe(false);
    });

    it("treats LIKE wildcards in the local part literally", async () => {
      expect(
        await sharesRootWithDeactivatedUser(`under_score+x@${domain}`)
      ).toBe(true);
      expect(
        await sharesRootWithDeactivatedUser(`underXscore+x@${domain}`)
      ).toBe(false);
    });
  }
);
