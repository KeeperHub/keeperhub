import "dotenv/config";
import { eq } from "drizzle-orm";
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
// tests/setup.ts globally mocks @/lib/db; the sync needs the real one.
vi.unmock("@/lib/db");

const { repo, checks, auth, hooks, session } = vi.hoisted(() => ({
  // Runs once while the sync reads a file, to change things under it.
  hooks: { duringRead: undefined as (() => Promise<void>) | undefined },
  session: { userId: "" },
  // path -> file text; the commit sha changes with every edit.
  repo: { files: new Map<string, string>(), sha: "sha-1" },
  checks: [] as {
    name: string;
    conclusion: string;
    title: string;
    summary: string;
  }[],
  auth: { userId: "", organizationId: "" },
}));

vi.mock("@/lib/github/app", () => {
  const names = new Map<number, string>();
  let next = 1;
  return {
    getGitHubAppConfig: () => ({ appId: "1", webhookSecret: "s" }),
    installationToken: () => Promise.resolve("token"),
    getBranchHead: () => Promise.resolve(repo.sha),
    getTree: () =>
      Promise.resolve({
        truncated: false,
        entries: [...repo.files.keys()].map((path) => ({
          path,
          type: "blob",
          sha: `${path}@${repo.sha}`,
          size: 10,
        })),
      }),
    getBlobText: async (_token: string, _repo: string, sha: string) => {
      const text = repo.files.get(sha.split("@")[0]) ?? "";
      const hook = hooks.duringRead;
      hooks.duringRead = undefined;
      await hook?.();
      return text;
    },
    getRepository: (_token: string, id: number) =>
      Promise.resolve({
        id,
        full_name: "acme/workflows",
        default_branch: "main",
        private: true,
      }),
    listInstallationRepositories: () =>
      Promise.resolve([
        {
          id: 7,
          full_name: "acme/workflows",
          default_branch: "main",
          private: true,
        },
      ]),
    createCheckRun: (_t: string, _r: string, _sha: string, name: string) => {
      const id = next++;
      names.set(id, name);
      return Promise.resolve(id);
    },
    completeCheckRun: (
      _t: string,
      _r: string,
      id: number,
      conclusion: string,
      output: { title: string; summary: string }
    ) => {
      checks.push({ name: names.get(id) ?? "", conclusion, ...output });
      return Promise.resolve();
    },
  };
});
// security_audit_log is append-only, so a real audit write would block cleanup.
vi.mock("@/lib/security/audit-log", () => ({
  recordAuditEvent: vi.fn(() => Promise.resolve()),
  buildAuditMetadata: vi.fn(() => ({})),
}));
vi.mock("@/lib/middleware/auth-helpers", () => ({
  getDualAuthContext: () =>
    Promise.resolve({ ...auth, authMethod: "session", apiKeyId: null }),
  getDualCreatorContext: () =>
    Promise.resolve({ ...auth, authMethod: "session", apiKeyId: null }),
  authFailureResponse: () => new Response(null, { status: 401 }),
}));
vi.mock("@/lib/middleware/require-scope", () => ({ requireScope: () => null }));
vi.mock("@/lib/auth", () => ({
  auth: {
    api: {
      getSession: () => Promise.resolve({ user: { id: session.userId } }),
    },
  },
}));

import { PUT as putGitHub } from "@/app/api/organizations/[organizationId]/github/route";
import { PATCH } from "@/app/api/workflows/[workflowId]/route";
import { PUT } from "@/app/api/workflows/by-key/[...key]/route";
import {
  githubConnections,
  member,
  organization,
  users,
} from "@/lib/db/schema";
import { planPullRequest, syncConnection } from "@/lib/github/sync";
import { assertTestDatabase } from "../utils/assert-test-database";

const DATABASE_URL = process.env.DATABASE_URL ?? "";
const PREFIX = "test_gh_sync_";
const USER = `${PREFIX}user`;
const ORG = `${PREFIX}org`;
const CONNECTION = `${PREFIX}conn`;

const nodes = [
  {
    id: "t1",
    type: "trigger",
    position: { x: 0, y: 0 },
    data: {
      type: "trigger",
      label: "Manual",
      config: { triggerType: "Manual" },
    },
  },
];

function file(name: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ name, nodes, edges: [], ...extra });
}

