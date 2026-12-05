import "dotenv/config";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import {
  afterAll,
  afterEach,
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

const { auth, access, audit, failures, hooks, spies } = vi.hoisted(() => ({
  spies: {
    userError: vi.fn(),
    systemError: vi.fn(),
    findStrictIssues: vi.fn(),
    enforceStrict: vi.fn(),
    syncSchedule: vi.fn(),
    plan: vi.fn(),
  },
  hooks: { afterAccess: undefined as (() => Promise<unknown>) | undefined },
  failures: { auth: false },
  auth: { userId: "", organizationId: "" },
  access: { hasFullAccess: true, canEdit: true, isDeleted: false },
  audit: { count: 0 },
}));

vi.mock("@/lib/middleware/auth-helpers", () => ({
  getDualAuthContext: () =>
    Promise.resolve(
      failures.auth
        ? { error: "unauthorized" }
        : { ...auth, authMethod: "session" }
    ),
  getDualCreatorContext: () =>
    Promise.resolve(
      failures.auth
        ? { error: "unauthorized", code: "unauthorized", status: 401 }
        : { ...auth, authMethod: "session", apiKeyId: null }
    ),
  authFailureResponse: () => new Response(null, { status: 401 }),
}));
// security_audit_log is append-only, so a real audit write would block cleanup.
vi.mock("@/lib/security/audit-log", () => ({
  recordAuditEvent: vi.fn(() => {
    audit.count += 1;
    return Promise.resolve();
  }),
  buildAuditMetadata: vi.fn(() => ({})),
}));
vi.mock("@/lib/logging", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/logging")>()),
  logUserError: spies.userError,
  logSystemError: spies.systemError,
}));
vi.mock("@/lib/workflow/strict-mode", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/workflow/strict-mode")>();
  spies.findStrictIssues.mockImplementation(actual.findStrictIssues);
  spies.enforceStrict.mockImplementation(actual.enforceStrictDefinition);
  return {
    ...actual,
    findStrictIssues: spies.findStrictIssues,
    enforceStrictDefinition: spies.enforceStrict,
  };
});
vi.mock("@/lib/features/route-guard", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/features/route-guard")>();
  spies.plan.mockImplementation(actual.enforceWorkflowFeatures);
  return { ...actual, enforceWorkflowFeatures: spies.plan };
});
vi.mock("@/lib/schedule-service", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/schedule-service")>();
  spies.syncSchedule.mockImplementation(actual.syncPersistedWorkflowSchedule);
  return { ...actual, syncPersistedWorkflowSchedule: spies.syncSchedule };
});
vi.mock("@/lib/middleware/require-scope", () => ({ requireScope: () => null }));
vi.mock("@/lib/workflow/access", () => ({
  getWorkflowAccess: async () => {
    const hook = hooks.afterAccess;
    hooks.afterAccess = undefined;
    await hook?.();
    return { ...access };
  },
}));

import { GET as getById, PATCH } from "@/app/api/workflows/[workflowId]/route";
import { DELETE, GET, PUT } from "@/app/api/workflows/by-key/[...key]/route";
import { POST as create } from "@/app/api/workflows/create/route";
import { db as appDb } from "@/lib/db";
import {
  organization,
  projects,
  tags,
  users,
  workflowExecutions,
} from "@/lib/db/schema";
import {
  NESTED_LOOP,
  nestedBundleWorkflow,
} from "@/tests/utils/bundle-save-fixtures";
import { assertTestDatabase } from "../utils/assert-test-database";

const DATABASE_URL = process.env.DATABASE_URL ?? "";
const PREFIX = "test_wf_bykey_";
const USER = `${PREFIX}user`;
const ORG_A = `${PREFIX}org_a`;
const ORG_B = `${PREFIX}org_b`;

const trigger = {
  id: "t1",
  type: "trigger",
  position: { x: 0, y: 0 },
  data: { type: "trigger", label: "Manual", config: { triggerType: "Manual" } },
};
const nodes = [trigger];

type Json = Record<string, any>;

