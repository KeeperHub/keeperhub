import "dotenv/config";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  hashWorkflowDefinition,
  legacyHashWorkflowDefinition,
} from "@/lib/workflow/content-hash";
import {
  organization,
  users,
  workflowHistory,
  workflows,
} from "../../lib/db/schema";
import { assertTestDatabase } from "../utils/assert-test-database";

// tests/setup.ts globally mocks @/lib/db; the resolver needs the real one.
vi.unmock("@/lib/db");

const DATABASE_URL = process.env.DATABASE_URL ?? "";
// Must not start with another file's prefix; their LIKE cleanup would delete these rows mid-run.
const PREFIX = "test_rv_batching_";
const SKEW_MS = 5000;
const CACHE_LIMIT = 1000;

type Def = Record<string, unknown>[];
type Run = { hash: string; startedAt: Date };

function def(tag: string): Def {
  return [
    {
      id: "a",
      type: "action",
      data: { type: "action", label: "a", config: { tag } },
    },
  ];
}

const at = (n: number): Date => new Date(Date.UTC(2026, 0, n));

// Fresh module graph per call so the module-level hash cache starts empty.
async function load() {
  vi.resetModules();
  const { db } = await import("@/lib/db");
  const { buildRanVersionResolver } = await import(
    "@/lib/workflow/ran-version"
  );
  const originalSelect = db.select.bind(db) as (f: unknown) => unknown;
  const spy = vi.spyOn(db, "select");
  const selected: string[][] = [];
  spy.mockImplementation(((fields: Record<string, unknown>) => {
    selected.push(Object.keys(fields));
    return originalSelect(fields);
  }) as never);
  const resolve = async (id: string, runs: Run[]) => {
    const resolver = await buildRanVersionResolver(
      id,
      runs.map((r) => ({
        executedWorkflowHash: r.hash,
        startedAt: r.startedAt,
      }))
    );
    return runs.map((r) => resolver(r.hash, r.startedAt));
  };
  return {
    resolve,
    selected,
    snapshotReads: () => selected.filter((k) => k.includes("nodes")).length,
    restore: () => spy.mockRestore(),
  };
}

