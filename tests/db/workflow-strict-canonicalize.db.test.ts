import "dotenv/config";
import { eq, sql } from "drizzle-orm";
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
// tests/setup.ts globally mocks @/lib/db; the routes need the real one.
vi.unmock("@/lib/db");

const { ORG_ID, USER_ID } = vi.hoisted(() => ({
  ORG_ID: "test_strict_canon_org",
  USER_ID: "test_strict_canon_user",
}));

const { auth, access } = vi.hoisted(() => ({
  auth: { method: "api-key" },
  access: { full: true },
}));

vi.mock("@/lib/middleware/auth-helpers", () => {
  const context = () =>
    Promise.resolve({
      userId: USER_ID,
      organizationId: ORG_ID,
      authMethod: auth.method,
      apiKeyId: null,
      scope: "mcp:write",
    });
  return {
    getDualAuthContext: context,
    getDualCreatorContext: context,
    authFailureResponse: () => new Response(null, { status: 401 }),
    auditFromAuth: () => ({}),
  };
});
vi.mock("@/lib/middleware/require-scope", () => ({ requireScope: () => null }));
vi.mock("@/lib/workflow/access", () => ({
  getWorkflowAccess: () =>
    Promise.resolve({
      hasFullAccess: access.full,
      canEdit: access.full,
      isDeleted: false,
    }),
}));

// security_audit_log is append-only, so a real audit write would block cleanup.
const { mockRecordAudit } = vi.hoisted(() => ({ mockRecordAudit: vi.fn() }));
vi.mock("@/lib/security/audit-log", () => ({
  recordAuditEvent: mockRecordAudit,
  buildAuditMetadata: vi.fn(() => ({})),
}));

const { mockLogWarn, mockLogUserError, mockLogSystemError } = vi.hoisted(
  () => ({
    mockLogWarn: vi.fn(),
    mockLogUserError: vi.fn(),
    mockLogSystemError: vi.fn(),
  })
);
vi.mock("@/lib/logging", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/logging")>()),
  logWarn: mockLogWarn,
  logUserError: mockLogUserError,
  logSystemError: mockLogSystemError,
}));

import { GET, PATCH } from "@/app/api/workflows/[workflowId]/route";
import { POST as canonicalize } from "@/app/api/workflows/canonicalize/route";
import { POST as create } from "@/app/api/workflows/create/route";
import { POST as importWorkflow } from "@/app/api/workflows/import/route";
import { GET as list } from "@/app/api/workflows/route";
import { db as db_ } from "@/lib/db";
import {
  organization,
  users,
  workflowFailureIncidents,
  workflowHistory,
  workflows,
} from "@/lib/db/schema";
import { ErrorCategory } from "@/lib/logging";
import {
  hashWorkflowDefinition,
  normalizeWorkflowDefinition,
} from "@/lib/workflow/content-hash";
import { workflowEtag } from "@/lib/workflow/representation";
import { STRICT_HEADER } from "@/lib/workflow/strict-mode";
import {
  fixtureNames,
  readFixtureFile,
} from "../fixtures/workflow-canonical/build";
import { assertTestDatabase } from "../utils/assert-test-database";
import {
  NESTED_LOOP,
  nestedBundleWorkflow,
} from "../utils/bundle-save-fixtures";

type Json = Record<string, any>;

const DATABASE_URL = process.env.DATABASE_URL ?? "";
// A member's read adds the org's primary wallet and the workflows' wallet rows.
const WALLET_READS = 2;
const WALLET_KEYS = ["fallbackWalletId", "walletId"];

const TRIGGER = {
  id: "t1",
  type: "trigger",
  position: { x: 0, y: 0 },
  data: { type: "trigger", label: "Manual", config: { triggerType: "Manual" } },
};

function conditionNode(rule: Json): Json {
  return {
    id: "c1",
    type: "action",
    position: { x: 272, y: 0 },
    data: {
      type: "action",
      label: "Check",
      config: {
        actionType: "Condition",
        conditionConfig: {
          group: { id: "c1-g0", logic: "AND", rules: [rule] },
        },
      },
    },
  };
}

const RULE = {
  id: "c1-g0-r0",
  leftOperand: "a",
  operator: "===",
  rightOperand: "1",
};

const EDGES = [{ id: "e1", source: "t1", target: "c1" }];
const OPERATOR_PATH =
  "nodes[1].data.config.conditionConfig.group.rules[0].operator";

function canonicalNodes(): Json[] {
  return [TRIGGER, conditionNode(RULE)];
}

function post(
  url: string,
  body: unknown,
  headers: Record<string, string> = {}
): Request {
  return new Request(`http://localhost:3000${url}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function patch(id: string, body: unknown, strict: boolean): Request {
  return new Request(`http://localhost:3000/api/workflows/${id}`, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
      ...(strict ? { [STRICT_HEADER]: "1" } : {}),
    },
    body: JSON.stringify(body),
  });
}

