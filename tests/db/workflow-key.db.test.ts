import "dotenv/config";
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

const { auth, access } = vi.hoisted(() => ({
  auth: { userId: "", organizationId: "" },
  access: { hasFullAccess: true, canEdit: true, isDeleted: false },
}));

vi.mock("@/lib/middleware/auth-helpers", () => ({
  getDualAuthContext: () => Promise.resolve({ ...auth, authMethod: "session" }),
  authFailureResponse: () => new Response(null, { status: 401 }),
}));
// security_audit_log is append-only, so a real audit write would block cleanup.
vi.mock("@/lib/security/audit-log", () => ({
  recordAuditEvent: vi.fn(() => Promise.resolve()),
  buildAuditMetadata: vi.fn(() => ({})),
}));
vi.mock("@/lib/middleware/require-scope", () => ({ requireScope: () => null }));
vi.mock("@/lib/workflow/access", () => ({
  getWorkflowAccess: () => Promise.resolve({ ...access }),
}));

import { POST as duplicate } from "@/app/api/workflows/[workflowId]/duplicate/route";
import { GET as getById, PATCH } from "@/app/api/workflows/[workflowId]/route";
import { POST as create } from "@/app/api/workflows/create/route";
import { GET as list } from "@/app/api/workflows/route";
import { organization, users } from "@/lib/db/schema";

const DATABASE_URL = process.env.DATABASE_URL ?? "";
const TEST_DB_NAME = /_test(_\w+)?$/;
const PREFIX = "test_wf_key_";
const USER = `${PREFIX}user`;
const ORG_A = `${PREFIX}org_a`;
const ORG_B = `${PREFIX}org_b`;

const triggerOnly = [
  {
    id: "t1",
    type: "trigger",
    position: { x: 0, y: 0 },
    data: {
      label: "Manual",
      type: "trigger",
      config: { triggerType: "Manual" },
      status: "idle",
    },
  },
];