describe("ran version batching", () => {
  let queryClient: ReturnType<typeof postgres>;
  let db: ReturnType<typeof drizzle>;
  const ownerId = `${PREFIX}user`;
  const orgId = `${PREFIX}org`;

  async function cleanup(): Promise<void> {
    await queryClient`DELETE FROM workflows WHERE id LIKE ${`${PREFIX}%`}`;
    await queryClient`DELETE FROM organization WHERE id LIKE ${`${PREFIX}%`}`;
    await queryClient`DELETE FROM users WHERE id LIKE ${`${PREFIX}%`}`;
  }

  async function workflow(id: string): Promise<void> {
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

  // contentHash is left stale so runs always take the snapshot path.
  async function history(
    id: string,
    rows: { version: number; definition: Def; createdAt: Date }[],
    storeRealHash = false
  ): Promise<void> {
    for (let i = 0; i < rows.length; i += 200) {
      await db.insert(workflowHistory).values(
        rows.slice(i, i + 200).map((r) => ({
          workflowId: id,
          organizationId: orgId,
          version: r.version,
          authMethod: "session",
          source: "update",
          snapshot: { nodes: r.definition, edges: [] },
          contentHash: storeRealHash
            ? hashWorkflowDefinition(r.definition, [])
            : `stale-${r.version}`,
          createdAt: r.createdAt,
        }))
      );
    }
  }

  const legacy = (d: Def): string => legacyHashWorkflowDefinition(d, []);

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
  });

  afterAll(async () => {
    await cleanup();
    await queryClient.end();
  });

  it("looks at no more than the 3 newest eligible versions per run", async () => {
    const id = `${PREFIX}cap`;
    await workflow(id);
    const defs = [1, 2, 3, 4, 5, 6].map((n) => def(`cap${n}`));
    await history(
      id,
      defs.map((d, i) => ({
        version: i + 1,
        definition: d,
        createdAt: at(i + 1),
      }))
    );
    const t = await load();
    // Run A sees v3, v2, v1; run B sees v6, v5, v4. v3 is B's 4th newest.
    const result = await t.resolve(id, [
      { hash: legacy(defs[0]), startedAt: at(3) },
      { hash: legacy(defs[2]), startedAt: at(6) },
      { hash: legacy(defs[3]), startedAt: at(6) },
    ]);
    t.restore();
    expect(result).toEqual([1, null, 4]);
  });

  it("treats a row stamped exactly at start plus skew as eligible", async () => {
    const id = `${PREFIX}boundary`;
    await workflow(id);
    const early = def("b-early");
    const edge = def("b-edge");
    const late = at(20);
    await history(id, [
      { version: 1, definition: early, createdAt: at(1) },
      {
        version: 2,
        definition: edge,
        createdAt: new Date(late.getTime() + SKEW_MS),
      },
    ]);
    const t = await load();
    const result = await t.resolve(id, [
      { hash: legacy(early), startedAt: at(2) },
      { hash: legacy(edge), startedAt: late },
    ]);
    t.restore();
    expect(result).toEqual([1, 2]);
  });

  it("issues no window or snapshot queries when every run matches a stored hash", async () => {
    const id = `${PREFIX}gate`;
    await workflow(id);
    const a = def("g-a");
    const b = def("g-b");
    await history(
      id,
      [
        { version: 1, definition: a, createdAt: at(1) },
        { version: 2, definition: b, createdAt: at(2) },
      ],
      true
    );
    const t = await load();
    const result = await t.resolve(id, [
      { hash: hashWorkflowDefinition(a, []), startedAt: at(5) },
      { hash: hashWorkflowDefinition(b, []), startedAt: at(5) },
    ]);
    t.restore();
    expect(result).toEqual([1, 2]);
    expect(t.selected).toHaveLength(1);
  });

  it("does not share cached hashes between workflows with the same version number", async () => {
    const one = `${PREFIX}iso_one`;
    const two = `${PREFIX}iso_two`;
    await workflow(one);
    await workflow(two);
    const d1 = def("iso-1");
    const d2 = def("iso-2");
    await history(one, [{ version: 1, definition: d1, createdAt: at(1) }]);
    await history(two, [{ version: 1, definition: d2, createdAt: at(1) }]);
    const t = await load();
    const first = await t.resolve(one, [
      { hash: legacy(d1), startedAt: at(3) },
    ]);
    const second = await t.resolve(two, [
      { hash: legacy(d2), startedAt: at(3) },
      { hash: legacy(d1), startedAt: at(3) },
    ]);
    t.restore();
    expect(first).toEqual([1]);
    expect(second).toEqual([1, null]);
  });

  it("reads no snapshots on a repeat call for the same page", async () => {
    const id = `${PREFIX}hit`;
    await workflow(id);
    const d = def("hit");
    await history(id, [{ version: 1, definition: d, createdAt: at(1) }]);
    const runs = [{ hash: legacy(d), startedAt: at(3) }];
    const t = await load();
    expect(await t.resolve(id, runs)).toEqual([1]);
    expect(t.snapshotReads()).toBe(1);
    expect(await t.resolve(id, runs)).toEqual([1]);
    t.restore();
    expect(t.snapshotReads()).toBe(1);
  });

  // Inserts and hashes over a thousand history rows, so it needs more than the default timeout.
  it("evicts the oldest cached hashes once past the cache limit", async () => {
    const id = `${PREFIX}evict`;
    await workflow(id);
    const total = CACHE_LIMIT + 20;
    const base = Date.UTC(2026, 5, 1);
    const defs = Array.from({ length: total }, (_, i) => def(`ev${i + 1}`));
    const time = (v: number): Date => new Date(base + v * 60_000);
    // Stored newest first so an unordered snapshot read cannot return versions in ascending order.
    await history(
      id,
      defs
        .map((d, i) => ({
          version: i + 1,
          definition: d,
          createdAt: time(i + 1),
        }))
        .reverse()
    );
    const runFor = (v: number): Run => ({
      hash: legacy(defs[v - 1]),
      startedAt: time(v),
    });
    const t = await load();
    for (let from = 1; from <= total; from += 300) {
      const versions = Array.from(
        { length: Math.min(300, total - from + 1) },
        (_, i) => from + i
      );
      await t.resolve(id, versions.map(runFor));
    }
    const before = t.snapshotReads();
    expect(await t.resolve(id, [runFor(total)])).toEqual([total]);
    expect(t.snapshotReads()).toBe(before);
    expect(await t.resolve(id, [runFor(1)])).toEqual([1]);
    t.restore();
    expect(t.snapshotReads()).toBe(before + 1);
  }, 30_000);
});