// The editor's export: name and description sit under `workflow`.
function exported(name: string): string {
  return JSON.stringify({
    version: 1,
    exportedAt: new Date().toISOString(),
    workflow: { name, description: "from export" },
    nodes,
    edges: [],
    integrationBindings: [],
  });
}

describe("GitHub sync", () => {
  let sql: ReturnType<typeof postgres>;
  let db: ReturnType<typeof drizzle>;

  async function wipe(): Promise<void> {
    await sql`DELETE FROM github_managed_workflows WHERE connection_id = ${CONNECTION}`;
    await sql`DELETE FROM workflow_history WHERE workflow_id IN (SELECT id FROM workflows WHERE organization_id = ${ORG})`;
    await sql`DELETE FROM workflow_schedules WHERE workflow_id IN (SELECT id FROM workflows WHERE organization_id = ${ORG})`;
    await sql`DELETE FROM workflows WHERE organization_id = ${ORG}`;
    await sql`UPDATE github_connections SET sync_lease_id = NULL, sync_started_at = NULL, sync_requested = false, last_sync_summary = NULL, branch = 'main', folder = 'keeperhub' WHERE id = ${CONNECTION}`;
  }

  async function workflow(
    key: string
  ): Promise<Record<string, unknown> | undefined> {
    const [row] =
      await sql`SELECT w.id, w.name, w.description, w.enabled, m.path FROM workflows w LEFT JOIN github_managed_workflows m ON m.workflow_id = w.id WHERE w.organization_id = ${ORG} AND w.key = ${key} AND w.deleted_at IS NULL`;
    return row;
  }

  async function lastSummary(): Promise<Record<string, unknown>> {
    const [row] =
      await sql`SELECT last_sync_status, last_sync_summary, last_sync_sha FROM github_connections WHERE id = ${CONNECTION}`;
    return row;
  }

  beforeAll(async () => {
    assertTestDatabase(DATABASE_URL);
    sql = postgres(DATABASE_URL, { max: 5 });
    db = drizzle(sql);
    await sql`DELETE FROM github_connections WHERE id = ${CONNECTION}`;
    await sql`DELETE FROM workflows WHERE organization_id = ${ORG}`;
    await sql`DELETE FROM organization WHERE id = ${ORG}`;
    await sql`DELETE FROM users WHERE id = ${USER}`;
    await db.insert(users).values({
      id: USER,
      email: `${USER}@gh.test`,
      emailVerified: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db
      .insert(organization)
      .values({ id: ORG, name: ORG, slug: ORG, createdAt: new Date() });
    await db.insert(member).values({
      id: `${PREFIX}member`,
      organizationId: ORG,
      userId: USER,
      role: "admin",
      createdAt: new Date(),
    });
    await db.insert(githubConnections).values({
      id: CONNECTION,
      organizationId: ORG,
      installationId: 42,
      accountLogin: "acme",
      repositoryId: 7,
      repositoryFullName: "acme/workflows",
      branch: "main",
      folder: "keeperhub",
      connectedByUserId: USER,
    });
  });

  beforeEach(async () => {
    await wipe();
    repo.files.clear();
    repo.sha = "sha-1";
    checks.length = 0;
    hooks.duringRead = undefined;
    session.userId = USER;
    auth.userId = USER;
    auth.organizationId = ORG;
  });

  afterAll(async () => {
    await wipe();
    await sql`DELETE FROM github_connections WHERE id = ${CONNECTION}`;
    await sql`DELETE FROM organization WHERE id = ${ORG}`;
    await sql`DELETE FROM users WHERE id = ${USER}`;
    await sql.end();
  });

  it("creates a workflow per file, keyed by its path, and marks them managed", async () => {
    repo.files.set("keeperhub/ops/rebalance.json", file("Rebalance"));
    repo.files.set("keeperhub/alerts.json", exported("Alerts"));
    repo.files.set("README.md", "not a workflow");

    await syncConnection(CONNECTION);

    expect(await workflow("ops/rebalance")).toMatchObject({
      name: "Rebalance",
      enabled: false,
      path: "keeperhub/ops/rebalance.json",
    });
    expect(await workflow("alerts")).toMatchObject({
      name: "Alerts",
      description: "from export",
    });
    expect(await lastSummary()).toMatchObject({
      last_sync_status: "ok",
      last_sync_sha: "sha-1",
      last_sync_summary: { created: 2, updated: 0, unchanged: 0, disabled: 0 },
    });
    expect(checks).toEqual([
      expect.objectContaining({
        name: "KeeperHub sync",
        conclusion: "success",
      }),
    ]);
  });

  it("a second sync of the same files changes nothing", async () => {
    repo.files.set("keeperhub/a.json", file("A"));
    await syncConnection(CONNECTION);
    const [before] =
      await sql`SELECT count(*)::int AS n FROM workflow_history WHERE workflow_id IN (SELECT id FROM workflows WHERE organization_id = ${ORG})`;

    repo.sha = "sha-2";
    await syncConnection(CONNECTION);

    const [after] =
      await sql`SELECT count(*)::int AS n FROM workflow_history WHERE workflow_id IN (SELECT id FROM workflows WHERE organization_id = ${ORG})`;
    expect(after.n).toBe(before.n);
    expect(await lastSummary()).toMatchObject({
      last_sync_summary: { created: 0, updated: 0, unchanged: 1 },
    });
  });

  it("an edited file updates its workflow", async () => {
    repo.files.set("keeperhub/a.json", file("A"));
    await syncConnection(CONNECTION);
    repo.files.set("keeperhub/a.json", file("A renamed", { enabled: false }));
    repo.sha = "sha-2";
    await syncConnection(CONNECTION);
    expect(await workflow("a")).toMatchObject({ name: "A renamed" });
    expect(await lastSummary()).toMatchObject({
      last_sync_summary: { updated: 1 },
    });
  });

  it("a removed file turns its workflow off and hands it back to the editor", async () => {
    repo.files.set("keeperhub/a.json", file("A", { enabled: true }));
    repo.files.set("keeperhub/b.json", file("B"));
    await syncConnection(CONNECTION);
    expect(await workflow("a")).toMatchObject({ enabled: true });

    repo.files.delete("keeperhub/a.json");
    repo.sha = "sha-2";
    await syncConnection(CONNECTION);

    expect(await workflow("a")).toMatchObject({ enabled: false, path: null });
    expect(await lastSummary()).toMatchObject({
      last_sync_summary: { disabled: 1 },
    });
  });

  it("a file that does not parse is reported and leaves its workflow alone", async () => {
    repo.files.set("keeperhub/a.json", file("A", { enabled: true }));
    repo.files.set("keeperhub/b.json", file("B"));
    await syncConnection(CONNECTION);

    repo.files.set("keeperhub/a.json", "{ not json");
    repo.files.set("keeperhub/Bad Name.json", file("Bad"));
    repo.sha = "sha-2";
    await syncConnection(CONNECTION);

    expect(await workflow("a")).toMatchObject({ name: "A", enabled: true });
    const { last_sync_status, last_sync_summary } = (await lastSummary()) as {
      last_sync_status: string;
      last_sync_summary: { failed: { path: string }[]; unchanged: number };
    };
    expect(last_sync_status).toBe("partial");
    expect(last_sync_summary.unchanged).toBe(1);
    expect(last_sync_summary.failed.map((item) => item.path).sort()).toEqual([
      "keeperhub/Bad Name.json",
      "keeperhub/a.json",
    ]);
    expect(checks.at(-1)).toMatchObject({ conclusion: "failure" });
  });

  it("refuses editor and API saves on a managed workflow, but allows turning it off", async () => {
    repo.files.set("keeperhub/a.json", file("A", { enabled: true }));
    await syncConnection(CONNECTION);
    const row = (await workflow("a")) as { id: string };
    const ctx = { params: Promise.resolve({ workflowId: row.id }) };

    const edit = await PATCH(
      new Request(`http://x.test/api/workflows/${row.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "edited in the editor" }),
      }),
      ctx
    );
    expect(edit.status).toBe(409);
    expect((await edit.json()).code).toBe("WORKFLOW_MANAGED_IN_GITHUB");

    const byKey = await PUT(
      new Request("http://x.test/api/workflows/by-key/a", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: file("from the API"),
      }),
      { params: Promise.resolve({ key: ["a"] }) }
    );
    expect(byKey.status).toBe(409);

    const toggle = await PATCH(
      new Request(`http://x.test/api/workflows/${row.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: false }),
      }),
      { params: Promise.resolve({ workflowId: row.id }) }
    );
    expect(toggle.status).toBe(200);
    expect(await workflow("a")).toMatchObject({ name: "A", enabled: false });
  });

  it("stops when the person who connected is no longer an admin", async () => {
    repo.files.set("keeperhub/a.json", file("A"));
    await sql`UPDATE member SET role = 'member' WHERE id = ${`${PREFIX}member`}`;
    try {
      await syncConnection(CONNECTION);
    } finally {
      await sql`UPDATE member SET role = 'admin' WHERE id = ${`${PREFIX}member`}`;
    }
    expect(await workflow("a")).toBeUndefined();
    const { last_sync_status } = (await lastSummary()) as {
      last_sync_status: string;
    };
    expect(last_sync_status).toBe("failed");
  });

  it("plans a pull request without writing anything", async () => {
    repo.files.set("keeperhub/a.json", file("A"));
    await syncConnection(CONNECTION);
    checks.length = 0;

    repo.files.set("keeperhub/a.json", file("A changed"));
    repo.files.set("keeperhub/new.json", file("New"));
    repo.files.set("keeperhub/broken.json", file("Broken", { nodes: "nope" }));
    const [connection] = await db
      .select()
      .from(githubConnections)
      .where(eq(githubConnections.id, CONNECTION));
    await planPullRequest(connection, "pr-head");

    expect(await workflow("new")).toBeUndefined();
    expect(await workflow("a")).toMatchObject({ name: "A" });
    const [check] = checks;
    expect(check).toMatchObject({
      name: "KeeperHub plan",
      conclusion: "failure",
    });
    expect(check.summary).toContain("`keeperhub/new.json` | Create");
    expect(check.summary).toContain("`keeperhub/a.json` | Update");
    expect(check.summary).toContain("`keeperhub/broken.json` | Invalid");
  });

  it("a push that arrives during a sync makes it go round again", async () => {
    repo.files.set("keeperhub/a.json", file("A"));
    hooks.duringRead = async () => {
      repo.files.set("keeperhub/b.json", file("B"));
      repo.sha = "sha-2";
      // The lease is held, so this only asks the running sync for another round.
      await syncConnection(CONNECTION);
    };

    await syncConnection(CONNECTION);

    expect(await workflow("b")).toMatchObject({ name: "B" });
    const [row] =
      await sql`SELECT sync_lease_id, sync_requested, last_sync_sha FROM github_connections WHERE id = ${CONNECTION}`;
    expect(row).toMatchObject({
      sync_lease_id: null,
      sync_requested: false,
      last_sync_sha: "sha-2",
    });
  });

  it("takes over a lease its holder stopped renewing", async () => {
    repo.files.set("keeperhub/a.json", file("A"));
    await sql`UPDATE github_connections SET sync_lease_id = 'dead', sync_started_at = now() - interval '6 minutes' WHERE id = ${CONNECTION}`;
    await syncConnection(CONNECTION);
    expect(await workflow("a")).toMatchObject({ name: "A" });
  });

  it("stops without claiming files when the folder changes during a sync", async () => {
    repo.files.set("keeperhub/a.json", file("A"));
    hooks.duringRead = async () => {
      await sql`UPDATE github_connections SET folder = 'elsewhere' WHERE id = ${CONNECTION}`;
    };
    await syncConnection(CONNECTION);
    expect(await workflow("a")).toBeUndefined();
    expect(checks.at(-1)).toMatchObject({ conclusion: "neutral" });
    const [row] =
      await sql`SELECT sync_lease_id FROM github_connections WHERE id = ${CONNECTION}`;
    expect(row.sync_lease_id).toBeNull();
  });

  it("an empty folder turns nothing off", async () => {
    repo.files.set("keeperhub/a.json", file("A", { enabled: true }));
    await syncConnection(CONNECTION);
    repo.files.clear();
    repo.sha = "sha-2";
    await syncConnection(CONNECTION);
    expect(await workflow("a")).toMatchObject({ enabled: true });
    expect(await lastSummary()).toMatchObject({ last_sync_status: "failed" });
  });

  it("moving to another folder hands the workflows back instead of turning them off", async () => {
    repo.files.set("keeperhub/a.json", file("A", { enabled: true }));
    await syncConnection(CONNECTION);

    const response = await putGitHub(
      new Request("http://x.test/api/organizations/org/github", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ repositoryId: 7, folder: "ops" }),
      }),
      { params: Promise.resolve({ organizationId: ORG }) }
    );
    expect(response.status).toBe(200);
    expect(await workflow("a")).toMatchObject({ enabled: true, path: null });
  });
});