function post(url: string, body: unknown): Request {
  return new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function patch(body: unknown): Request {
  return new Request("http://x.test/api/workflows/id", {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("workflow key", () => {
  let queryClient: ReturnType<typeof postgres>;
  let db: ReturnType<typeof drizzle>;

  async function cleanup(): Promise<void> {
    await queryClient`DELETE FROM workflow_history WHERE workflow_id IN (SELECT id FROM workflows WHERE user_id = ${USER})`;
    await queryClient`DELETE FROM workflow_schedules WHERE workflow_id IN (SELECT id FROM workflows WHERE user_id = ${USER})`;
    await queryClient`DELETE FROM workflows WHERE user_id = ${USER}`;
    await queryClient`DELETE FROM organization WHERE id LIKE ${`${PREFIX}%`}`;
    await queryClient`DELETE FROM users WHERE id LIKE ${`${PREFIX}%`}`;
  }

  async function createWorkflow(
    key?: string | null,
    org = ORG_A
  ): Promise<Response> {
    auth.organizationId = org;
    return await create(
      post("http://x.test/api/workflows/create", {
        name: "wf",
        nodes: triggerOnly,
        edges: [],
        ...(key === undefined ? {} : { key }),
      })
    );
  }

  async function patchKey(id: string, body: unknown): Promise<Response> {
    return await PATCH(patch(body), {
      params: Promise.resolve({ workflowId: id }),
    });
  }

  async function keysInOrgA(query: string): Promise<(string | null)[]> {
    auth.organizationId = ORG_A;
    const res = await list(new Request(`http://x.test/api/workflows${query}`));
    const rows = (await res.json()) as { key: string | null }[];
    return rows.map((r) => r.key).sort();
  }

  beforeAll(async () => {
    const dbName = new URL(DATABASE_URL).pathname.slice(1);
    if (!TEST_DB_NAME.test(dbName)) {
      throw new Error(`Refusing to run against database "${dbName}"`);
    }
    queryClient = postgres(DATABASE_URL, { max: 2 });
    db = drizzle(queryClient);
    await cleanup();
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
    auth.userId = USER;
    auth.organizationId = ORG_A;
    await queryClient`DELETE FROM workflow_history WHERE workflow_id IN (SELECT id FROM workflows WHERE user_id = ${USER})`;
    await queryClient`DELETE FROM workflow_schedules WHERE workflow_id IN (SELECT id FROM workflows WHERE user_id = ${USER})`;
    await queryClient`DELETE FROM workflows WHERE user_id = ${USER}`;
  });

  afterAll(async () => {
    await cleanup();
    await queryClient.end();
  });

  it("creates with a key and returns it; null when unset", async () => {
    const keyed = await createWorkflow("acme/sweep");
    expect(keyed.status).toBe(200);
    expect((await keyed.json()).key).toBe("acme/sweep");

    const plain = await createWorkflow();
    expect((await plain.json()).key).toBeNull();
  });

  it("rejects a malformed key with 400", async () => {
    const res = await createWorkflow("Bad Key");
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("INVALID_KEY");
  });

  it("answers 409 KEY_CONFLICT on a duplicate key in the org", async () => {
    await createWorkflow("dup");
    const res = await createWorkflow("dup");
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe("KEY_CONFLICT");
  });

  it("allows the same key in another org", async () => {
    await createWorkflow("shared");
    const res = await createWorkflow("shared", ORG_B);
    expect(res.status).toBe(200);
  });

  it("PATCH sets, changes, leaves and clears the key", async () => {
    const { id } = await (await createWorkflow()).json();

    const set = await patchKey(id, { key: "one" });
    expect((await set.json()).key).toBe("one");

    const changed = await patchKey(id, { key: "two" });
    expect((await changed.json()).key).toBe("two");

    const untouched = await patchKey(id, { name: "renamed" });
    expect((await untouched.json()).key).toBe("two");

    const cleared = await patchKey(id, { key: null });
    expect((await cleared.json()).key).toBeNull();
  });

  it("PATCH to a taken key is 409 and writes nothing", async () => {
    await createWorkflow("taken");
    const { id } = await (await createWorkflow("mine")).json();

    const res = await patchKey(id, { key: "taken", name: "changed" });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe("KEY_CONFLICT");

    const [row] =
      await queryClient`SELECT key, name FROM workflows WHERE id = ${id}`;
    expect(row).toMatchObject({ key: "mine", name: "wf" });
  });

  it("PATCH rejects a malformed key with 400", async () => {
    const { id } = await (await createWorkflow()).json();
    const res = await patchKey(id, { key: "UPPER" });
    expect(res.status).toBe(400);
  });

  it("a soft-deleted workflow does not hold its key", async () => {
    const { id } = await (await createWorkflow("reuse")).json();
    await queryClient`UPDATE workflows SET deleted_at = now() WHERE id = ${id}`;

    const res = await createWorkflow("reuse");
    expect(res.status).toBe(200);
  });

  it("filters the list by exact key and by prefix, escaping wildcards", async () => {
    for (const key of ["acme/a", "acme/b", "acmex", "a_b", "axb"]) {
      await createWorkflow(key);
    }
    // A key the format would refuse, to prove a literal % in a prefix is escaped.
    const { id } = await (await createWorkflow()).json();
    await queryClient`UPDATE workflows SET key = 'p%raw' WHERE id = ${id}`;

    expect(await keysInOrgA("?key=acme/a")).toEqual(["acme/a"]);
    expect(await keysInOrgA("?keyPrefix=acme/")).toEqual(["acme/a", "acme/b"]);
    expect(await keysInOrgA("?keyPrefix=a_")).toEqual(["a_b"]);
    expect(await keysInOrgA("?keyPrefix=p%25")).toEqual(["p%raw"]);
    expect(await keysInOrgA("?keyPrefix=%25")).toEqual([]);
    expect(await keysInOrgA("")).toHaveLength(6);
  });

  it("the list never crosses orgs", async () => {
    await createWorkflow("scoped", ORG_B);
    expect(await keysInOrgA("?key=scoped")).toEqual([]);
  });

  it("duplicate does not copy the key", async () => {
    const { id } = await (await createWorkflow("original")).json();
    auth.organizationId = ORG_A;
    const res = await duplicate(
      post("http://x.test/api/workflows/id/duplicate", {}),
      { params: Promise.resolve({ workflowId: id }) }
    );
    expect(res.status).toBe(200);
    expect((await res.json()).key).toBeNull();
  });

  it("GET by id shows the key to the owner but not to other readers", async () => {
    const { id } = await (await createWorkflow("private-handle")).json();
    await queryClient`UPDATE workflows SET visibility = 'public' WHERE id = ${id}`;
    const read = async (): Promise<Record<string, unknown>> =>
      await (
        await getById(new Request("http://x.test/api/workflows/id"), {
          params: Promise.resolve({ workflowId: id }),
        })
      ).json();

    expect((await read()).key).toBe("private-handle");

    access.hasFullAccess = false;
    access.canEdit = false;
    auth.organizationId = ORG_B;
    expect((await read()).key).toBeNull();

    auth.userId = "";
    auth.organizationId = "";
    expect((await read()).key).toBeNull();
  });

  it("a slug collision on PATCH still answers the slug error", async () => {
    const first = await (await createWorkflow()).json();
    const second = await (await createWorkflow("some-key")).json();
    const ok = await patchKey(first.id, { listedSlug: "taken-slug" });
    expect(ok.status).toBe(200);

    const res = await patchKey(second.id, { listedSlug: "taken-slug" });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("slug");
  });
});
