import "dotenv/config";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
// tests/setup.ts globally mocks @/lib/db; the engine's writer needs the real one.
vi.unmock("@/lib/db");

import {
  claimPendingForExecution,
  claimPhantomForExecution,
  type DbSchema,
  initializeExecutionProgress,
  updateExecutionStatus,
} from "@/keeperhub-executor/lib/db-helpers";
import {
  organization,
  users,
  workflowExecutions,
  workflowSchedules,
  workflows,
} from "@/lib/db/schema";
import { updateCurrentStep } from "@/lib/workflow/executor/logging";
import { newRunSourceAt, type RunStart } from "@/lib/workflow/run-times";
import { assertTestDatabase } from "../utils/assert-test-database";

const DATABASE_URL = process.env.DATABASE_URL ?? "";
const PREFIX = "test_run_times_";
const STANDARD: RunStart = { type: "standard", fallbackReason: "none_free" };
const HASH = "hash";

type NewRun = Partial<typeof workflowExecutions.$inferInsert>;

describe("run times on workflow_executions", () => {
  let client: ReturnType<typeof postgres>;
  let db: ReturnType<typeof drizzle<DbSchema>>;
  const ownerId = `${PREFIX}user`;
  const orgId = `${PREFIX}org`;
  const workflowId = `${PREFIX}wf`;

  async function cleanup(): Promise<void> {
    await client`DELETE FROM workflow_executions WHERE workflow_id = ${workflowId}`;
    await client`DELETE FROM workflows WHERE id = ${workflowId}`;
    await client`DELETE FROM organization WHERE id = ${orgId}`;
    await client`DELETE FROM users WHERE id = ${ownerId}`;
  }

  beforeAll(async () => {
    assertTestDatabase(DATABASE_URL);
    client = postgres(DATABASE_URL, { max: 2 });
    db = drizzle(client, {
      schema: { workflows, workflowExecutions, workflowSchedules },
    });
    await cleanup();
    await db.insert(users).values({
      id: ownerId,
      email: `${ownerId}@run-times.test`,
      emailVerified: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db
      .insert(organization)
      .values({ id: orgId, name: orgId, slug: orgId, createdAt: new Date() });
    await db.insert(workflows).values({
      id: workflowId,
      name: workflowId,
      userId: ownerId,
      organizationId: orgId,
      nodes: [],
      edges: [],
    });
  });

  afterAll(async () => {
    await cleanup();
    await client.end();
  });

  async function seed(values: NewRun): Promise<string> {
    const [row] = await db
      .insert(workflowExecutions)
      .values({ workflowId, userId: ownerId, status: "phantom", ...values })
      .returning({ id: workflowExecutions.id });
    return row.id;
  }

  async function read(id: string) {
    const [row] = await db
      .select()
      .from(workflowExecutions)
      .where(eq(workflowExecutions.id, id));
    return row;
  }

  const claimPhantom = (id: string, sourceAt: Date | null) =>
    claimPhantomForExecution(db, id, {}, HASH, {
      claim: { sourceAt, receivedAt: Date.now() - 3000 },
      lowLatencySetting: true,
    });

  const startEngine = (id: string, startedAt = Date.now()) =>
    updateCurrentStep({
      executionId: id,
      currentNodeId: "trigger",
      currentNodeName: "Trigger",
      engineStartedAt: startedAt,
    });

  const secondsAgo = (time: Date | null): number =>
    time ? (Date.now() - time.getTime()) / 1000 : Number.NaN;

  it("records a whole run: caused, picked up, started", async () => {
    const id = await seed({});
    const sourceAt = new Date(Date.now() - 10_000);
    expect(await claimPhantom(id, sourceAt)).toBe("claimed");
    await updateExecutionStatus(db, id, "running", undefined, STANDARD);
    const started = (await read(id)).executionStartedAt;
    await initializeExecutionProgress(db, id, [], []);
    await startEngine(id, Date.now() - 1000);

    const row = await read(id);
    expect(row.sourceAt).toEqual(sourceAt);
    expect(secondsAgo(row.pickedUpAt)).toBeCloseTo(3, 0);
    expect(secondsAgo(row.executionStartedAt)).toBeCloseTo(0, 0);
    // The trigger step keeps the runner's start: rewriting it would not be HOT.
    expect(row.executionStartedAt).toEqual(started);
    expect(row).toMatchObject({
      startType: "standard",
      startFallbackReason: "none_free",
      lowLatencySetting: true,
    });
  });

  it("keeps the source time the dispatcher sent, and caps one later than the run", async () => {
    const known = new Date(Date.now() - 20_000);
    const kept = await seed({ sourceAt: known });
    await claimPhantom(kept, new Date());
    expect((await read(kept)).sourceAt).toEqual(known);

    const capped = await seed({});
    await claimPhantom(capped, new Date(Date.now() + 30_000));
    const row = await read(capped);
    expect(row.sourceAt).toEqual(row.startedAt);
  });

  it("caps the source time of a row inserted without a dispatcher", async () => {
    const [row] = await db
      .insert(workflowExecutions)
      .values({
        workflowId,
        userId: ownerId,
        status: "pending",
        sourceAt: newRunSourceAt(new Date(Date.now() + 30_000)),
      })
      .returning();
    expect(row.sourceAt?.getTime()).toBeLessThanOrEqual(
      row.startedAt.getTime()
    );
  });

  it("claims once: a second delivery changes nothing", async () => {
    const id = await seed({});
    await claimPhantom(id, null);
    const before = await read(id);
    expect(await claimPhantom(id, new Date())).toBe("already_advanced");
    expect(await read(id)).toEqual(before);
  });

  const reaped: NewRun = {
    status: "system_error",
    errorCode: "P-0001",
    error: "timed out",
    errorType: "system",
    errorCategory: "infrastructure",
    duration: "900000",
    completedAt: new Date(),
    executionStartedAt: new Date(Date.now() - 60_000),
    startType: "standard",
    startFallbackReason: "none_free",
  };
  const cleared = {
    executionStartedAt: null,
    startType: null,
    startFallbackReason: null,
    duration: null,
    errorType: null,
    errorCategory: null,
    completedAt: null,
  };

  it.each([
    ["on", { sourceAt: null, receivedAt: Date.now() }],
    ["off", null],
  ])(
    "clears what a timed-out attempt left when it is claimed again (switch %s)",
    async (_label, claim) => {
      const manual = await seed({ ...reaped, pickedUpAt: new Date(0) });
      expect(await claimPendingForExecution(db, manual, claim)).toBe("claimed");
      const phantom = await seed({ ...reaped, errorCode: "P-0005" });
      expect(
        await claimPhantomForExecution(db, phantom, {}, HASH, {
          claim,
          lowLatencySetting: null,
        })
      ).toBe("claimed");

      for (const id of [manual, phantom]) {
        const row = await read(id);
        expect(row).toMatchObject(cleared);
        expect(row.pickedUpAt === null).toBe(claim === null);
        expect(row.pickedUpAt?.getTime()).not.toBe(0);
      }
    }
  );

  it("keeps the first engine start", async () => {
    const id = await seed({ status: "running", startType: "standard" });
    await startEngine(id, Date.now() - 5000);
    const first = (await read(id)).executionStartedAt;
    await startEngine(id);
    expect((await read(id)).executionStartedAt).toEqual(first);
  });

  it.each([
    ["pending", true],
    ["running", true],
    ["system_error", true],
    ["success", false],
    ["error", false],
    ["cancelled", false],
  ] as const)("on a %s run, stamps the start: %s", async (status, stamped) => {
    const id = await seed({ status, startType: "standard" });
    await startEngine(id);
    expect((await read(id)).executionStartedAt !== null).toBe(stamped);
  });

  it("records no start for a run without a start type (switch off)", async () => {
    const id = await seed({ status: "running" });
    await updateExecutionStatus(db, id, "running", undefined, null);
    await initializeExecutionProgress(db, id, [], []);
    await startEngine(id);
    const row = await read(id);
    expect(row).toMatchObject({ executionStartedAt: null, startType: null });
    expect(row.currentNodeId).toBe("trigger");
  });
});