describe("strict mode, meta and canonicalize against a real database", () => {
  let queryClient: ReturnType<typeof postgres>;
  let db: ReturnType<typeof drizzle>;

  async function cleanup(): Promise<void> {
    await queryClient`DELETE FROM workflows WHERE organization_id = ${ORG_ID}`;
    await queryClient`DELETE FROM idempotency_records WHERE organization_id = ${ORG_ID}`;
    await queryClient`DELETE FROM organization WHERE id = ${ORG_ID}`;
    await queryClient`DELETE FROM users WHERE id = ${USER_ID}`;
  }

  async function counts(): Promise<Record<string, number>> {
    const [wf] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(workflows)
      .where(eq(workflows.organizationId, ORG_ID));
    const [history] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(workflowHistory)
      .where(eq(workflowHistory.organizationId, ORG_ID));
    return { workflows: wf.n, history: history.n };
  }

  async function createWorkflow(
    nodes: Json[],
    strict: boolean,
    edges: Json[] = EDGES
  ): Promise<Response> {
    return create(
      post(
        "/api/workflows/create",
        { name: "wf", nodes, edges },
        strict ? { [STRICT_HEADER]: "1" } : {}
      )
    );
  }

  async function stored(id: string): Promise<Json> {
    const [row] = await db.select().from(workflows).where(eq(workflows.id, id));
    return row as Json;
  }

  beforeAll(async () => {
    assertTestDatabase(DATABASE_URL);
    queryClient = postgres(DATABASE_URL, { max: 2 });
    db = drizzle(queryClient);
    await cleanup();
    await db
      .insert(users)
      .values({
        id: USER_ID,
        email: `${USER_ID}@strict-canon.test`,
        emailVerified: false,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .onConflictDoNothing();
    await db
      .insert(organization)
      .values({
        id: ORG_ID,
        name: ORG_ID,
        slug: ORG_ID,
        createdAt: new Date(),
      })
      .onConflictDoNothing();
  });

  beforeEach(async () => {
    auth.method = "api-key";
    access.full = true;
    await queryClient`DELETE FROM workflows WHERE organization_id = ${ORG_ID}`;
    mockLogWarn.mockClear();
    mockLogUserError.mockClear();
    mockLogSystemError.mockClear();
    mockRecordAudit.mockClear();
  });

  afterAll(async () => {
    await cleanup();
    await queryClient.end();
  });

  describe("strict create", () => {
    it("accepts a canonical definition and stores it unchanged", async () => {
      const response = await createWorkflow(canonicalNodes(), true);
      expect(response.status).toBe(200);
      const body = (await response.json()) as Json;
      const row = await stored(body.id);
      expect(normalizeWorkflowDefinition(row.nodes, row.edges)).toEqual(
        normalizeWorkflowDefinition(canonicalNodes(), EDGES)
      );
    });

    it("rejects an operator alias with its path and writes nothing", async () => {
      const before = await counts();
      const response = await createWorkflow(
        [TRIGGER, conditionNode({ ...RULE, operator: "equals" })],
        true
      );
      expect(response.status).toBe(422);
      const body = (await response.json()) as Json;
      expect(body.error).toBe("NON_CANONICAL_DEFINITION");
      expect(body.issues).toEqual([
        expect.objectContaining({
          path: OPERATOR_PATH,
          code: "NON_CANONICAL_VALUE",
          expected: "===",
        }),
      ]);
      expect(await counts()).toEqual(before);
    });

    it("rejects an unknown operator and an unsafe integer with hints", async () => {
      const unsafe = {
        ...TRIGGER,
        data: {
          ...TRIGGER.data,
          config: { triggerType: "Manual", big: 2 ** 60 },
        },
      };
      const response = await createWorkflow(
        [unsafe, conditionNode({ ...RULE, operator: "approximately" })],
        true
      );
      expect(response.status).toBe(422);
      const body = (await response.json()) as Json;
      expect(body.issues.map((i: Json) => [i.path, i.code])).toEqual([
        [OPERATOR_PATH, "UNKNOWN_OPERATOR"],
        ["nodes[0].data.config.big", "UNSAFE_INTEGER"],
      ]);
    });

    it("rejects config fields at the data root and step types as node types", async () => {
      const response = await createWorkflow(
        [
          TRIGGER,
          {
            id: "a1",
            type: "web3/check-balance",
            position: { x: 1, y: 1 },
            data: { type: "action", label: "", config: {}, network: "1" },
          },
        ],
        true,
        [{ id: "e1", source: "t1", target: "a1" }]
      );
      expect(response.status).toBe(422);
      const body = (await response.json()) as Json;
      const paths = body.issues.map((i: Json) => i.path);
      expect(paths).toContain("nodes[1].type");
      expect(paths).toContain("nodes[1].data.network");
    });
  });

  describe("lenient create is unchanged", () => {
    it("accepts and sanitizes what strict mode rejects", async () => {
      const response = await createWorkflow(
        [TRIGGER, conditionNode({ ...RULE, operator: "equals" })],
        false
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as Json;
      const rules = body.nodes[1].data.config.conditionConfig.group.rules;
      expect(rules[0].operator).toBe("===");
      expect(mockLogWarn).not.toHaveBeenCalled();
    });

    it("coerces an unknown operator and logs a warning", async () => {
      const response = await createWorkflow(
        [TRIGGER, conditionNode({ ...RULE, operator: "approximately" })],
        false
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as Json;
      expect(
        body.nodes[1].data.config.conditionConfig.group.rules[0].operator
      ).toBe("===");
      expect(mockLogWarn).toHaveBeenCalledTimes(1);
      expect(mockLogWarn.mock.calls[0][0]).toContain(
        "Unknown condition operator"
      );
    });
  });

  describe("meta", () => {
    async function expectMeta(body: Json): Promise<void> {
      const row = await stored(body.id);
      const hash = hashWorkflowDefinition(row.nodes, row.edges);
      expect(body.meta).toEqual({
        id: row.id,
        organizationId: ORG_ID,
        etag: workflowEtag(hash, row.updatedAt),
        contentHash: hash,
        workflowType: row.workflowType,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
        deactivatedAt: null,
        deletedAt: null,
        disabledReason: null,
      });
      expect(body.meta.etag).toMatch(/^"[0-9a-f]{16}-\d+"$/);
    }

    it("is on create, with the existing fields kept", async () => {
      const body = (await (
        await createWorkflow(canonicalNodes(), false)
      ).json()) as Json;
      await expectMeta(body);
      expect(body.name).toBe("wf");
      expect(body.organizationId).toBe(ORG_ID);
      expect(typeof body.createdAt).toBe("string");
    });

    it("is on GET, PATCH and import", async () => {
      const created = (await (
        await createWorkflow(canonicalNodes(), false)
      ).json()) as Json;

      const got = (await (
        await GET(
          new Request(`http://localhost:3000/api/workflows/${created.id}`),
          {
            params: Promise.resolve({ workflowId: created.id }),
          }
        )
      ).json()) as Json;
      await expectMeta(got);

      const patched = (await (
        await PATCH(patch(created.id, { name: "renamed" }, false), {
          params: Promise.resolve({ workflowId: created.id }),
        })
      ).json()) as Json;
      expect(patched.name).toBe("renamed");
      await expectMeta(patched);
      expect(patched.meta.etag).not.toBe(created.meta.etag);

      const imported = (await (
        await importWorkflow(
          post("/api/workflows/import", {
            version: 1,
            exportedAt: new Date().toISOString(),
            workflow: { name: "imported" },
            nodes: canonicalNodes(),
            edges: EDGES,
            integrationBindings: [],
          })
        )
      ).json()) as Json;
      await expectMeta(imported);
      expect(imported.stepsNeedingSender).toBeDefined();
    });

    it("reports failure_alert for a workflow its incident turned off", async () => {
      const created = (await (
        await createWorkflow(canonicalNodes(), false)
      ).json()) as Json;
      await db
        .update(workflows)
        .set({ enabled: false })
        .where(eq(workflows.id, created.id));
      const now = new Date();
      await db.insert(workflowFailureIncidents).values({
        organizationId: ORG_ID,
        workflowId: created.id,
        openedBy: "count",
        threshold: 3,
        failureCount: 3,
        firstFailedAt: now,
        lastFailedAt: now,
        workflowDisabledAt: now,
      });
      const got = (await (
        await GET(
          new Request(`http://localhost:3000/api/workflows/${created.id}`),
          {
            params: Promise.resolve({ workflowId: created.id }),
          }
        )
      ).json()) as Json;
      expect(got.meta.disabledReason).toBe("failure_alert");
    });
  });

  describe("meta on the list", () => {
    async function listAll(query = "?include=meta"): Promise<Json[]> {
      const response = await list(
        new Request(`http://localhost:3000/api/workflows${query}`)
      );
      return (await response.json()) as Json[];
    }

    async function hold(id: string): Promise<void> {
      await db
        .update(workflows)
        .set({ enabled: false })
        .where(eq(workflows.id, id));
      const now = new Date();
      await db.insert(workflowFailureIncidents).values({
        organizationId: ORG_ID,
        workflowId: id,
        openedBy: "count",
        threshold: 3,
        failureCount: 3,
        firstFailedAt: now,
        lastFailedAt: now,
        workflowDisabledAt: now,
      });
    }

    it("is absent, with no hashing or incident lookup, unless asked for", async () => {
      await createWorkflow(canonicalNodes(), false);
      await db
        .update(workflows)
        .set({ enabled: false })
        .where(eq(workflows.organizationId, ORG_ID));
      const select = vi.spyOn(db_, "select");
      const plain = await listAll("");
      const other = await listAll("?include=nothing");
      const selectCalls = select.mock.calls.length;
      select.mockRestore();
      expect(plain[0]).not.toHaveProperty("meta");
      expect(other[0]).not.toHaveProperty("meta");
      expect(Object.keys(plain[0]).sort()).toEqual(
        [
          ...Object.keys((await stored(plain[0].id)) as Json),
          ...WALLET_KEYS,
        ].sort()
      );
      // One list query per call, no lookup for the disabled row
      expect(selectCalls).toBe(2 * (1 + WALLET_READS));
      expect(await listAll("?include=a,meta")).toHaveLength(1);
      expect((await listAll("?include=a,meta"))[0].meta.id).toBe(plain[0].id);
    });

    it("carries meta on each item, next to the existing fields", async () => {
      const created = (await (
        await createWorkflow(canonicalNodes(), false)
      ).json()) as Json;
      const items = await listAll();
      expect(items).toHaveLength(1);
      const row = await stored(created.id);
      const hash = hashWorkflowDefinition(row.nodes, row.edges);
      expect(items[0].meta).toMatchObject({
        id: created.id,
        contentHash: hash,
        etag: workflowEtag(hash, row.updatedAt),
        disabledReason: null,
      });
      expect(items[0].name).toBe("wf");
      expect(items[0].createdAt).toBe(row.createdAt.toISOString());
    });

    it("reports failure_alert only for the held item, in one lookup", async () => {
      const ids: string[] = [];
      for (let i = 0; i < 4; i++) {
        const body = (await (
          await createWorkflow(canonicalNodes(), false)
        ).json()) as Json;
        ids.push(body.id);
      }
      await hold(ids[0]);
      await db
        .update(workflows)
        .set({ enabled: false })
        .where(eq(workflows.id, ids[1]));
      await db
        .update(workflows)
        .set({ enabled: false })
        .where(eq(workflows.id, ids[2]));

      const select = vi.spyOn(db_, "select");
      const items = await listAll();
      const selectCalls = select.mock.calls.length;
      select.mockRestore();

      const reasons = Object.fromEntries(
        items.map((item) => [item.id, item.meta.disabledReason])
      );
      expect(reasons).toEqual({
        [ids[0]]: "failure_alert",
        [ids[1]]: null,
        [ids[2]]: null,
        [ids[3]]: null,
      });
      // The list query plus one batched lookup for three disabled rows
      expect(selectCalls).toBe(2 + WALLET_READS);
    });

    it("skips the lookup when every row is enabled", async () => {
      await createWorkflow(canonicalNodes(), false);
      await createWorkflow(canonicalNodes(), false);
      await db
        .update(workflows)
        .set({ enabled: true })
        .where(eq(workflows.organizationId, ORG_ID));
      const select = vi.spyOn(db_, "select");
      await listAll();
      const selectCalls = select.mock.calls.length;
      select.mockRestore();
      expect(selectCalls).toBe(1 + WALLET_READS);
    });
  });

  describe("strict import and PATCH", () => {
    function exportBody(operator: string): Json {
      const node = conditionNode({ ...RULE, operator });
      return {
        version: 1,
        exportedAt: new Date().toISOString(),
        workflow: { name: "imported" },
        nodes: [TRIGGER, node],
        edges: EDGES,
        integrationBindings: [],
      };
    }

    it("import: accepts canonical, rejects an alias, lenient still saves", async () => {
      const ok = await importWorkflow(
        post("/api/workflows/import", exportBody("==="), {
          [STRICT_HEADER]: "1",
        })
      );
      expect(ok.status).toBe(200);

      const before = await counts();
      const rejected = await importWorkflow(
        post("/api/workflows/import", exportBody("equals"), {
          [STRICT_HEADER]: "1",
        })
      );
      expect(rejected.status).toBe(422);
      expect(((await rejected.json()) as Json).issues[0].path).toBe(
        OPERATOR_PATH
      );
      expect(await counts()).toEqual(before);

      const lenient = await importWorkflow(
        post("/api/workflows/import", exportBody("equals"))
      );
      expect(lenient.status).toBe(200);
    });

    it("PATCH: accepts canonical nodes, rejects an alias, lenient still saves", async () => {
      const created = (await (
        await createWorkflow(canonicalNodes(), false)
      ).json()) as Json;
      const params = { params: Promise.resolve({ workflowId: created.id }) };

      const ok = await PATCH(
        patch(created.id, { nodes: canonicalNodes(), edges: EDGES }, true),
        params
      );
      expect(ok.status).toBe(200);

      const aliasNodes = [
        TRIGGER,
        conditionNode({ ...RULE, operator: "equals" }),
      ];
      const before = await counts();
      const rejected = await PATCH(
        patch(created.id, { nodes: aliasNodes }, true),
        params
      );
      expect(rejected.status).toBe(422);
      const body = (await rejected.json()) as Json;
      expect(body.error).toBe("NON_CANONICAL_DEFINITION");
      expect(body.issues[0].path).toBe(OPERATOR_PATH);
      expect(await counts()).toEqual(before);

      const lenient = await PATCH(
        patch(created.id, { nodes: aliasNodes }, false),
        params
      );
      expect(lenient.status).toBe(200);
    });

    it("PATCH without nodes is not affected by strict mode", async () => {
      const created = (await (
        await createWorkflow(canonicalNodes(), false)
      ).json()) as Json;
      const response = await PATCH(patch(created.id, { name: "n" }, true), {
        params: Promise.resolve({ workflowId: created.id }),
      });
      expect(response.status).toBe(200);
    });
  });

  describe("POST /api/workflows/canonicalize", () => {
    async function dryRun(
      body: unknown
    ): Promise<{ status: number; body: Json }> {
      const response = await canonicalize(
        post("/api/workflows/canonicalize", body)
      );
      return { status: response.status, body: (await response.json()) as Json };
    }

    it("returns valid with the canonical definition and hash", async () => {
      const { status, body } = await dryRun({
        nodes: canonicalNodes(),
        edges: EDGES,
      });
      expect(status).toBe(200);
      expect(body.valid).toBe(true);
      expect(body.issues).toEqual([]);
      expect(body.warnings).toEqual([]);
      expect(body.contentHash).toBe(
        hashWorkflowDefinition(body.canonical.nodes, body.canonical.edges)
      );
    });

    it("reports rewrites as issues with a 200 and the canonical form", async () => {
      const { status, body } = await dryRun({
        nodes: [TRIGGER, conditionNode({ ...RULE, operator: "equals" })],
        edges: EDGES,
      });
      expect(status).toBe(200);
      expect(body.valid).toBe(false);
      expect(body.issues[0]).toMatchObject({
        path: OPERATOR_PATH,
        code: "NON_CANONICAL_VALUE",
        expected: "===",
      });
      expect(
        body.canonical.nodes[1].data.config.conditionConfig.group.rules[0]
          .operator
      ).toBe("===");
    });

    it("reports a save gate failure", async () => {
      const schedule = {
        ...TRIGGER,
        data: {
          ...TRIGGER.data,
          config: {
            triggerType: "Schedule",
            scheduleIntervalSeconds: 5,
            scheduleTimezone: "UTC",
            scheduleCron: "0 9 * * *",
          },
        },
      };
      const { status, body } = await dryRun({ nodes: [schedule], edges: [] });
      expect(status).toBe(200);
      expect(body.valid).toBe(false);
      expect(body.issues).toEqual([
        expect.objectContaining({ code: "SCHEDULE_INTERVAL_TOO_SMALL" }),
      ]);
    });

    it("reports invalid action configs per field", async () => {
      const { body } = await dryRun({
        nodes: [
          TRIGGER,
          {
            id: "a1",
            type: "action",
            data: {
              type: "action",
              label: "",
              config: { actionType: "discord/send-message", Message: "hi" },
            },
          },
        ],
        edges: [],
      });
      expect(body.valid).toBe(false);
      expect(body.issues.length).toBeGreaterThan(0);
      expect(body.issues[0].path).toMatch(/^nodes\[1\]/);
    });

    it("runs the send-mode checks with the organization and the sent edges", async () => {
      const { nodes, edges } = nestedBundleWorkflow();
      const { status, body } = await dryRun({
        nodes: [TRIGGER, ...nodes],
        edges,
      });
      expect(status).toBe(200);
      expect(body.valid).toBe(false);
      expect(
        body.issues.some((issue: { message: string }) =>
          issue.message.includes(NESTED_LOOP)
        )
      ).toBe(true);
    });

    it("writes nothing: no workflow, audit row, snapshot or schedule", async () => {
      const empty = await counts();
      await createWorkflow(canonicalNodes(), false);
      const saved = await counts();
      // A real save writes all three, so the unchanged state below means something
      expect(saved.workflows).toBe(empty.workflows + 1);
      expect(saved.history).toBeGreaterThan(empty.history);
      expect(mockRecordAudit).toHaveBeenCalledTimes(1);
      mockRecordAudit.mockClear();

      const before = await counts();
      const [schedulesBefore] =
        await queryClient`SELECT count(*)::int AS n FROM workflow_schedules`;
      await dryRun({ nodes: canonicalNodes(), edges: EDGES });
      await dryRun({
        nodes: [TRIGGER, conditionNode({ ...RULE, operator: "equals" })],
        edges: EDGES,
      });
      const [schedulesAfter] =
        await queryClient`SELECT count(*)::int AS n FROM workflow_schedules`;
      expect(await counts()).toEqual(before);
      expect(mockRecordAudit).not.toHaveBeenCalled();
      expect(schedulesAfter.n).toBe(schedulesBefore.n);
    });

    it("returns 400 for malformed JSON and a missing nodes or edges", async () => {
      const malformed = await canonicalize(
        post("/api/workflows/canonicalize", "{nope")
      );
      expect(malformed.status).toBe(400);
      expect((await dryRun({ edges: [] })).status).toBe(400);
      expect((await dryRun({ nodes: [] })).status).toBe(400);
      expect((await dryRun({ nodes: "x", edges: [] })).status).toBe(400);
    });

    it.each(fixtureNames())(
      "fixture %s: its canonical form has no rewrites",
      async (name) => {
        const canonical = JSON.parse(
          readFixtureFile(name, "canonical.json")
        ) as Json;
        const { status, body } = await dryRun(canonical);
        expect(status).toBe(200);
        const rewrites = body.issues.filter((issue: Json) =>
          [
            "NON_CANONICAL_VALUE",
            "UNKNOWN_OPERATOR",
            "UNSAFE_INTEGER",
          ].includes(issue.code)
        );
        expect(rewrites).toEqual([]);
        expect(
          normalizeWorkflowDefinition(
            body.canonical.nodes,
            body.canonical.edges
          )
        ).toEqual(canonical);
      }
    );
  });
  describe("meta for readers outside the org", () => {
    async function getAs(id: string): Promise<Json> {
      const response = await GET(
        new Request(`http://localhost:3000/api/workflows/${id}`),
        { params: Promise.resolve({ workflowId: id }) }
      );
      return (await response.json()) as Json;
    }

    async function publicHeldWorkflow(): Promise<string> {
      const created = (await (
        await createWorkflow(canonicalNodes(), false)
      ).json()) as Json;
      await db
        .update(workflows)
        .set({ enabled: false, visibility: "public" })
        .where(eq(workflows.id, created.id));
      const now = new Date();
      await db.insert(workflowFailureIncidents).values({
        organizationId: ORG_ID,
        workflowId: created.id,
        openedBy: "count",
        threshold: 3,
        failureCount: 3,
        firstFailedAt: now,
        lastFailedAt: now,
        workflowDisabledAt: now,
      });
      return created.id;
    }

    it("gives the owner the hash, etag and reason and a reader none of them", async () => {
      const id = await publicHeldWorkflow();
      const row = await stored(id);

      const select = vi.spyOn(db_, "select");
      const owner = await getAs(id);
      const ownerSelects = select.mock.calls.length;
      select.mockClear();

      access.full = false;
      const reader = await getAs(id);
      const readerSelects = select.mock.calls.length;
      select.mockRestore();

      expect(owner.meta.disabledReason).toBe("failure_alert");
      expect(owner.meta.contentHash).toBe(
        hashWorkflowDefinition(row.nodes, row.edges)
      );
      expect(owner.meta.etag).toMatch(/^"[0-9a-f]{16}-\d+"$/);

      expect(reader.meta.contentHash).toBeNull();
      expect(reader.meta.etag).toBeNull();
      expect(reader.meta.disabledReason).toBeNull();
      // Fields that were already public stay
      expect(reader.meta.organizationId).toBe(ORG_ID);
      expect(reader.meta.deletedAt).toBeNull();
      // The incidents lookup and the member-only wallet reads
      expect(ownerSelects).toBe(readerSelects + 1 + WALLET_READS);
    });
  });

  describe("idempotency after a strict 422", () => {
    const key = `strict-422-${Date.now()}`;
    const aliasBody = {
      name: "wf",
      nodes: [TRIGGER, conditionNode({ ...RULE, operator: "equals" })],
      edges: EDGES,
    };

    function withKey(strict: boolean): Request {
      return post("/api/workflows/create", aliasBody, {
        "Idempotency-Key": key,
        ...(strict ? { [STRICT_HEADER]: "1" } : {}),
      });
    }

    it("releases the key so a retry is evaluated again, not answered 409", async () => {
      expect((await create(withKey(true))).status).toBe(422);
      expect((await create(withKey(true))).status).toBe(422);
      expect((await create(withKey(false))).status).toBe(200);
    });
  });

  describe("canonicalize request limits", () => {
    function withLength(length: number): Request {
      return new Request("http://localhost:3000/api/workflows/canonicalize", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": String(length),
        },
        body: JSON.stringify({ nodes: [], edges: [] }),
      });
    }

    it("answers 413 for an oversized body, like import", async () => {
      const response = await canonicalize(withLength(2_000_000));
      expect(response.status).toBe(413);
      expect(((await response.json()) as Json).error).toBe("payload_too_large");
      const imported = await importWorkflow(
        new Request("http://localhost:3000/api/workflows/import", {
          method: "POST",
          headers: { "Content-Length": "2000000" },
          body: "{}",
        })
      );
      expect(imported.status).toBe(413);
      expect(((await imported.json()) as Json).error).toContain(
        "Import too large"
      );
    });

    it("accepts a body of exactly 1 MiB and refuses one byte more", async () => {
      const limit = 1_048_576;
      function sized(bytes: number): Request {
        const base = '{"nodes":[],"edges":[],"pad":""}';
        const body = `${base.slice(0, -2)}${"x".repeat(bytes - base.length)}"}`;
        expect(Buffer.byteLength(body)).toBe(bytes);
        return new Request("http://localhost:3000/api/workflows/canonicalize", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Content-Length": String(bytes),
          },
          body,
        });
      }
      expect((await canonicalize(sized(limit))).status).toBe(200);
      expect((await canonicalize(sized(limit + 1))).status).toBe(413);
    });

    it("reports a deeply nested definition instead of failing", async () => {
      const depth = 200_000;
      const deep = `${"[".repeat(depth)}${"]".repeat(depth)}`;
      const raw = `{"nodes":[{"id":"t1","type":"trigger","data":{"type":"trigger","label":"","config":{"triggerType":"Manual","deep":${deep}}}}],"edges":[]}`;
      const response = await canonicalize(
        post("/api/workflows/canonicalize", raw)
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as Json;
      expect(body.valid).toBe(false);
      expect(body.issues[0].code).toBe("DEFINITION_TOO_DEEP");
      expect(body.contentHash).toBeNull();
    });
  });

  describe("canonicalize matches create", () => {
    async function dryRun(body: Json): Promise<Json> {
      const response = await canonicalize(
        post("/api/workflows/canonicalize", body)
      );
      expect(response.status).toBe(200);
      return (await response.json()) as Json;
    }

    it("returns the default trigger and action for no nodes, as create stores", async () => {
      const body = await dryRun({ nodes: [], edges: [] });
      expect(body.valid).toBe(true);
      expect(body.canonical.nodes.map((n: Json) => n.type)).toEqual([
        "trigger",
        "action",
      ]);
      expect(body.canonical.edges).toHaveLength(1);
      expect(body.contentHash).toBeNull();
      expect(body.warnings).toEqual([
        expect.objectContaining({ code: "DEFAULT_NODES", path: "nodes" }),
      ]);
      const created = (await (
        await create(
          post("/api/workflows/create", { name: "wf", nodes: [], edges: [] })
        )
      ).json()) as Json;
      expect(created.nodes.map((n: Json) => n.type)).toEqual([
        "trigger",
        "action",
      ]);
    });

    it("runs the project gate on projectId and tagId", async () => {
      const body = await dryRun({
        nodes: canonicalNodes(),
        edges: EDGES,
        projectId: "no-such-project",
        tagId: "no-such-tag",
      });
      expect(body.valid).toBe(false);
      expect(body.issues[0].message).toContain("Project not found");
    });

    it("runs the tag gate on an unknown tagId", async () => {
      const body = await dryRun({
        nodes: canonicalNodes(),
        edges: EDGES,
        tagId: "no-such-tag",
      });
      expect(body.valid).toBe(false);
      expect(body.issues[0].message).toContain("Tag not found");
    });

    it("rejects a projectId that is not a string", async () => {
      const response = await canonicalize(
        post("/api/workflows/canonicalize", {
          nodes: canonicalNodes(),
          edges: EDGES,
          projectId: 5,
        })
      );
      expect(response.status).toBe(400);
    });

    it("returns the issues of every failing gate", async () => {
      const schedule = {
        ...TRIGGER,
        data: {
          ...TRIGGER.data,
          config: {
            triggerType: "Schedule",
            scheduleIntervalSeconds: 5,
            scheduleTimezone: "UTC",
            scheduleCron: "0 9 * * *",
          },
        },
      };
      const body = await dryRun({
        nodes: [schedule],
        edges: [],
        projectId: "no-such-project",
      });
      const codes = body.issues.map((i: Json) => i.code);
      expect(codes).toContain("SCHEDULE_INTERVAL_TOO_SMALL");
      expect(
        body.issues.some((i: Json) => i.message.includes("Project not found"))
      ).toBe(true);
    });

    it("hashes the sanitized form", async () => {
      const body = await dryRun({
        nodes: [TRIGGER, conditionNode({ ...RULE, operator: "equals" })],
        edges: EDGES,
      });
      expect(body.contentHash).toBe(
        hashWorkflowDefinition(body.canonical.nodes, body.canonical.edges)
      );
      expect(body.contentHash).toBe(
        hashWorkflowDefinition(canonicalNodes(), EDGES)
      );
    });

    it("applies the enabled flag to the Pyth trigger check", async () => {
      process.env.PYTH_API_KEY = "test-key";
      try {
        const pyth = {
          ...TRIGGER,
          data: {
            ...TRIGGER.data,
            config: { triggerType: "Pyth Price" },
          },
        };
        const off = await dryRun({ nodes: [pyth], edges: [] });
        const on = await dryRun({ nodes: [pyth], edges: [], enabled: true });
        expect(off.issues.map((i: Json) => i.code)).not.toContain(
          "INVALID_PYTH_TRIGGER"
        );
        expect(on.issues.map((i: Json) => i.code)).toContain(
          "INVALID_PYTH_TRIGGER"
        );
      } finally {
        Reflect.deleteProperty(process.env, "PYTH_API_KEY");
      }
    });

    it("lets an editor session set an EOA connection and refuses an API key", async () => {
      const write = {
        id: "w1",
        type: "action",
        data: {
          type: "action",
          label: "",
          config: {
            actionType: "web3/write-contract",
            network: "1",
            contractAddress: "0x0000000000000000000000000000000000000001",
            abi: JSON.stringify([
              {
                inputs: [],
                name: "run",
                outputs: [],
                stateMutability: "nonpayable",
                type: "function",
              },
            ]),
            abiFunction: "run",
            web3Connection: "eoa",
          },
        },
      };
      const definition = {
        nodes: [TRIGGER, write],
        edges: [{ id: "e1", source: "t1", target: "w1" }],
      };
      const asKey = await dryRun(definition);
      expect(asKey.issues.map((i: Json) => i.code)).toContain(
        "INVALID_FIELD_VALUE"
      );
      auth.method = "session";
      const asSession = await dryRun(definition);
      expect(asSession.issues.map((i: Json) => i.code)).not.toContain(
        "INVALID_FIELD_VALUE"
      );
    });
  });
  describe("review fixes", () => {
    const DEPTH = 20_000;

    function deepGroup(depth: number): string {
      return `${'{"rules":['.repeat(depth)}${"]}".repeat(depth)}`;
    }

    function deepNodes(depth: number): string {
      return `[${JSON.stringify(TRIGGER)},{"id":"c1","type":"action","position":{"x":272,"y":0},"data":{"type":"action","label":"x","config":{"actionType":"Condition","conditionConfig":{"group":${deepGroup(depth)}}}}}]`;
    }

    function deepBody(depth: number, extra = ""): string {
      return `{${extra}"nodes":${deepNodes(depth)},"edges":${JSON.stringify(EDGES)}}`;
    }

    function strictHeader(strict: boolean): Record<string, string> {
      return strict ? { [STRICT_HEADER]: "1" } : {};
    }

    function expectTooDeepLogged(): void {
      expect(mockLogUserError).toHaveBeenCalledTimes(1);
      expect(mockLogUserError.mock.calls[0][0]).toBe(ErrorCategory.VALIDATION);
      expect(mockLogSystemError).not.toHaveBeenCalled();
    }

    it("canonicalize reports a 20k deep condition as too deep, not a 500", async () => {
      const response = await canonicalize(
        post("/api/workflows/canonicalize", deepBody(DEPTH))
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as Json;
      expect(body.valid).toBe(false);
      expect(body.issues[0].code).toBe("DEFINITION_TOO_DEEP");
      expectTooDeepLogged();
    });

    it.each([true, false])(
      "create answers a 20k deep condition cleanly (strict %s)",
      async (strict) => {
        const before = await counts();
        const response = await create(
          post(
            "/api/workflows/create",
            deepBody(DEPTH, '"name":"wf",'),
            strictHeader(strict)
          )
        );
        const body = (await response.json()) as Json;
        if (strict) {
          expect(response.status).toBe(422);
          expect(body.error).toBe("NON_CANONICAL_DEFINITION");
          expect(body.issues[0].code).toBe("DEFINITION_TOO_DEEP");
        } else {
          expect(response.status).toBe(400);
          expect(body.error).toContain("nested too deeply");
        }
        expect(await counts()).toEqual(before);
        expectTooDeepLogged();
      }
    );

    it.each([true, false])(
      "import answers a 20k deep condition cleanly (strict %s)",
      async (strict) => {
        const raw = `{"version":1,"exportedAt":"${new Date().toISOString()}","workflow":{"name":"imported"},"nodes":${deepNodes(DEPTH)},"edges":${JSON.stringify(EDGES)},"integrationBindings":[]}`;
        const response = await importWorkflow(
          post("/api/workflows/import", raw, strictHeader(strict))
        );
        expect(response.status).toBe(strict ? 422 : 400);
        const body = (await response.json()) as Json;
        expect(strict ? body.issues[0].code : body.error).toMatch(
          /DEFINITION_TOO_DEEP|nested too deeply/
        );
        expectTooDeepLogged();
      }
    );

    it.each([true, false])(
      "PATCH answers a 20k deep condition cleanly (strict %s)",
      async (strict) => {
        const created = (await (
          await createWorkflow(canonicalNodes(), false)
        ).json()) as Json;
        const response = await PATCH(
          new Request(`http://localhost:3000/api/workflows/${created.id}`, {
            method: "PATCH",
            headers: {
              "Content-Type": "application/json",
              ...strictHeader(strict),
            },
            body: deepBody(DEPTH),
          }),
          { params: Promise.resolve({ workflowId: created.id }) }
        );
        expect(response.status).toBe(strict ? 422 : 400);
        expectTooDeepLogged();
        const row = await stored(created.id);
        expect(row.nodes).toHaveLength(2);
      }
    );

    it("a lenient save of a deep but sane condition tree still works", async () => {
      const response = await create(
        post("/api/workflows/create", deepBody(300, '"name":"wf",'))
      );
      expect(response.status).toBe(200);
      expect(mockLogUserError).not.toHaveBeenCalled();
    });

    it("strict reports a node-level config as dropped", async () => {
      const node = { ...conditionNode(RULE), config: { x: 1 } };
      const response = await createWorkflow([TRIGGER, node], true);
      expect(response.status).toBe(422);
      const body = (await response.json()) as Json;
      expect(body.issues).toEqual([
        expect.objectContaining({
          path: "nodes[1].config",
          code: "NON_CANONICAL_VALUE",
        }),
      ]);
      expect((await createWorkflow([TRIGGER, node], false)).status).toBe(200);
    });

    function groupNode(group: unknown, where: "nested" | "root"): Json {
      return {
        id: "c1",
        type: "action",
        data: {
          type: "action",
          label: "Check",
          config: {
            actionType: "Condition",
            ...(where === "nested"
              ? { conditionConfig: { group } }
              : { group }),
          },
        },
      };
    }

    const BAD_RULE = { leftOperand: "a", operator: "approximately" };

    it.each([
      [
        "an array-shaped group",
        groupNode([BAD_RULE], "nested"),
        "nodes[1].data.config.conditionConfig.group[0].operator",
      ],
      [
        "a group at the config root",
        groupNode({ logic: "AND", rules: [BAD_RULE] }, "root"),
        "nodes[1].data.config.group.rules[0].operator",
      ],
      [
        "a nested group",
        groupNode(
          { logic: "AND", rules: [{ logic: "OR", rules: [BAD_RULE] }] },
          "nested"
        ),
        "nodes[1].data.config.conditionConfig.group.rules[0].rules[0].operator",
      ],
    ])(
      "hints and logs an unknown operator in %s",
      async (_name, node, path) => {
        const strict = await createWorkflow([TRIGGER, node], true);
        expect(strict.status).toBe(422);
        const issues = ((await strict.json()) as Json).issues as Json[];
        expect(issues).toContainEqual(
          expect.objectContaining({
            path,
            code: "UNKNOWN_OPERATOR",
            expected: "===",
          })
        );
        const lenient = await createWorkflow([TRIGGER, node], false);
        expect(lenient.status).toBe(200);
        expect(mockLogWarn).toHaveBeenCalledWith(
          expect.stringContaining("Unknown condition operator"),
          expect.objectContaining({ path })
        );
      }
    );

    it("lenient only scans operators: other rewrites are not logged", async () => {
      const response = await createWorkflow(
        [TRIGGER, conditionNode({ ...RULE, operator: "equals" })],
        false
      );
      expect(response.status).toBe(200);
      expect(mockLogWarn).not.toHaveBeenCalled();
    });

    it("strict create reports edges that an empty nodes list replaces", async () => {
      const withEdges = await create(
        post(
          "/api/workflows/create",
          { name: "wf", nodes: [], edges: EDGES },
          { [STRICT_HEADER]: "1" }
        )
      );
      expect(withEdges.status).toBe(422);
      expect(((await withEdges.json()) as Json).issues[0].path).toBe("edges");
      const empty = await create(
        post(
          "/api/workflows/create",
          { name: "wf", nodes: [], edges: [] },
          { [STRICT_HEADER]: "1" }
        )
      );
      expect(empty.status).toBe(200);
      const lenient = await create(
        post("/api/workflows/create", { name: "wf", nodes: [], edges: EDGES })
      );
      expect(lenient.status).toBe(200);
    });

    it("canonicalize reports the same empty-nodes edges", async () => {
      const response = await canonicalize(
        post("/api/workflows/canonicalize", { nodes: [], edges: EDGES })
      );
      const body = (await response.json()) as Json;
      expect(body.valid).toBe(false);
      expect(body.issues[0].path).toBe("edges");
    });

    it("canonicalize runs the template syntax gate, as PATCH does", async () => {
      const node = {
        id: "a1",
        type: "action",
        data: {
          type: "action",
          label: "",
          config: { actionType: "Send Webhook", message: "{{@a1.out}}" },
        },
      };
      const nodes = [TRIGGER, node];
      const edges = [{ id: "e1", source: "t1", target: "a1" }];
      const response = await canonicalize(
        post("/api/workflows/canonicalize", { nodes, edges })
      );
      const body = (await response.json()) as Json;
      expect(body.valid).toBe(false);
      const issue = body.issues.find(
        (i: Json) => i.code === "INVALID_TEMPLATE_SYNTAX"
      );
      expect(issue.path).toBe("nodes[1]");

      const created = (await (
        await createWorkflow(canonicalNodes(), false)
      ).json()) as Json;
      const saved = await PATCH(patch(created.id, { nodes, edges }, false), {
        params: Promise.resolve({ workflowId: created.id }),
      });
      expect(saved.status).toBe(400);
      expect(((await saved.json()) as Json).error).toBe(
        "INVALID_TEMPLATE_SYNTAX"
      );
    });

    it("canonicalize answers errors in the standard envelope", async () => {
      const malformed = await canonicalize(
        post("/api/workflows/canonicalize", "{nope")
      );
      expect(malformed.status).toBe(400);
      const body = (await malformed.json()) as Json;
      expect(body).toMatchObject({ error: "invalid_input" });
      expect(typeof body.detail).toBe("string");
      expect(typeof body.request_id).toBe("string");
    });
  });
});
