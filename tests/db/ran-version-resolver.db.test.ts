import "dotenv/config";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { db as appDb } from "@/lib/db";
import {
  hashWorkflowDefinition,
  legacyHashWorkflowDefinition,
} from "@/lib/workflow/content-hash";
import { buildRanVersionResolver } from "@/lib/workflow/ran-version";
import {
  organization,
  users,
  workflowHistory,
  workflows,
} from "../../lib/db/schema";
import { assertTestDatabase } from "../utils/assert-test-database";

// tests/setup.ts globally mocks @/lib/db; the resolver needs the real one.
vi.unmock("@/lib/db");

vi.mock("@/lib/workflow/content-hash", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/workflow/content-hash")>();
  return {
    ...actual,
    hashWorkflowDefinition: vi.fn(actual.hashWorkflowDefinition),
  };
});

const DATABASE_URL = process.env.DATABASE_URL ?? "";
const PREFIX = "test_ran_version_";

function nodes(status: string, network: string): Record<string, unknown>[] {
  return [
    {
      id: "a",
      type: "action",
      data: { type: "action", label: "a", status, config: { network } },
    },
  ];
}

describe("buildRanVersionResolver", () => {
  const originalSelect = appDb.select.bind(appDb) as (f: unknown) => unknown;
  let queryClient: ReturnType<typeof postgres>;
  let db: ReturnType<typeof drizzle>;
  const ownerId = `${PREFIX}user`;
  const orgId = `${PREFIX}org`;
  const workflowId = `${PREFIX}wf`;
  const bigWorkflowId = `${PREFIX}wf_big`;
  const revertWorkflowId = `${PREFIX}wf_revert`;
  const v1 = nodes("idle", "1");
  const v2 = nodes("idle", "8453");
  const v3 = nodes("idle", "10");
  const at = (n: number): Date => new Date(Date.UTC(2026, 0, n));

  async function cleanup(): Promise<void> {
    await queryClient`DELETE FROM workflows WHERE id LIKE ${`${PREFIX}%`}`;
    await queryClient`DELETE FROM organization WHERE id LIKE ${`${PREFIX}%`}`;
    await queryClient`DELETE FROM users WHERE id LIKE ${`${PREFIX}%`}`;
  }

  function historyRow(
    id: string,
    version: number,
    definition: Record<string, unknown>[],
    contentHash: string
  ) {
    return {
      workflowId: id,
      organizationId: orgId,
      version,
      authMethod: "session",
      source: "update",
      snapshot: { nodes: definition, edges: [] },
      contentHash,
      createdAt: at(version),
    };
  }

  beforeAll(async () => {
    assertTestDatabase(DATABASE_URL);
    queryClient = postgres(DATABASE_URL, { max: 2 });
    db = drizzle(queryClient);
    await cleanup();
    await db.insert(users).values({
      id: ownerId,
      email: `${ownerId}@ran-version.test`,
      emailVerified: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(organization).values({
      id: orgId,
      name: orgId,
      slug: orgId,
      createdAt: new Date(),
    });
    for (const id of [workflowId, bigWorkflowId, revertWorkflowId]) {
      await db.insert(workflows).values({
        id,
        name: id,
        userId: ownerId,
        organizationId: orgId,
        nodes: [],
        edges: [],
        createdAt: new Date(),
        updatedAt: new Date(),
      });
    }
    // v1 and v2 were written by older code (legacy content_hash), v3 by current code.
    await db
      .insert(workflowHistory)
      .values([
        historyRow(workflowId, 1, v1, legacyHashWorkflowDefinition(v1, [])),
        historyRow(workflowId, 2, v2, legacyHashWorkflowDefinition(v2, [])),
        historyRow(workflowId, 3, v3, hashWorkflowDefinition(v3, [])),
      ]);
    const many = Array.from({ length: 50 }, (_, i) =>
      historyRow(
        bigWorkflowId,
        i + 1,
        nodes("idle", `n${i + 1}`),
        hashWorkflowDefinition(nodes("idle", `n${i + 1}`), [])
      )
    );
    await db.insert(workflowHistory).values(many);
  });

  afterAll(async () => {
    await cleanup();
    await queryClient.end();
  });

  const resolve = async (
    id: string,
    runs: Array<{ hash: string | null; startedAt: Date }>
  ) => {
    const resolver = await buildRanVersionResolver(
      id,
      runs.map((r) => ({
        executedWorkflowHash: r.hash,
        startedAt: r.startedAt,
      }))
    );
    return runs.map((r) => resolver(r.hash, r.startedAt));
  };

  it("resolves runs stamped with the legacy rule and the current rule", async () => {
    expect(
      await resolve(workflowId, [
        { hash: legacyHashWorkflowDefinition(v1, []), startedAt: at(1) },
        { hash: legacyHashWorkflowDefinition(v2, []), startedAt: at(2) },
        { hash: legacyHashWorkflowDefinition(v3, []), startedAt: at(4) },
        { hash: hashWorkflowDefinition(v1, []), startedAt: at(1) },
        { hash: hashWorkflowDefinition(v2, []), startedAt: at(2) },
        { hash: hashWorkflowDefinition(v3, []), startedAt: at(4) },
      ])
    ).toEqual([1, 2, 3, 1, 2, 3]);
  });

  it("resolves no version for a hash that matches nothing or is null", async () => {
    expect(
      await resolve(workflowId, [
        { hash: "deadbeef", startedAt: at(4) },
        { hash: null, startedAt: at(4) },
      ])
    ).toEqual([null, null]);
  });

  it("reads snapshots for at most 3 versions and none in the version lookup", async () => {
    const big = nodes("idle", "n50");
    const selected: string[][] = [];
    const spy = vi.spyOn(appDb, "select");
    spy.mockImplementation(((fields: Record<string, unknown>) => {
      selected.push(Object.keys(fields));
      return originalSelect(fields);
    }) as never);
    vi.mocked(hashWorkflowDefinition).mockClear();
    const result = await resolve(bigWorkflowId, [
      { hash: legacyHashWorkflowDefinition(big, []), startedAt: at(60) },
    ]);
    spy.mockRestore();
    expect(result).toEqual([50]);
    expect(selected).toContainEqual(["version"]);
    const snapshotReads = selected.filter((keys) => keys.includes("nodes"));
    expect(snapshotReads).toHaveLength(1);
    // Every row fetched for snapshots is hashed once under the current rule.
    expect(
      vi.mocked(hashWorkflowDefinition).mock.calls.length
    ).toBeLessThanOrEqual(3);
  });

  it("matches a run that started just before its history row was stamped", async () => {
    const skewed = nodes("idle", "n10");
    const start = new Date(at(10).getTime() - 2000);
    expect(
      await resolve(bigWorkflowId, [
        { hash: legacyHashWorkflowDefinition(skewed, []), startedAt: start },
      ])
    ).toEqual([10]);
  });

  it("picks the newest version at or before the run for a reverted definition", async () => {
    const a = nodes("idle", "a");
    const b = nodes("idle", "b");
    const row = (version: number, definition: typeof a) =>
      historyRow(
        revertWorkflowId,
        version,
        definition,
        hashWorkflowDefinition(definition, [])
      );
    await db.insert(workflowHistory).values([row(1, a), row(2, b), row(3, a)]);
    const legacyA = legacyHashWorkflowDefinition(a, []);
    expect(
      await resolve(revertWorkflowId, [
        { hash: legacyA, startedAt: at(3) },
        { hash: legacyA, startedAt: at(2) },
        { hash: legacyA, startedAt: at(9) },
      ])
    ).toEqual([3, 1, 3]);
  });

  it("uses a constant number of queries for a page of unmatched runs", async () => {
    const runs = Array.from({ length: 20 }, (_, i) => ({
      hash: legacyHashWorkflowDefinition(nodes("idle", `n${i + 21}`), []),
      startedAt: at(i + 21),
    }));
    const spy = vi.spyOn(appDb, "select");
    spy.mockImplementation(((fields: unknown) =>
      originalSelect(fields)) as never);
    const result = await resolve(bigWorkflowId, runs);
    const queries = spy.mock.calls.length;
    spy.mockRestore();
    expect(result).toEqual(runs.map((_, i) => i + 21));
    expect(queries).toBeLessThanOrEqual(4);
  });
});
