/**
 * Single project and tag GET against a real Postgres, driving the real route
 * handlers with a real org API key.
 */

import "dotenv/config";
import { eq, inArray } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  organization,
  projects,
  tags,
  users,
  workflows,
} from "../../lib/db/schema";
import { organizationApiKeys } from "../../lib/db/schema-extensions";
import {
  CURRENT_WORKFLOW_NAME,
  LEGACY_CURRENT_WORKFLOW_NAME,
} from "../../lib/workflow/current-workflow";

vi.mock("server-only", () => ({}));
vi.unmock("@/lib/db");

import { GET as getProject } from "@/app/api/projects/[projectId]/route";
import { GET as listProjects } from "@/app/api/projects/route";
import { GET as getTag } from "@/app/api/tags/[tagId]/route";
import { GET as listTags } from "@/app/api/tags/route";
import { db } from "@/lib/db";
import { generateOrganizationApiKey } from "@/lib/organization-api-key";

const queryClient = postgres(process.env.DATABASE_URL ?? "", { max: 2 });
const testDb = drizzle(queryClient);

const PREFIX = "test_ptget_";
const USER = `${PREFIX}user`;
const ORG_A = `${PREFIX}org_a`;
const ORG_B = `${PREFIX}org_b`;
const PROJECT_A = `${PREFIX}project_a`;
const PROJECT_B = `${PREFIX}project_b`;
const TAG_A = `${PREFIX}tag_a`;
const TAG_B = `${PREFIX}tag_b`;
const WORKFLOW = `${PREFIX}wf`;
const WORKFLOW_DELETED = `${PREFIX}wf_deleted`;
const WORKFLOW_CURRENT = `${PREFIX}wf_current`;
const WORKFLOW_LEGACY = `${PREFIX}wf_legacy`;
const WORKFLOW_IDS = [
  WORKFLOW,
  WORKFLOW_DELETED,
  WORKFLOW_CURRENT,
  WORKFLOW_LEGACY,
];
const ISSUED_KEY = generateOrganizationApiKey();
const API_KEY = ISSUED_KEY.key;
const NOW = new Date("2026-01-01T00:00:00.000Z");

function request(path: string, key?: string): Request {
  return new Request(`http://localhost:3000${path}`, {
    headers: key ? { Authorization: `Bearer ${key}` } : {},
  });
}

function projectCtx(projectId: string): {
  params: Promise<{ projectId: string }>;
} {
  return { params: Promise.resolve({ projectId }) };
}

function tagCtx(tagId: string): { params: Promise<{ tagId: string }> } {
  return { params: Promise.resolve({ tagId }) };
}

async function cleanup(): Promise<void> {
  await testDb.delete(workflows).where(inArray(workflows.id, WORKFLOW_IDS));
  await testDb
    .delete(projects)
    .where(inArray(projects.id, [PROJECT_A, PROJECT_B]));
  await testDb.delete(tags).where(inArray(tags.id, [TAG_A, TAG_B]));
  await testDb
    .delete(organizationApiKeys)
    .where(eq(organizationApiKeys.organizationId, ORG_A));
  await testDb
    .delete(organization)
    .where(inArray(organization.id, [ORG_A, ORG_B]));
  await testDb.delete(users).where(eq(users.id, USER));
}

beforeAll(async () => {
  await cleanup();
  await testDb.insert(users).values({
    id: USER,
    name: "Seed User",
    email: `${USER}@test.local`,
    createdAt: NOW,
    updatedAt: NOW,
  });
  await testDb.insert(organization).values([
    { id: ORG_A, name: "A", slug: ORG_A, createdAt: NOW },
    { id: ORG_B, name: "B", slug: ORG_B, createdAt: NOW },
  ]);
  await testDb.insert(organizationApiKeys).values({
    organizationId: ORG_A,
    name: "test",
    keyHash: ISSUED_KEY.hash,
    keyPrefix: ISSUED_KEY.prefix,
  });
  await testDb.insert(projects).values([
    { id: PROJECT_A, name: "Alpha", organizationId: ORG_A, userId: USER },
    { id: PROJECT_B, name: "Beta", organizationId: ORG_B, userId: USER },
  ]);
  await testDb.insert(tags).values([
    {
      id: TAG_A,
      name: "alpha",
      color: "#111111",
      organizationId: ORG_A,
      userId: USER,
    },
    {
      id: TAG_B,
      name: "beta",
      color: "#222222",
      organizationId: ORG_B,
      userId: USER,
    },
  ]);
  const base = {
    userId: USER,
    organizationId: ORG_A,
    projectId: PROJECT_A,
    tagId: TAG_A,
    nodes: [],
    edges: [],
  };
  await testDb.insert(workflows).values([
    { ...base, id: WORKFLOW, name: "wf" },
    { ...base, id: WORKFLOW_DELETED, name: "wf deleted", deletedAt: NOW },
    { ...base, id: WORKFLOW_CURRENT, name: CURRENT_WORKFLOW_NAME },
    { ...base, id: WORKFLOW_LEGACY, name: LEGACY_CURRENT_WORKFLOW_NAME },
  ]);
});

afterAll(async () => {
  await cleanup();
  await queryClient.end();
});