function put(
  key: string,
  body: Json,
  headers: Record<string, string> = {}
): Request {
  return new Request(`http://x.test/api/workflows/by-key/${key}`, {
    method: "PUT",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

function ctx(key: string): { params: Promise<{ key: string[] }> } {
  return { params: Promise.resolve({ key: key.split("/") }) };
}

describe("workflows by key", () => {
  let queryClient: ReturnType<typeof postgres>;
  let db: ReturnType<typeof drizzle>;

  async function wipe(): Promise<void> {
    await queryClient`DELETE FROM workflow_execution_logs WHERE execution_id IN (SELECT id FROM workflow_executions WHERE user_id = ${USER})`;
    await queryClient`DELETE FROM workflow_executions WHERE user_id = ${USER}`;
    await queryClient`DELETE FROM workflow_history WHERE workflow_id IN (SELECT id FROM workflows WHERE user_id = ${USER})`;
    await queryClient`DELETE FROM workflow_schedules WHERE workflow_id IN (SELECT id FROM workflows WHERE user_id = ${USER})`;
    await queryClient`DELETE FROM workflows WHERE user_id = ${USER}`;
    await queryClient`DELETE FROM integrations WHERE created_by = ${USER}`;
    await queryClient`DELETE FROM projects WHERE user_id = ${USER}`;
    await queryClient`DELETE FROM tags WHERE user_id = ${USER}`;
  }

  async function putKey(
    key: string,
    body: Json = {},
    headers: Record<string, string> = {}
  ): Promise<Response> {
    return await PUT(
      put(key, { name: "wf", nodes, edges: [], ...body }, headers),
      ctx(key)
    );
  }

  async function counts(id: string): Promise<Json> {
    const [row] =
      await queryClient`SELECT updated_at FROM workflows WHERE id = ${id}`;
    const [history] =
      await queryClient`SELECT count(*)::int AS n FROM workflow_history WHERE workflow_id = ${id}`;
    return {
      updatedAt: new Date(row.updated_at).getTime(),
      history: history.n,
      audit: audit.count,
    };
  }

  async function liveRows(key: string): Promise<number> {
    const rows =
      await queryClient`SELECT id FROM workflows WHERE key = ${key} AND deleted_at IS NULL`;
    return rows.length;
  }

  beforeAll(async () => {
    assertTestDatabase(DATABASE_URL);
    queryClient = postgres(DATABASE_URL, { max: 10 });
    db = drizzle(queryClient);
    await wipe();
    await queryClient`DELETE FROM organization WHERE id LIKE ${`${PREFIX}%`}`;
    await queryClient`DELETE FROM users WHERE id LIKE ${`${PREFIX}%`}`;
    await db.insert(users).values({
      id: USER,
      email: `${USER}@key.test`,
      emailVerified: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    for (const id of [ORG_A, ORG_B]) {
      await db
        .insert(organization)
        .values({ id, name: id, slug: id, createdAt: new Date() });
    }
  });

  beforeEach(async () => {
    Object.assign(access, {
      hasFullAccess: true,
      canEdit: true,
      isDeleted: false,
    });
    failures.auth = false;
    hooks.afterAccess = undefined;
    spies.userError.mockClear();
    spies.systemError.mockClear();
    spies.findStrictIssues.mockClear();
    spies.enforceStrict.mockClear();
    spies.syncSchedule.mockClear();
    spies.plan.mockClear();
    auth.userId = USER;
    auth.organizationId = ORG_A;
    await wipe();
  });

  afterAll(async () => {
    await wipe();
    await queryClient`DELETE FROM organization WHERE id LIKE ${`${PREFIX}%`}`;
    await queryClient`DELETE FROM users WHERE id LIKE ${`${PREFIX}%`}`;
    await queryClient.end();
  });

  it("creates with 201, and the same PUT again is a 200 no-op that writes nothing", async () => {
    const first = await putKey("acme/sweep", { description: "d" });
    expect(first.status).toBe(201);
    const created = await first.json();
    expect(created.changed).toBe(true);
    expect(created.key).toBe("acme/sweep");
    expect(first.headers.get("ETag")).toBe(created.meta.etag);

    const before = await counts(created.id);
    await new Promise((r) => setTimeout(r, 15));
    const again = await putKey("acme/sweep", { description: "d" });
    expect(again.status).toBe(200);
    const body = await again.json();
    expect(body.changed).toBe(false);
    expect(again.headers.get("ETag")).toBe(created.meta.etag);
    expect(await counts(created.id)).toEqual(before);
  });

  it("a real change is a 200 with changed true and a new ETag", async () => {
    const created = await (await putKey("k1")).json();
    await new Promise((r) => setTimeout(r, 15));
    const res = await putKey("k1", { name: "renamed" });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.changed).toBe(true);
    expect(body.name).toBe("renamed");
    expect(res.headers.get("ETag")).not.toBe(created.meta.etag);
  });

  it("omitted optional fields reset to their defaults", async () => {
    const [project] = await db
      .insert(projects)
      .values({ name: "p", organizationId: ORG_A, userId: USER })
      .returning();
    const [tag] = await db
      .insert(tags)
      .values({
        name: "t",
        color: "#000000",
        organizationId: ORG_A,
        userId: USER,
      })
      .returning();
    const first = await (
      await putKey("k2", {
        description: "text",
        enabled: true,
        projectId: project.id,
        tagId: tag.id,
      })
    ).json();
    expect(first).toMatchObject({
      description: "text",
      enabled: true,
      projectId: project.id,
      tagId: tag.id,
    });

    const res = await putKey("k2", { name: "wf" });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.changed).toBe(true);
    expect(body.description).toBeNull();
    expect(body.enabled).toBe(false);
    expect(body.projectId).toBeNull();
    expect(body.tagId).toBeNull();
    expect(body.isOwner).toBeUndefined();
  });

  it("rejects an empty projectId or tagId with 400 and writes nothing", async () => {
    for (const body of [{ projectId: "" }, { tagId: "" }]) {
      const res = await putKey("empty-ids", body);
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe("invalid_input");
    }
    expect(await liveRows("empty-ids")).toBe(0);
    await putKey("empty-ids");
    const res = await putKey("empty-ids", { projectId: "" });
    expect(res.status).toBe(400);
  });

  it("rejects a non-canonical definition with 422 and writes nothing", async () => {
    const res = await putKey("k3", {
      nodes: [
        trigger,
        {
          id: "c1",
          type: "action",
          position: { x: 1, y: 1 },
          data: {
            type: "action",
            label: "Check",
            config: {
              actionType: "Condition",
              conditionConfig: {
                group: {
                  id: "g",
                  logic: "AND",
                  rules: [
                    {
                      id: "r",
                      leftOperand: "a",
                      operator: "equals",
                      rightOperand: "1",
                    },
                  ],
                },
              },
            },
          },
        },
      ],
      edges: [{ id: "e1", source: "t1", target: "c1" }],
    });
    expect(res.status).toBe(422);
    expect((await res.json()).error).toBe("NON_CANONICAL_DEFINITION");
    expect(await liveRows("k3")).toBe(0);
  });

  it("answers 400 for invalid keys and routes keys with slashes", async () => {
    for (const key of ["Bad", "a//b", "a/../b", "a/"]) {
      const res = await GET(
        new Request("http://x.test/api/workflows/by-key/x"),
        { params: Promise.resolve({ key: key.split("/") }) }
      );
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe("INVALID_KEY");
    }
    await putKey("team/a/b");
    const res = await GET(new Request("http://x.test/x"), ctx("team/a/b"));
    expect(res.status).toBe(200);
    expect((await res.json()).key).toBe("team/a/b");
    expect(res.headers.get("ETag")).toBeTruthy();
  });

  it("a stale If-Match is 412 with currentEtag and writes nothing", async () => {
    const created = await (await putKey("k4")).json();
    const res = await putKey(
      "k4",
      { name: "changed" },
      { "If-Match": '"stale"' }
    );
    expect(res.status).toBe(412);
    const body = await res.json();
    expect(body.error).toBe("PRECONDITION_FAILED");
    expect(body.currentEtag).toBe(created.meta.etag);
    const [row] =
      await queryClient`SELECT name FROM workflows WHERE id = ${created.id}`;
    expect(row.name).toBe("wf");
  });

  it("a matching If-Match writes; If-Match * needs an existing workflow", async () => {
    const created = await (await putKey("k5")).json();
    const ok = await putKey(
      "k5",
      { name: "n2" },
      { "If-Match": created.meta.etag }
    );
    expect(ok.status).toBe(200);
    expect((await ok.json()).changed).toBe(true);

    const missing = await putKey("absent", {}, { "If-Match": "*" });
    expect(missing.status).toBe(412);
    expect(await liveRows("absent")).toBe(0);

    const exists = await putKey("k5", { name: "n3" }, { "If-Match": "*" });
    expect(exists.status).toBe(200);
  });

  it("If-None-Match * on an existing key is 412 and writes nothing", async () => {
    const created = await (await putKey("k6")).json();
    const res = await putKey("k6", { name: "x" }, { "If-None-Match": "*" });
    expect(res.status).toBe(412);
    expect((await res.json()).currentEtag).toBe(created.meta.etag);
    const fresh = await putKey("k6-new", {}, { "If-None-Match": "*" });
    expect(fresh.status).toBe(201);
  });

  it("two concurrent creates of one key leave one row", async () => {
    const results = await Promise.all([
      putKey("race", { name: "a" }, { "If-None-Match": "*" }),
      putKey("race", { name: "b" }, { "If-None-Match": "*" }),
    ]);
    const statuses = results.map((r) => r.status).sort();
    expect(await liveRows("race")).toBe(1);
    expect(statuses[0]).toBe(201);
    expect([409, 412]).toContain(statuses[1]);

    const plain = await Promise.all([
      putKey("race2", { name: "a" }),
      putKey("race2", { name: "b" }),
    ]);
    expect(await liveRows("race2")).toBe(1);
    for (const res of plain) {
      expect([200, 201]).toContain(res.status);
    }
  });

  it("concurrent PUTs with the same If-Match: exactly one wins", async () => {
    const created = await (await putKey("k7")).json();
    const results = await Promise.all(
      ["a", "b", "c", "d"].map((name) =>
        putKey("k7", { name }, { "If-Match": created.meta.etag })
      )
    );
    const statuses = results.map((r) => r.status);
    expect(statuses.filter((s) => s === 200)).toHaveLength(1);
    expect(statuses.filter((s) => s === 412)).toHaveLength(3);
  });

  it("plain concurrent PUTs are all 200 and never 412", async () => {
    await putKey("storm");
    const names = Array.from({ length: 12 }, (_, i) => `body-${i}`);
    const results = await Promise.all(
      names.map((name) => putKey("storm", { name }))
    );
    expect(results.map((r) => r.status)).toEqual(names.map(() => 200));
    expect(await liveRows("storm")).toBe(1);
    const [row] =
      await queryClient`SELECT name FROM workflows WHERE key = 'storm'`;
    expect(names).toContain(row.name);
  });

  it("PUTs on more keys than the pool holds finish without a deadlock", async () => {
    const keys = Array.from({ length: 15 }, (_, i) => `wide-${i}`);
    for (const key of keys) {
      await putKey(key);
    }
    const results = await Promise.all(
      keys.map((key) => putKey(key, { name: `renamed-${key}` }))
    );
    expect(results.map((r) => r.status)).toEqual(keys.map(() => 200));
    const rows =
      await queryClient`SELECT count(*)::int AS n FROM workflows WHERE name LIKE 'renamed-wide-%'`;
    expect(rows[0].n).toBe(15);
  }, 20_000);

  it("a write that lands between the gates and the lock forces a re-run", async () => {
    const created = await (await putKey("stale", { name: "old" })).json();
    const real = appDb.transaction.bind(appDb);
    const spy = vi
      .spyOn(appDb, "transaction")
      .mockImplementationOnce(((...args: Parameters<typeof real>) =>
        queryClient`UPDATE workflows SET name = 'injected', updated_at = now() + interval '1 second' WHERE id = ${created.id}`.then(
          () => real(...args)
        )) as typeof real);
    const res = await putKey("stale", { name: "mine" });
    const calls = spy.mock.calls.length;
    spy.mockRestore();
    expect(res.status).toBe(200);
    expect((await res.json()).changed).toBe(true);
    expect(calls).toBeGreaterThanOrEqual(2);
    const [row] =
      await queryClient`SELECT name FROM workflows WHERE id = ${created.id}`;
    expect(row.name).toBe("mine");
    const [snap] =
      await queryClient`SELECT count(*)::int AS n FROM workflow_history WHERE workflow_id = ${created.id}`;
    expect(snap.n).toBe(2);
  });

  it("a plain PUT that keeps losing the race answers 503 with Retry-After", async () => {
    const created = await (await putKey("busy", { name: "old" })).json();
    const real = appDb.transaction.bind(appDb);
    const spy = vi
      .spyOn(appDb, "transaction")
      .mockImplementation(((...args: Parameters<typeof real>) =>
        queryClient`UPDATE workflows SET updated_at = updated_at + interval '1 second' WHERE id = ${created.id}`.then(
          () => real(...args)
        )) as typeof real);
    const res = await putKey("busy", { name: "mine" });
    spy.mockRestore();
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe("1");
    const [row] =
      await queryClient`SELECT name FROM workflows WHERE id = ${created.id}`;
    expect(row.name).toBe("old");
  }, 20_000);

  it("gates run against the row as re-read, not the one seen first", async () => {
    const created = await (await putKey("gated", { name: "old" })).json();
    hooks.afterAccess = () =>
      queryClient`UPDATE workflows SET deactivated_at = now() WHERE id = ${created.id}`;
    const res = await putKey("gated", { name: "old", enabled: true });
    expect(res.status).toBe(409);
    const [row] =
      await queryClient`SELECT enabled FROM workflows WHERE id = ${created.id}`;
    expect(row.enabled).toBe(false);
  });

  it("a deactivation that does not bump updatedAt forces the gates to re-run", async () => {
    const created = await (await putKey("quiet", { name: "old" })).json();
    const real = appDb.transaction.bind(appDb);
    const spy = vi
      .spyOn(appDb, "transaction")
      .mockImplementationOnce(((...args: Parameters<typeof real>) =>
        queryClient`UPDATE workflows SET deactivated_at = now() WHERE id = ${created.id}`.then(
          () => real(...args)
        )) as typeof real);
    const res = await putKey("quiet", { name: "old", enabled: true });
    spy.mockRestore();
    expect(res.status).toBe(409);
    const [row] =
      await queryClient`SELECT enabled FROM workflows WHERE id = ${created.id}`;
    expect(row.enabled).toBe(false);
  });

  it("a caller with an ETag gets one attempt, then a 412 with the current ETag", async () => {
    const created = await (await putKey("pinned", { name: "old" })).json();
    const real = appDb.transaction.bind(appDb);
    const spy = vi
      .spyOn(appDb, "transaction")
      .mockImplementation(((...args: Parameters<typeof real>) =>
        queryClient`UPDATE workflows SET listing_version = listing_version + 1 WHERE id = ${created.id}`.then(
          () => real(...args)
        )) as typeof real);
    const res = await putKey(
      "pinned",
      { name: "mine" },
      { "If-Match": created.meta.etag }
    );
    const calls = spy.mock.calls.length;
    spy.mockRestore();
    expect(res.status).toBe(412);
    expect(calls).toBe(1);
    expect((await res.json()).currentEtag).toBe(created.meta.etag);
    const [row] =
      await queryClient`SELECT name FROM workflows WHERE id = ${created.id}`;
    expect(row.name).toBe("old");
  });

  it("derives workflowType on create the way an update does", async () => {
    const writeNode = {
      id: "w1",
      type: "action",
      position: { x: 272, y: 0 },
      data: {
        type: "action",
        label: "Write",
        config: {
          actionType: "web3/write-contract",
          network: "1",
          contractAddress: "0x0000000000000000000000000000000000000001",
          abi: '[{"type":"function","name":"ping","inputs":[],"outputs":[],"stateMutability":"nonpayable"}]',
          abiFunction: "ping",
          functionArgs: "[]",
        },
      },
    };
    const body = {
      nodes: [trigger, writeNode],
      edges: [{ id: "e1", source: "t1", target: "w1" }],
    };
    const res = await putKey("writer", body);
    expect(res.status).toBe(201);
    const created = await res.json();
    expect(created.meta.workflowType).toBe("write");
    const read = await putKey("reader");
    expect((await read.json()).meta.workflowType).toBe("read");
  });

  it("identical concurrent PUTs change the row once", async () => {
    const created = await (await putKey("same", { name: "old" })).json();
    const results = await Promise.all(
      Array.from({ length: 8 }, () => putKey("same", { name: "new" }))
    );
    const bodies = await Promise.all(results.map((r) => r.json()));
    expect(bodies.filter((b) => b.changed)).toHaveLength(1);
    const [history] =
      await queryClient`SELECT count(*)::int AS n FROM workflow_history WHERE workflow_id = ${created.id}`;
    const [row] =
      await queryClient`SELECT name FROM workflows WHERE id = ${created.id}`;
    expect(row.name).toBe("new");
    expect(history.n).toBe(2);
  });

  it("a PUT racing a soft delete treats the key as gone", async () => {
    const original = await (await putKey("tomb")).json();
    const race = async (headers: Record<string, string>): Promise<Response> => {
      let pending: Promise<Response> | undefined;
      await queryClient.begin(async (tx) => {
        await tx`SELECT id FROM workflows WHERE id = ${original.id} FOR UPDATE`;
        pending = putKey("tomb", { name: "after" }, headers);
        await new Promise((r) => setTimeout(r, 150));
        await tx`UPDATE workflows SET deleted_at = now(), key = key WHERE id = ${original.id}`;
      });
      return (await pending) as Response;
    };

    const guarded = await race({ "If-Match": original.meta.etag });
    expect(guarded.status).toBe(412);
    await queryClient`UPDATE workflows SET deleted_at = NULL WHERE id = ${original.id}`;
    const fresh = await (await putKey("tomb")).json();
    expect(fresh.id).toBe(original.id);

    const plain = await race({});
    expect(plain.status).toBe(201);
    const created = await plain.json();
    expect(created.id).not.toBe(original.id);
    const [tomb] =
      await queryClient`SELECT name, deleted_at FROM workflows WHERE id = ${original.id}`;
    expect(tomb.deleted_at).not.toBeNull();
    expect(tomb.name).toBe("wf");
  });

  it("a viewer can neither create, replace nor delete by key", async () => {
    const existing = await (await putKey("viewed")).json();
    access.canEdit = false;

    const create = await putKey("viewed-new");
    expect(create.status).toBe(403);
    expect(await liveRows("viewed-new")).toBe(0);

    const replace = await putKey("viewed", { name: "changed" });
    expect(replace.status).toBe(403);
    const [row] =
      await queryClient`SELECT name FROM workflows WHERE id = ${existing.id}`;
    expect(row.name).toBe("wf");

    const del = await DELETE(
      new Request("http://x.test/x", { method: "DELETE" }),
      ctx("viewed")
    );
    expect(del.status).toBe(403);
    expect(await liveRows("viewed")).toBe(1);
  });

  it("answers 401 before it validates the key when unauthenticated", async () => {
    failures.auth = true;
    const res = await GET(new Request("http://x.test/x"), ctx("Bad Key"));
    expect(res.status).toBe(401);
  });

  it("GET is 404 after delete; delete keeps runs, purgeHistory removes them", async () => {
    const kept = await (await putKey("keep")).json();
    await db.insert(workflowExecutions).values({
      workflowId: kept.id,
      userId: USER,
      organizationId: ORG_A,
      status: "success",
    });
    const del = await DELETE(
      new Request("http://x.test/x", { method: "DELETE" }),
      ctx("keep")
    );
    expect(del.status).toBe(204);
    const gone = await GET(new Request("http://x.test/x"), ctx("keep"));
    expect(gone.status).toBe(404);
    expect((await gone.json()).error).toBe("not_found");
    const runs =
      await queryClient`SELECT deleted_at FROM workflow_executions WHERE workflow_id = ${kept.id}`;
    expect(runs).toHaveLength(1);
    expect(runs[0].deleted_at).toBeNull();

    const purged = await (await putKey("purge")).json();
    await db.insert(workflowExecutions).values({
      workflowId: purged.id,
      userId: USER,
      organizationId: ORG_A,
      status: "success",
    });
    const res = await DELETE(
      new Request("http://x.test/x?purgeHistory=true", { method: "DELETE" }),
      ctx("purge")
    );
    expect(res.status).toBe(204);
    const purgedRuns =
      await queryClient`SELECT deleted_at FROM workflow_executions WHERE workflow_id = ${purged.id}`;
    expect(purgedRuns[0].deleted_at).not.toBeNull();

    const absent = await DELETE(
      new Request("http://x.test/x", { method: "DELETE" }),
      ctx("never-existed")
    );
    expect(absent.status).toBe(404);
  });

  it("another org's key is a 404 on get, put-as-create and delete", async () => {
    await putKey("theirs");
    auth.organizationId = ORG_B;
    const get = await GET(new Request("http://x.test/x"), ctx("theirs"));
    expect(get.status).toBe(404);
    const del = await DELETE(
      new Request("http://x.test/x", { method: "DELETE" }),
      ctx("theirs")
    );
    expect(del.status).toBe(404);
    const own = await putKey("theirs", { name: "mine" });
    expect(own.status).toBe(201);
    expect(await liveRows("theirs")).toBe(2);
  });

  it("PATCH by id honours If-Match and returns an ETag; without it behaves as before", async () => {
    auth.organizationId = ORG_A;
    const createRes = await create(
      new Request("http://x.test/api/workflows/create", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "wf", nodes, edges: [] }),
      })
    );
    expect(createRes.headers.get("ETag")).toBeTruthy();
    const { id, meta } = await createRes.json();
    const params = { params: Promise.resolve({ workflowId: id }) };
    const patchReq = (body: Json, headers: Record<string, string> = {}) =>
      new Request("http://x.test/p", {
        method: "PATCH",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      });

    const stale = await PATCH(
      patchReq({ name: "n" }, { "If-Match": '"stale"' }),
      params
    );
    expect(stale.status).toBe(412);
    expect((await stale.json()).currentEtag).toBe(meta.etag);
    const [row] =
      await queryClient`SELECT name FROM workflows WHERE id = ${id}`;
    expect(row.name).toBe("wf");

    const plain = await PATCH(patchReq({ name: "n1" }), params);
    expect(plain.status).toBe(200);
    const next = plain.headers.get("ETag");
    expect(next).toBeTruthy();

    const ok = await PATCH(
      patchReq({ name: "n2" }, { "If-Match": next ?? "" }),
      params
    );
    expect(ok.status).toBe(200);
  });

  it("concurrent PATCHes with the same If-Match: exactly one wins", async () => {
    const created = await (await putKey("patch-race")).json();
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        PATCH(
          new Request("http://x.test/p", {
            method: "PATCH",
            headers: {
              "content-type": "application/json",
              "If-Match": created.meta.etag,
            },
            body: JSON.stringify({ name: `n${i}` }),
          }),
          { params: Promise.resolve({ workflowId: created.id }) }
        )
      )
    );
    const statuses = results.map((r) => r.status);
    expect(statuses.filter((s) => s === 200)).toHaveLength(1);
    expect(statuses.filter((s) => s === 412)).toHaveLength(7);
  });

  it("GET by id sends an ETag to members only", async () => {
    const { id } = await (await putKey("pub")).json();
    await queryClient`UPDATE workflows SET visibility = 'public' WHERE id = ${id}`;
    const read = async (): Promise<Response> =>
      await getById(new Request("http://x.test/x"), {
        params: Promise.resolve({ workflowId: id }),
      });

    expect((await read()).headers.get("ETag")).toBeTruthy();

    access.hasFullAccess = false;
    access.canEdit = false;
    auth.organizationId = ORG_B;
    const outsider = await read();
    expect(outsider.headers.get("ETag")).toBeNull();
    expect((await outsider.json()).meta).toMatchObject({
      etag: null,
      contentHash: null,
    });

    auth.userId = "";
    auth.organizationId = "";
    const anonymous = await read();
    expect(anonymous.headers.get("ETag")).toBeNull();
    expect((await anonymous.json()).meta).toMatchObject({
      etag: null,
      contentHash: null,
    });
  });

  // Runs `run` after the gates and before the commit transaction opens.
  function beforeNextTransaction(run: () => Promise<unknown>): () => void {
    const real = appDb.transaction.bind(appDb);
    const spy = vi
      .spyOn(appDb, "transaction")
      .mockImplementationOnce(((...args: Parameters<typeof real>) =>
        run().then(() => real(...args))) as typeof real);
    return () => spy.mockRestore();
  }

  function patchById(
    id: string,
    body: Json,
    headers: Record<string, string> = {}
  ): Promise<Response> {
    return PATCH(
      new Request("http://x.test/p", {
        method: "PATCH",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      }),
      { params: Promise.resolve({ workflowId: id }) }
    ) as Promise<Response>;
  }

  function deleteKey(key: string, query = ""): Promise<Response> {
    return DELETE(
      new Request(`http://x.test/x${query}`, { method: "DELETE" }),
      ctx(key)
    );
  }

  async function rowOf(id: string): Promise<Json> {
    const [row] = await queryClient`SELECT * FROM workflows WHERE id = ${id}`;
    return row;
  }

  describe("the key is checked again under the lock", () => {
    it("a PUT does not overwrite a workflow renamed after the key was resolved", async () => {
      const old = await (await putKey("moved", { name: "old" })).json();
      hooks.afterAccess = () =>
        queryClient`UPDATE workflows SET key = 'moved-away' WHERE id = ${old.id}`;
      const res = await putKey("moved", { name: "after" });
      expect(res.status).toBe(201);
      expect((await res.json()).id).not.toBe(old.id);
      const row = await rowOf(old.id);
      expect(row.name).toBe("old");
      expect(row.key).toBe("moved-away");
    });

    it("a PUT does not overwrite a workflow renamed between the gates and the lock", async () => {
      const old = await (await putKey("late", { name: "old" })).json();
      const restore = beforeNextTransaction(
        () =>
          queryClient`UPDATE workflows SET key = 'late-away' WHERE id = ${old.id}`
      );
      const res = await putKey("late", { name: "after" });
      restore();
      expect(res.status).toBe(201);
      expect((await res.json()).id).not.toBe(old.id);
      expect((await rowOf(old.id)).name).toBe("old");
    });

    it("a PUT does not overwrite a workflow moved to another organization", async () => {
      const old = await (await putKey("elsewhere", { name: "old" })).json();
      const restore = beforeNextTransaction(
        () =>
          queryClient`UPDATE workflows SET organization_id = ${ORG_B} WHERE id = ${old.id}`
      );
      const res = await putKey("elsewhere", { name: "after" });
      restore();
      expect(res.status).toBe(201);
      const row = await rowOf(old.id);
      expect(row.name).toBe("old");
      expect(row.organization_id).toBe(ORG_B);
    });

    it("a PUT with If-Match on a key renamed away is a 412 and writes nothing", async () => {
      const old = await (await putKey("pinned-away", { name: "old" })).json();
      hooks.afterAccess = () =>
        queryClient`UPDATE workflows SET key = 'pinned-gone' WHERE id = ${old.id}`;
      const res = await putKey(
        "pinned-away",
        { name: "after" },
        { "If-Match": old.meta.etag }
      );
      expect(res.status).toBe(412);
      expect((await rowOf(old.id)).name).toBe("old");
      expect(await liveRows("pinned-away")).toBe(0);
    });

    it("a DELETE skips a workflow renamed after the key was resolved and purges none of its runs", async () => {
      const wf = await (await putKey("del-renamed")).json();
      await db.insert(workflowExecutions).values({
        workflowId: wf.id,
        userId: USER,
        organizationId: ORG_A,
        status: "success",
      });
      hooks.afterAccess = () =>
        queryClient`UPDATE workflows SET key = 'del-renamed-away' WHERE id = ${wf.id}`;
      const before = audit.count;
      const res = await deleteKey("del-renamed", "?purgeHistory=true");
      expect(res.status).toBe(404);
      expect((await rowOf(wf.id)).deleted_at).toBeNull();
      const runs =
        await queryClient`SELECT deleted_at FROM workflow_executions WHERE workflow_id = ${wf.id}`;
      expect(runs[0].deleted_at).toBeNull();
      expect(audit.count).toBe(before);
    });

    it("a DELETE of a workflow deleted meanwhile is a 404 that purges nothing", async () => {
      const wf = await (await putKey("del-twice")).json();
      await db.insert(workflowExecutions).values({
        workflowId: wf.id,
        userId: USER,
        organizationId: ORG_A,
        status: "success",
      });
      hooks.afterAccess = () =>
        queryClient`UPDATE workflows SET deleted_at = now() WHERE id = ${wf.id}`;
      const res = await deleteKey("del-twice", "?purgeHistory=true");
      expect(res.status).toBe(404);
      const runs =
        await queryClient`SELECT deleted_at FROM workflow_executions WHERE workflow_id = ${wf.id}`;
      expect(runs[0].deleted_at).toBeNull();
    });
  });

  describe("PATCH by id with If-Match under the lock", () => {
    it("is a 404 and writes nothing when the workflow was deleted after it was read", async () => {
      const wf = await (await putKey("patch-tomb")).json();
      spies.syncSchedule.mockClear();
      const restore = beforeNextTransaction(
        () =>
          queryClient`UPDATE workflows SET deleted_at = now() WHERE id = ${wf.id}`
      );
      const res = await patchById(
        wf.id,
        { name: "after", nodes },
        { "If-Match": wf.meta.etag }
      );
      restore();
      expect(res.status).toBe(404);
      expect((await rowOf(wf.id)).name).toBe("wf");
      expect(spies.syncSchedule).not.toHaveBeenCalled();
    });

    it("is a 412 when the row changed after the gates without moving the ETag", async () => {
      const wf = await (await putKey("patch-quiet")).json();
      const restore = beforeNextTransaction(
        () =>
          queryClient`UPDATE workflows SET deactivated_at = now() WHERE id = ${wf.id}`
      );
      const res = await patchById(
        wf.id,
        { enabled: true },
        { "If-Match": wf.meta.etag }
      );
      restore();
      expect(res.status).toBe(412);
      expect((await rowOf(wf.id)).enabled).toBe(false);
    });

    it("a PATCH without If-Match is still a single UPDATE with no transaction", async () => {
      const wf = await (await putKey("patch-plain")).json();
      const spy = vi.spyOn(appDb, "transaction");
      const res = await patchById(wf.id, { name: "plain" });
      const opened = spy.mock.calls.length;
      spy.mockRestore();
      expect(res.status).toBe(200);
      expect(opened).toBe(0);
      expect((await rowOf(wf.id)).name).toBe("plain");
    });
  });

  describe("PUT input limits and gates", () => {
    it("answers a 20k deep definition with 422 DEFINITION_TOO_DEEP and logs a user error", async () => {
      const deep = `${"[".repeat(20_000)}${"]".repeat(20_000)}`;
      const raw = `{"name":"wf","nodes":[{"id":"t1","type":"trigger","data":{"type":"trigger","label":"","config":{"triggerType":"Manual","deep":${deep}}}}],"edges":[]}`;
      const res = await PUT(
        new Request("http://x.test/api/workflows/by-key/deep", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: raw,
        }),
        ctx("deep")
      );
      expect(res.status).toBe(422);
      const body = await res.json();
      expect(body.error).toBe("NON_CANONICAL_DEFINITION");
      expect(body.issues[0].code).toBe("DEFINITION_TOO_DEEP");
      expect(spies.userError).toHaveBeenCalledTimes(1);
      expect(spies.systemError).not.toHaveBeenCalled();
      expect(await liveRows("deep")).toBe(0);
    });

    it("answers a deep condition the sanitizer cannot walk with 422 too, and logs it once", async () => {
      const group = `${'{"rules":['.repeat(20_000)}${"]}".repeat(20_000)}`;
      const raw = `{"name":"wf","nodes":[{"id":"t1","type":"trigger","position":{"x":0,"y":0},"data":{"type":"trigger","label":"Manual","config":{"triggerType":"Manual"}}},{"id":"c1","type":"action","position":{"x":272,"y":0},"data":{"type":"action","label":"x","config":{"actionType":"Condition","conditionConfig":{"group":${group}}}}}],"edges":[]}`;
      const res = await PUT(
        new Request("http://x.test/api/workflows/by-key/deep2", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: raw,
        }),
        ctx("deep2")
      );
      expect(res.status).toBe(422);
      expect((await res.json()).issues[0].code).toBe("DEFINITION_TOO_DEEP");
      expect(spies.userError).toHaveBeenCalledTimes(1);
      expect(spies.systemError).not.toHaveBeenCalled();
    });

    it("rejects a body over 1 MiB with 413 before reading it", async () => {
      const res = await PUT(
        new Request("http://x.test/api/workflows/by-key/big", {
          method: "PUT",
          headers: {
            "content-type": "application/json",
            "content-length": "2000000",
          },
          body: JSON.stringify({ name: "wf", nodes, edges: [] }),
        }),
        ctx("big")
      );
      expect(res.status).toBe(413);
      expect(await liveRows("big")).toBe(0);
    });

    it("create and replace both reject a template token that does not parse", async () => {
      const badNodes = [
        trigger,
        {
          id: "a",
          type: "action",
          position: { x: 272, y: 0 },
          data: {
            type: "action",
            label: "Say",
            config: {
              actionType: "discord/send-message",
              discordMessage: "{{@trigger.input.ts}}",
            },
          },
        },
      ];
      const badEdges = [{ id: "e1", source: "t1", target: "a" }];
      const created = await putKey("tpl", {
        nodes: badNodes,
        edges: badEdges,
      });
      expect(created.status).toBe(400);
      const createdBody = await created.json();
      expect(createdBody.error).toBe("INVALID_TEMPLATE_SYNTAX");
      expect(await liveRows("tpl")).toBe(0);

      await putKey("tpl");
      const replaced = await putKey("tpl", {
        nodes: badNodes,
        edges: badEdges,
      });
      expect(replaced.status).toBe(400);
      expect(await replaced.json()).toEqual(createdBody);
    });

    it("runs the strict check once per PUT", async () => {
      await putKey("strict-once");
      spies.findStrictIssues.mockClear();
      spies.enforceStrict.mockClear();
      const res = await putKey("strict-once", { name: "second" });
      expect(res.status).toBe(200);
      expect(spies.findStrictIssues).toHaveBeenCalledTimes(1);
      expect(spies.enforceStrict).not.toHaveBeenCalled();
    });

    it("answers errors in the error envelope", async () => {
      const bad = await PUT(
        new Request("http://x.test/x", { method: "PUT", body: "not json" }),
        ctx("envelope")
      );
      expect(bad.status).toBe(400);
      const body = await bad.json();
      expect(body).toMatchObject({ error: "invalid_input" });
      expect(typeof body.detail).toBe("string");
      expect(typeof body.request_id).toBe("string");
      expect(bad.headers.get("x-request-id")).toBe(body.request_id);

      const missing = await GET(new Request("http://x.test/x"), ctx("nothing"));
      expect(missing.status).toBe(404);
      expect((await missing.json()).request_id).toBeTruthy();
    });

    it("answers KEY_CONFLICT when the create keeps losing the key race", async () => {
      const spy = vi.spyOn(appDb, "insert").mockImplementation((() => {
        throw Object.assign(new Error("duplicate"), {
          code: "23505",
          constraint_name: "idx_workflows_org_key",
        });
      }) as unknown as typeof appDb.insert);
      const res = await putKey("always-raced");
      spy.mockRestore();
      expect(res.status).toBe(409);
      expect((await res.json()).error).toBe("KEY_CONFLICT");
    });
  });

  describe("weak ETags", () => {
    it("accepts a weakened If-Match on PUT by key and on PATCH by id", async () => {
      const created = await (await putKey("weak")).json();
      const put = await putKey(
        "weak",
        { name: "n2" },
        { "If-Match": `W/${created.meta.etag}` }
      );
      expect(put.status).toBe(200);
      expect(put.headers.get("ETag")).not.toMatch(/^W\//);
      const next = (await put.json()).meta.etag;
      const patched = await patchById(
        created.id,
        { name: "n3" },
        { "If-Match": `W/${next}` }
      );
      expect(patched.status).toBe(200);
    });

    it("still refuses a weakened ETag that differs", async () => {
      await putKey("weak-stale");
      const res = await putKey(
        "weak-stale",
        { name: "x" },
        { "If-Match": 'W/"stale"' }
      );
      expect(res.status).toBe(412);
    });
  });

  describe("endpoint labels and the listing version", () => {
    function scheduleEndpoints(): unknown[] {
      return spies.syncSchedule.mock.calls.map((call) => call[2]);
    }

    it("labels schedule sync and logs with the route that saved", async () => {
      const wf = await (await putKey("label")).json();
      spies.syncSchedule.mockClear();
      await putKey("label", { name: "again" });
      expect(scheduleEndpoints()).toEqual(["/api/workflows/by-key/[...key]"]);
      spies.syncSchedule.mockClear();
      await patchById(wf.id, { nodes });
      expect(scheduleEndpoints()).toEqual(["/api/workflows/[workflowId]"]);
    });

    async function listedWorkflow(key: string): Promise<string> {
      const { id } = await (await putKey(key)).json();
      await queryClient`UPDATE workflows SET is_listed = true, listed_slug = ${`slug-${key}`}, input_schema = '{"type":"object"}'::jsonb WHERE id = ${id}`;
      return id;
    }

    async function listingVersion(id: string): Promise<number> {
      return (await rowOf(id)).listing_version;
    }

    it("a PUT that only renames a listed workflow keeps its listing version, as a PATCH does", async () => {
      const id = await listedWorkflow("listed-rename");
      const start = await listingVersion(id);
      const renamed = await putKey("listed-rename", { name: "renamed" });
      expect(renamed.status).toBe(200);
      expect(await listingVersion(id)).toBe(start);
      const patched = await patchById(id, { name: "renamed again" });
      expect(patched.status).toBe(200);
      expect(await listingVersion(id)).toBe(start);
    });

    it("a PUT that changes the definition of a listed workflow bumps it", async () => {
      const id = await listedWorkflow("listed-edit");
      const start = await listingVersion(id);
      const res = await putKey("listed-edit", {
        name: "wf",
        nodes: [
          {
            ...trigger,
            data: { ...trigger.data, label: "Edited" },
          },
        ],
      });
      expect(res.status).toBe(200);
      expect(await listingVersion(id)).toBe(start + 1);
    });
  });

  it("a PUT that only moves nodes is a no-op", async () => {
    const created = await (await putKey("moves")).json();
    const before = await counts(created.id);
    const moved = await putKey("moves", {
      nodes: [{ ...trigger, position: { x: 500, y: 300 } }],
    });
    expect(moved.status).toBe(200);
    expect((await moved.json()).changed).toBe(false);
    expect((await counts(created.id)).updatedAt).toBe(before.updatedAt);
    expect((await counts(created.id)).history).toBe(before.history);
  });

  it("runs kept by a delete stay stored but the deleted workflow reads as hidden", async () => {
    const wf = await (await putKey("kept-hidden")).json();
    await db.insert(workflowExecutions).values({
      workflowId: wf.id,
      userId: USER,
      organizationId: ORG_A,
      status: "success",
    });
    expect((await deleteKey("kept-hidden")).status).toBe(204);
    const { getWorkflowAccess } = await vi.importActual<
      typeof import("@/lib/workflow/access")
    >("@/lib/workflow/access");
    const row = await rowOf(wf.id);
    const access = await getWorkflowAccess(
      {
        userId: USER,
        organizationId: row.organization_id,
        isAnonymous: false,
        deletedAt: row.deleted_at,
      },
      { userId: USER, organizationId: ORG_A, authMethod: "session" }
    );
    expect(access.isDeleted).toBe(true);
    const runs =
      await queryClient`SELECT id FROM workflow_executions WHERE workflow_id = ${wf.id} AND deleted_at IS NULL`;
    expect(runs).toHaveLength(1);
  });

  describe("Send as Bundle checks on a PUT", () => {
    beforeEach(() => {
      vi.stubEnv("BUNDLE_SEND_ROLLOUT", `orgs:${ORG_A}`);
      vi.stubEnv("BUNDLE_SEARCHER_PRIVATE_KEY", `0x${"33".repeat(32)}`);
    });
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it("a create refuses a bundle step wired into a nested For Each", async () => {
      const wf = nestedBundleWorkflow();
      const res = await putKey("bundle-new", wf as Json);
      expect(res.status).toBe(422);
      expect(JSON.stringify(await res.json())).toContain(NESTED_LOOP);
      expect(await liveRows("bundle-new")).toBe(0);
    });

    it("a replace that changes only the edges checks them against the saved nodes", async () => {
      const wf = nestedBundleWorkflow();
      const created = await putKey("bundle-edges", {
        nodes: wf.nodes,
        edges: [],
      });
      expect(created.status).toBe(201);
      const id = (await created.json()).id;
      const nested = await putKey("bundle-edges", wf as Json);
      expect(nested.status).toBe(422);
      expect(JSON.stringify(await nested.json())).toContain(NESTED_LOOP);
      expect((await rowOf(id)).edges).toEqual([]);
    });
  });

  describe("a PUT that changes one scalar writes", () => {
    it.each(["projectId", "tagId", "description"])(
      "%s alone",
      async (field) => {
        const [project] = await db
          .insert(projects)
          .values({ name: "p", organizationId: ORG_A, userId: USER })
          .returning();
        const [tag] = await db
          .insert(tags)
          .values({
            name: "t",
            color: "#000000",
            organizationId: ORG_A,
            userId: USER,
          })
          .returning();
        const values: Json = {
          projectId: project.id,
          tagId: tag.id,
          description: "new text",
        };
        const key = `scalar-${field.toLowerCase()}`;
        const created = await (await putKey(key)).json();
        const before = await counts(created.id);
        await new Promise((r) => setTimeout(r, 15));
        const res = await putKey(key, { [field]: values[field] });
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.changed).toBe(true);
        expect(body[field]).toBe(values[field]);
        expect((await counts(created.id)).updatedAt).toBeGreaterThan(
          before.updatedAt
        );
      }
    );
  });

  describe("which gates a replace runs", () => {
    const discord = (config: Json): Json => ({
      id: "d1",
      type: "action",
      position: { x: 272, y: 0 },
      data: {
        type: "action",
        label: "Say",
        config: { actionType: "discord/send-message", ...config },
      },
    });
    const wire = [{ id: "e1", source: "t1", target: "d1" }];
    async function foreignIntegration(): Promise<string> {
      await queryClient`INSERT INTO integrations (id, created_by, organization_id, name, type, config) VALUES ('int_foreign_2927', ${USER}, ${ORG_B}, 'd', 'discord', '{}'::jsonb) ON CONFLICT DO NOTHING`;
      return "int_foreign_2927";
    }

    it("refuses changed nodes with an unavailable integration", async () => {
      await putKey("gate-int");
      const foreign = { id: await foreignIntegration() };
      const res = await putKey("gate-int", {
        nodes: [
          trigger,
          discord({
            discordMessage: "hi",
            integrationId: foreign.id,
          }),
        ],
        edges: wire,
      });
      expect(res.status).toBe(403);
      expect((await res.json()).error).toBe(
        "Invalid integration references in workflow"
      );
    });

    it("refuses changed nodes the plan does not allow", async () => {
      await putKey("gate-plan");
      spies.plan.mockResolvedValueOnce({
        blocked: true,
        response: new Response(null, { status: 402 }),
        violations: [],
        body: {
          error: "upgrade",
          code: "upgrade_required",
          violations: [
            {
              featureId: "f",
              featureName: "F",
              requiredPlan: "pro",
              actionType: "discord/send-message",
              nodeIds: ["d1"],
            },
          ],
        },
      } as never);
      const res = await putKey("gate-plan", {
        nodes: [trigger, discord({ discordMessage: "hi" })],
        edges: wire,
      });
      expect(res.status).toBe(402);
    });

    it("refuses changed nodes with an invalid action configuration", async () => {
      await putKey("gate-config");
      const res = await putKey("gate-config", {
        nodes: [trigger, discord({ Message: "x" })],
        edges: wire,
      });
      expect(res.status).toBe(422);
      expect((await res.json()).error).toBe("INVALID_ACTION_CONFIG");
    });

    it("does not run the node gates when only a scalar changes", async () => {
      const created = await (await putKey("gate-skip")).json();
      const badConfig = discord({
        Message: "x",
        integrationId: await foreignIntegration(),
      });
      await queryClient`UPDATE workflows SET nodes = ${JSON.stringify([trigger, badConfig])}::jsonb, edges = ${JSON.stringify(wire)}::jsonb WHERE id = ${created.id}`;
      spies.plan.mockClear();
      const res = await putKey("gate-skip", {
        name: "renamed",
        nodes: [trigger, badConfig],
        edges: wire,
      });
      expect(res.status).toBe(200);
      expect((await res.json()).name).toBe("renamed");
      expect(spies.plan).not.toHaveBeenCalled();
    });

    it("does not re-run the plan gate when only enabled turns on", async () => {
      await putKey("gate-enable");
      spies.plan.mockClear();
      const res = await putKey("gate-enable", { enabled: true });
      expect(res.status).toBe(200);
      expect(spies.plan).not.toHaveBeenCalled();
    });
  });

  describe("turning a workflow on restarts its schedule clock", () => {
    async function seedSchedule(id: string): Promise<void> {
      await queryClient`INSERT INTO workflow_schedules (id, workflow_id, cron_expression, updated_at) VALUES (${`sched-${id}`}, ${id}, '0 * * * *', '2000-01-01')`;
    }

    async function scheduleTouched(id: string): Promise<boolean> {
      const [row] =
        await queryClient`SELECT updated_at > '2001-01-01' AS touched FROM workflow_schedules WHERE workflow_id = ${id}`;
      return row.touched;
    }

    it("in a PATCH with If-Match", async () => {
      const wf = await (await putKey("clock-patch")).json();
      await seedSchedule(wf.id);
      spies.syncSchedule.mockImplementationOnce(() => Promise.resolve());
      const res = await patchById(
        wf.id,
        { enabled: true },
        { "If-Match": wf.meta.etag }
      );
      expect(res.status).toBe(200);
      expect(await scheduleTouched(wf.id)).toBe(true);
    });

    it("in a PUT replace", async () => {
      const wf = await (await putKey("clock-put")).json();
      await seedSchedule(wf.id);
      spies.syncSchedule.mockImplementationOnce(() => Promise.resolve());
      const res = await putKey("clock-put", { enabled: true });
      expect(res.status).toBe(200);
      expect(await scheduleTouched(wf.id)).toBe(true);
    });

    it("not when the workflow stays off", async () => {
      const wf = await (await putKey("clock-off")).json();
      await seedSchedule(wf.id);
      spies.syncSchedule.mockImplementationOnce(() => Promise.resolve());
      await putKey("clock-off", { name: "renamed" });
      expect(await scheduleTouched(wf.id)).toBe(false);
    });
  });

  describe("error bodies keep their contract shapes", () => {
    it("400 INVALID_KEY is { error, message }", async () => {
      const res = await GET(new Request("http://x.test/x"), ctx("Bad"));
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(Object.keys(body).sort()).toEqual(["error", "message"]);
      expect(body.error).toBe("INVALID_KEY");
    });

    it("409, 412 and 422 are not wrapped in the envelope", async () => {
      const created = await (await putKey("shapes")).json();
      const stale = await (
        await putKey("shapes", { name: "x" }, { "If-Match": '"stale"' })
      ).json();
      expect(Object.keys(stale).sort()).toEqual([
        "currentEtag",
        "error",
        "message",
      ]);
      expect(stale.error).toBe("PRECONDITION_FAILED");
      expect(stale.currentEtag).toBe(created.meta.etag);

      const spy = vi.spyOn(appDb, "insert").mockImplementation((() => {
        throw Object.assign(new Error("duplicate"), {
          code: "23505",
          constraint_name: "idx_workflows_org_key",
        });
      }) as unknown as typeof appDb.insert);
      const conflict = await (await putKey("shapes-raced")).json();
      spy.mockRestore();
      expect(Object.keys(conflict).sort()).toEqual(["error", "message"]);
      expect(conflict.error).toBe("KEY_CONFLICT");

      const canon = await (
        await putKey("shapes", {
          nodes: [
            trigger,
            {
              id: "c1",
              type: "action",
              position: { x: 1, y: 1 },
              data: {
                type: "action",
                label: "Check",
                config: {
                  actionType: "Condition",
                  conditionConfig: {
                    group: {
                      id: "g",
                      logic: "AND",
                      rules: [
                        {
                          id: "r",
                          leftOperand: "a",
                          operator: "equals",
                          rightOperand: "1",
                        },
                      ],
                    },
                  },
                },
              },
            },
          ],
          edges: [{ id: "e1", source: "t1", target: "c1" }],
        })
      ).json();
      expect(Object.keys(canon).sort()).toEqual(["error", "issues", "message"]);
      expect(canon.error).toBe("NON_CANONICAL_DEFINITION");
    });

    it("400, 404 and 503 use the envelope", async () => {
      const bad = await (
        await PUT(
          new Request("http://x.test/x", { method: "PUT", body: "{" }),
          ctx("env")
        )
      ).json();
      expect(Object.keys(bad).sort()).toEqual([
        "detail",
        "error",
        "request_id",
      ]);
      const created = await (await putKey("env-busy")).json();
      const real = appDb.transaction.bind(appDb);
      const spy = vi
        .spyOn(appDb, "transaction")
        .mockImplementation(((...args: Parameters<typeof real>) =>
          queryClient`UPDATE workflows SET updated_at = updated_at + interval '1 second' WHERE id = ${created.id}`.then(
            () => real(...args)
          )) as typeof real);
      const busy = await putKey("env-busy", { name: "mine" });
      spy.mockRestore();
      expect(busy.status).toBe(503);
      const body = await busy.json();
      expect(body.error).toBe("WRITE_CONTENTION");
      expect(Object.keys(body).sort()).toEqual([
        "detail",
        "error",
        "request_id",
      ]);
    }, 20_000);
  });

  it("a repeated PUT of a send-mode step is a no-op", async () => {
    const writeNode = {
      id: "w1",
      type: "action",
      position: { x: 272, y: 0 },
      data: {
        type: "action",
        label: "Write",
        config: {
          actionType: "web3/write-contract",
          network: "1",
          contractAddress: "0x0000000000000000000000000000000000000001",
          abi: '[{"type":"function","name":"ping","inputs":[],"outputs":[],"stateMutability":"nonpayable"}]',
          abiFunction: "ping",
          functionArgs: "[]",
        },
      },
    };
    const body = {
      nodes: [trigger, writeNode],
      edges: [{ id: "e1", source: "t1", target: "w1" }],
    };
    const first = await (await putKey("repeat-send", body)).json();
    const again = await (await putKey("repeat-send", body)).json();
    expect(again.changed).toBe(false);
    expect(again.meta.etag).toBe(first.meta.etag);
  });
});
