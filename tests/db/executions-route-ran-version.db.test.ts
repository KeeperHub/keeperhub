import "dotenv/config";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
// tests/setup.ts globally mocks @/lib/db; the route needs the real one.
vi.unmock("@/lib/db");
vi.mock("@/lib/middleware/auth-helpers", () => ({
  getDualAuthContext: () =>
    Promise.resolve({
      userId: "u",
      organizationId: "o",
      authMethod: "session",
    }),
  authFailureResponse: () => new Response(null, { status: 401 }),
}));
vi.mock("@/lib/middleware/require-scope", () => ({ requireScope: () => null }));
vi.mock("@/lib/workflow/access", () => ({
  getWorkflowAccess: () =>
    Promise.resolve({ hasFullAccess: true, canEdit: true, isDeleted: false }),
}));

import { GET } from "@/app/api/workflows/[workflowId]/executions/route";
import {
  organization,
  users,
  workflowExecutions,
  workflowHistory,
  workflows,
} from "@/lib/db/schema";
import {
  hashWorkflowDefinition,
  legacyHashWorkflowDefinition,
} from "@/lib/workflow/content-hash";
import { assertTestDatabase } from "../utils/assert-test-database";

const DATABASE_URL = process.env.DATABASE_URL ?? "";
const PREFIX = "test_exec_route_rv_";

function def(network: string): Record<string, unknown>[] {
  return [
    {
      id: "a",
      type: "action",
      data: { type: "action", label: "a", status: "idle", config: { network } },
    },
  ];
}

const at = (n: number): Date => new Date(Date.UTC(2026, 0, n));

describe("GET /api/workflows/:id/executions ranVersion", () => {
  let queryClient: ReturnType<typeof postgres>;
  let db: ReturnType<typeof drizzle>;
  const ownerId = `${PREFIX}user`;
  const orgId = `${PREFIX}org`;
  const workflowId = `${PREFIX}wf`;
  const defA = def("1");
  const defB = def("8453");

  async function cleanup(): Promise<void> {
    await queryClient`DELETE FROM workflow_executions WHERE workflow_id LIKE ${`${PREFIX}%`}`;
    await queryClient`DELETE FROM workflows WHERE id LIKE ${`${PREFIX}%`}`;
    await queryClient`DELETE FROM organization WHERE id LIKE ${`${PREFIX}%`}`;
    await queryClient`DELETE FROM users WHERE id LIKE ${`${PREFIX}%`}`;
  }

  beforeAll(async () => {
    assertTestDatabase(DATABASE_URL);
    queryClient = postgres(DATABASE_URL, { max: 2 });
    db = drizzle(queryClient);
    await cleanup();
    await db.insert(users).values({
      id: ownerId,
      email: `${ownerId}@exec-route.test`,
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
    await db.insert(workflows).values({
      id: workflowId,
      name: workflowId,
      userId: ownerId,
      organizationId: orgId,
      nodes: [],
      edges: [],
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    // v1 and v3 are the same definition (a revert), so one hash maps to two versions.
    const versions = [
      { version: 1, nodes: defA },
      { version: 2, nodes: defB },
      { version: 3, nodes: defA },
    ];
    await db.insert(workflowHistory).values(
      versions.map((v) => ({
        workflowId,
        organizationId: orgId,
        version: v.version,
        authMethod: "session",
        source: "update",
        snapshot: { nodes: v.nodes, edges: [] },
        contentHash: hashWorkflowDefinition(v.nodes, []),
        createdAt: at(v.version),
      }))
    );
    const runs: [string, string, Date][] = [
      [
        "new-a-before-revert",
        hashWorkflowDefinition(defA, []),
        new Date(Date.UTC(2026, 0, 2, 12)),
      ],
      ["new-a-after-revert", hashWorkflowDefinition(defA, []), at(4)],
      ["new-b", hashWorkflowDefinition(defB, []), at(4)],
      ["old-b", legacyHashWorkflowDefinition(defB, []), at(4)],
      ["old-a", legacyHashWorkflowDefinition(defA, []), at(4)],
      ["no-match", "deadbeef", at(4)],
    ];
    await db.insert(workflowExecutions).values(
      runs.map(([id, hash, startedAt]) => ({
        id: `${PREFIX}${id}`,
        workflowId,
        userId: ownerId,
        organizationId: orgId,
        status: "success" as const,
        executedWorkflowHash: hash,
        startedAt,
      }))
    );
  });

  afterAll(async () => {
    await cleanup();
    await queryClient.end();
  });

  it("shows the version each run executed under either hash rule", async () => {
    const response = await GET(
      new Request(
        `http://localhost:3000/api/workflows/${workflowId}/executions?view=summary`
      ),
      { params: Promise.resolve({ workflowId }) }
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      executions: Array<{ id: string; ranVersion: number | null }>;
    };
    const byId = Object.fromEntries(
      body.executions.map((e) => [e.id.replace(PREFIX, ""), e.ranVersion])
    );
    expect(byId).toEqual({
      "new-a-before-revert": 1,
      "new-a-after-revert": 3,
      "new-b": 2,
      "old-b": 2,
      "old-a": 3,
      "no-match": null,
    });
  });
});