describe("GET /api/projects/[projectId]", () => {
  it("returns the error envelope on 404", async () => {
    const res = await getProject(
      request("/api/projects/missing", API_KEY),
      projectCtx("missing")
    );
    const body = await res.json();
    expect(body).toMatchObject({
      error: "not_found",
      detail: "Project not found",
    });
    expect(typeof body.request_id).toBe("string");
  });

  it("returns 404 for an empty id instead of the whole list", async () => {
    const res = await getProject(
      request("/api/projects/", API_KEY),
      projectCtx("")
    );
    expect(res.status).toBe(404);
  });

  it("returns a fixed message on an internal error", async () => {
    const realSelect = db.select.bind(db);
    let calls = 0;
    // The first select is the API key lookup; fail the resource query after it.
    const spy = vi.spyOn(db, "select").mockImplementation(((
      ...args: Parameters<typeof db.select>
    ) => {
      calls += 1;
      if (calls > 1) {
        throw new Error("secret internal detail");
      }
      return realSelect(...args);
    }) as typeof db.select);
    const res = await getProject(
      request("/api/projects/x", API_KEY),
      projectCtx(PROJECT_A)
    );
    spy.mockRestore();
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error).toBe("internal_error");
    expect(body.detail).toBe("Failed to get project");
  });

  it("returns the list item shape for an id in the caller org", async () => {
    const res = await getProject(
      request(`/api/projects/${PROJECT_A}`, API_KEY),
      projectCtx(PROJECT_A)
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      id: PROJECT_A,
      name: "Alpha",
      organizationId: ORG_A,
      workflowCount: 1,
      createdByName: "Seed User",
      createdByEmail: `${USER}@test.local`,
      createdByRole: null,
    });
    const listRes = await listProjects(request("/api/projects", API_KEY));
    const list = await listRes.json();
    expect(list).toEqual([body]);
  });

  it("returns 404 for an id owned by another org", async () => {
    const res = await getProject(
      request(`/api/projects/${PROJECT_B}`, API_KEY),
      projectCtx(PROJECT_B)
    );
    expect(res.status).toBe(404);
  });

  it("returns 404 for a missing id", async () => {
    const res = await getProject(
      request("/api/projects/missing", API_KEY),
      projectCtx("missing")
    );
    expect(res.status).toBe(404);
  });

  it("returns 401 without credentials", async () => {
    const res = await getProject(
      request(`/api/projects/${PROJECT_A}`),
      projectCtx(PROJECT_A)
    );
    expect(res.status).toBe(401);
  });

  it("returns 401 for an unknown API key", async () => {
    const res = await getProject(
      request(`/api/projects/${PROJECT_A}`, "kh_unknown"),
      projectCtx(PROJECT_A)
    );
    expect(res.status).toBe(401);
  });
});

describe("GET /api/tags/[tagId]", () => {
  it("returns the error envelope on 404", async () => {
    const res = await getTag(
      request("/api/tags/missing", API_KEY),
      tagCtx("missing")
    );
    const body = await res.json();
    expect(body).toMatchObject({
      error: "not_found",
      detail: "Tag not found",
    });
    expect(typeof body.request_id).toBe("string");
  });

  it("returns 404 for an empty id instead of the whole list", async () => {
    const res = await getTag(request("/api/tags/", API_KEY), tagCtx(""));
    expect(res.status).toBe(404);
  });

  it("returns a fixed message on an internal error", async () => {
    const realSelect = db.select.bind(db);
    let calls = 0;
    // The first select is the API key lookup; fail the resource query after it.
    const spy = vi.spyOn(db, "select").mockImplementation(((
      ...args: Parameters<typeof db.select>
    ) => {
      calls += 1;
      if (calls > 1) {
        throw new Error("secret internal detail");
      }
      return realSelect(...args);
    }) as typeof db.select);
    const res = await getTag(request("/api/tags/x", API_KEY), tagCtx(TAG_A));
    spy.mockRestore();
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error).toBe("internal_error");
    expect(body.detail).toBe("Failed to get tag");
  });

  it("returns the list item shape for an id in the caller org", async () => {
    const res = await getTag(
      request(`/api/tags/${TAG_A}`, API_KEY),
      tagCtx(TAG_A)
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      id: TAG_A,
      name: "alpha",
      color: "#111111",
      organizationId: ORG_A,
      workflowCount: 1,
      createdByName: "Seed User",
      createdByEmail: `${USER}@test.local`,
      createdByRole: null,
    });
    const listRes = await listTags(request("/api/tags", API_KEY));
    const list = await listRes.json();
    expect(list).toEqual([body]);
  });

  it("returns 404 for an id owned by another org", async () => {
    const res = await getTag(
      request(`/api/tags/${TAG_B}`, API_KEY),
      tagCtx(TAG_B)
    );
    expect(res.status).toBe(404);
  });

  it("returns 404 for a missing id", async () => {
    const res = await getTag(
      request("/api/tags/missing", API_KEY),
      tagCtx("missing")
    );
    expect(res.status).toBe(404);
  });

  it("returns 401 without credentials", async () => {
    const res = await getTag(request(`/api/tags/${TAG_A}`), tagCtx(TAG_A));
    expect(res.status).toBe(401);
  });

  it("returns 401 for an unknown API key", async () => {
    const res = await getTag(
      request(`/api/tags/${TAG_A}`, "kh_unknown"),
      tagCtx(TAG_A)
    );
    expect(res.status).toBe(401);
  });
});
