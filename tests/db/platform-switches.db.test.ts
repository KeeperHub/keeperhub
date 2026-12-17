// The platform_switches table on a real Postgres: it takes the three switch names and
// refuses any other, so an operator's typo fails instead of silently doing nothing.

import "dotenv/config";
import { inArray } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
// tests/setup.ts globally stubs @/lib/db. The whole point here is the SQL.
vi.unmock("@/lib/db");

const { db } = await import("@/lib/db");
const { platformSwitches } = await import("@/lib/db/schema");
const { PLATFORM_SWITCH_NAMES } = await import(
  "@/lib/db/schema-platform-switches"
);
const { isSwitchedOff, PLATFORM_SWITCHES, resetPlatformSwitchCache } =
  await import("@/lib/platform-switches");

const NAMES = [...PLATFORM_SWITCHES];

async function clear(): Promise<void> {
  await db
    .delete(platformSwitches)
    .where(inArray(platformSwitches.name, NAMES));
}

beforeEach(async () => {
  await clear();
  resetPlatformSwitchCache();
});

afterAll(clear);

describe("platform_switches", () => {
  it("names the same switches as the app reads", () => {
    expect(PLATFORM_SWITCH_NAMES).toEqual(PLATFORM_SWITCHES);
  });

  it("takes each switch name, and the app reads it off", async () => {
    await db
      .insert(platformSwitches)
      .values(NAMES.map((name) => ({ name, off: true, note: "test" })));
    for (const name of PLATFORM_SWITCHES) {
      expect(await isSwitchedOff(name), name).toBe(true);
    }
  });

  it("refuses any other name", async () => {
    for (const name of ["bundle-send", "Bundle_send", "bundle_send ", ""]) {
      await expect(
        db.insert(platformSwitches).values({ name, off: true }),
        JSON.stringify(name)
      ).rejects.toThrow();
    }
    const rows = await db.select().from(platformSwitches);
    expect(rows).toEqual([]);
  });
});
