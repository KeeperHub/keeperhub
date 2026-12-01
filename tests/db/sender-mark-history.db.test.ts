import "dotenv/config";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  organization,
  users,
  workflowHistory,
  workflows,
} from "../../lib/db/schema";
import { stepIdsMarkedInHistory } from "../../lib/workflow/sender-mark-history";

// tests/setup.ts globally mocks @/lib/db; the lookup takes this suite's handle.
vi.unmock("@/lib/db");

const DATABASE_URL = process.env.DATABASE_URL ?? "";
const PREFIX = "test_sender_mark_history_";

function step(id: string, web3Connection?: string): Record<string, unknown> {
  return {
    id,
    type: "action",
    data: {
      type: "action",
      label: id,
      config: {
        actionType: "web3/transfer-funds",
        ...(web3Connection === undefined ? {} : { web3Connection }),
      },
    },
  };
}

describe("stepIdsMarkedInHistory", () => {
  let queryClient: ReturnType<typeof postgres>;
  let db: ReturnType<typeof drizzle>;
  const ownerId = `${PREFIX}user`;
  const orgId = `${PREFIX}org`;
  const workflowId = `${PREFIX}wf`;
  const otherWorkflowId = `${PREFIX}wf_other`;

  async function cleanup(): Promise<void> {
    await queryClient`DELETE FROM workflows WHERE id LIKE ${`${PREFIX}%`}`;
    await queryClient`DELETE FROM organization WHERE id LIKE ${`${PREFIX}%`}`;
    await queryClient`DELETE FROM users WHERE id LIKE ${`${PREFIX}%`}`;
  }

  async function version(
    wfId: string,
    n: number,
    nodes: Record<string, unknown>[]
  ): Promise<void> {
    await db.insert(workflowHistory).values({
      workflowId: wfId,
      organizationId: orgId,
      version: n,
      authMethod: "session",
      source: n === 1 ? "create" : "update",
      snapshot: { nodes, edges: [] },
      contentHash: `${wfId}-${n}`,
    });
  }

  beforeAll(async () => {
    queryClient = postgres(DATABASE_URL, { max: 2 });
    db = drizzle(queryClient);
    await cleanup();
    await db.insert(users).values({
      id: ownerId,
      email: `${ownerId}@sender-mark.test`,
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
    for (const id of [workflowId, otherWorkflowId]) {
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
    // v1, the copy, marked "a"; v2 picked a Safe for it and added "b".
    await version(workflowId, 1, [step("a", "needs-sender"), step("c")]);
    await version(workflowId, 2, [step("a", "safe:s1"), step("b", "eoa")]);
    // Another workflow marked "b".
    await version(otherWorkflowId, 1, [step("b", "needs-sender")]);
  });

  afterAll(async () => {
    await cleanup();
    await queryClient.end();
  });

  it("names the steps one of this workflow's versions marked", async () => {
    expect(
      await stepIdsMarkedInHistory(workflowId, ["a", "b", "c", "z"], db)
    ).toEqual(new Set(["a"]));
  });

  it("ignores another workflow's versions", async () => {
    expect(await stepIdsMarkedInHistory(workflowId, ["b"], db)).toEqual(
      new Set()
    );
    expect(await stepIdsMarkedInHistory(otherWorkflowId, ["b"], db)).toEqual(
      new Set(["b"])
    );
  });

  it("asks nothing for no steps", async () => {
    expect(await stepIdsMarkedInHistory(workflowId, [], db)).toEqual(new Set());
  });
});
