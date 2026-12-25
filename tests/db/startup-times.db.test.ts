import "dotenv/config";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
// tests/setup.ts globally mocks @/lib/db; these queries need the real one.
vi.unmock("@/lib/db");

const { auth } = vi.hoisted(() => ({ auth: vi.fn() }));
vi.mock("@/lib/middleware/auth-helpers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/middleware/auth-helpers")>()),
  getDualAuthContext: auth,
}));

import { eq } from "drizzle-orm";
import { GET as listRuns } from "@/app/api/workflows/[workflowId]/executions/route";
import { GET as getLogs } from "@/app/api/workflows/executions/[executionId]/logs/route";
import { GET as getStatus } from "@/app/api/workflows/executions/[executionId]/status/route";
import { getUnifiedRuns } from "@/lib/analytics/queries";
import { db } from "@/lib/db";
import {
  member,
  organization,
  users,
  workflowExecutions,
  workflows,
} from "@/lib/db/schema";
import { directRunTimes, type RunTimes } from "@/lib/workflow/startup-times";
import { assertTestDatabase } from "../utils/assert-test-database";

const ID = "test_startup_times";
const KEYS = Object.keys(directRunTimes(null)) as (keyof RunTimes)[];
const created = new Date(Date.now() - 60_000);
const after = (ms: number) => new Date(created.getTime() + ms);

async function cleanup(): Promise<void> {
  await db
    .delete(workflowExecutions)
    .where(eq(workflowExecutions.workflowId, ID));
  await db.delete(workflows).where(eq(workflows.id, ID));
  await db.delete(member).where(eq(member.id, ID));
  await db.delete(organization).where(eq(organization.id, ID));
  await db.delete(users).where(eq(users.id, ID));
}

beforeAll(async () => {
  assertTestDatabase(process.env.DATABASE_URL ?? "");
  await cleanup();
  const now = new Date();
  await db
    .insert(users)
    .values({ id: ID, email: `${ID}@x.test`, createdAt: now, updatedAt: now });
  await db
    .insert(organization)
    .values({ id: ID, name: ID, slug: ID, createdAt: now });
  await db.insert(member).values({
    id: ID,
    organizationId: ID,
    userId: ID,
    role: "owner",
    createdAt: now,
  });
  await db.insert(workflows).values({
    id: ID,
    name: ID,
    userId: ID,
    organizationId: ID,
    nodes: [],
    edges: [],
  });
  const run = { workflowId: ID, userId: ID, startedAt: created };
  const started = {
    ...run,
    status: "success" as const,
    completedAt: after(9000),
    duration: "2000",
    sourceAt: after(-4000),
    pickedUpAt: after(1000),
    executionStartedAt: after(6000),
    startType: "standard" as const,
    startFallbackReason: "org_limited" as const,
    lowLatencySetting: true,
  };
  await db.insert(workflowExecutions).values([
    {
      ...started,
      id: `${ID}_block`,
      triggerSource: "block",
      input: { triggerType: "block", blockNumber: 123, missedSlot: false },
    },
    {
      ...run,
      id: `${ID}_missed`,
      status: "phantom",
      triggerSource: "block",
      lowLatencySetting: false,
      input: { blockNumber: 122, missedSlot: true },
    },
    {
      ...run,
      id: `${ID}_solana`,
      status: "pending",
      triggerSource: "block",
      input: { chainType: "solana", slot: 99, blockHeight: 98 },
    },
    {
      ...started,
      id: `${ID}_caller`,
      triggerSource: "block",
      triggeredByCredentialType: "org_api_key",
      input: { triggerType: "block", blockNumber: 999 },
    },
  ]);
  auth.mockResolvedValue({
    userId: ID,
    organizationId: ID,
    authMethod: "api-key",
  });
});

afterAll(cleanup);

type Run = RunTimes & { id: string };
const request = (query = "") => new Request(`http://localhost/${query}`);
const byId = (runs: Run[], name: string) => {
  const run = runs.find((r) => r.id === `${ID}_${name}`);
  return Object.fromEntries(KEYS.map((key) => [key, run?.[key]]));
};

const BLOCK_RUN = {
  startState: "started",
  trigger: "block",
  blockNumber: 123,
  sourceAt: after(-4000).toISOString(),
  pickedUpAt: after(1000).toISOString(),
  executionStartedAt: after(6000).toISOString(),
  startupMs: 10_000,
  triggerDelayMs: 4000,
  queueMs: 1000,
  runnerStartMs: 5000,
  executionMs: 2000,
  startType: "standard",
  lowLatencyFallbackReason: "org_limited",
};

async function everyList(): Promise<Run[][]> {
  const context = { params: Promise.resolve({ workflowId: ID }) };
  const full = await listRuns(request(), context);
  const summary = await listRuns(request("?view=summary"), context);
  const analytics = await getUnifiedRuns(ID, "24h");
  return [
    await full.json(),
    (await summary.json()).executions,
    analytics.runs as unknown as Run[],
  ];
}

it("gives the same times in every list, from the stored row", async () => {
  for (const runs of await everyList()) {
    expect(byId(runs, "block")).toEqual({
      ...BLOCK_RUN,
      lowLatencySetting: null,
    });
    expect(byId(runs, "missed")).toMatchObject({
      startState: "waiting",
      trigger: "missed-slot",
      blockNumber: null,
      startupMs: null,
      lowLatencySetting: false,
    });
    expect(byId(runs, "solana")).toMatchObject({
      startState: "waiting",
      trigger: "slot",
      blockNumber: 99,
    });
    expect(byId(runs, "caller")).toMatchObject({
      trigger: "api",
      blockNumber: null,
    });
    for (const run of runs) {
      expect(run).not.toHaveProperty("startFallbackReason");
      expect(run).not.toHaveProperty("blockRunInput");
    }
  }
});

it("gives one run by itself the same times and its setting", async () => {
  const id = `${ID}_block`;
  const context = { params: Promise.resolve({ executionId: id }) };
  const status = await (await getStatus(request(), context)).json();
  const { execution } = await (await getLogs(request(), context)).json();
  for (const run of [{ ...status, id }, execution]) {
    expect(byId([run], "block")).toEqual({
      ...BLOCK_RUN,
      lowLatencySetting: true,
    });
    expect(run).not.toHaveProperty("startFallbackReason");
    expect(run).not.toHaveProperty("blockRunInput");
  }
});
