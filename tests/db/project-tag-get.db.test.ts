/**
 * Single project and tag GET against a real Postgres, driving the real route
 * handlers with a real org API key.
 */

import "dotenv/config";
import { createHash } from "node:crypto";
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

vi.mock("server-only", () => ({}));
vi.unmock("@/lib/db");

import { GET as getProject } from "@/app/api/projects/[projectId]/route";
import { GET as listProjects } from "@/app/api/projects/route";
import { GET as getTag } from "@/app/api/tags/[tagId]/route";
import { GET as listTags } from "@/app/api/tags/route";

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
const API_KEY = `kh_${PREFIX}secret`;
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
  await testDb.delete(workflows).where(eq(workflows.id, WORKFLOW));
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
    keyHash: createHash("sha256").update(API_KEY).digest("hex"),
    keyPrefix: API_KEY.slice(0, 8),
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
  await testDb.insert(workflows).values({
    id: WORKFLOW,
    name: "wf",
    userId: USER,
    organizationId: ORG_A,
    projectId: PROJECT_A,
    tagId: TAG_A,
    nodes: [],
    edges: [],
  });
});

afterAll(async () => {
  await cleanup();
  await queryClient.end();
});

describe("GET /api/projects/[projectId]", () => {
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
