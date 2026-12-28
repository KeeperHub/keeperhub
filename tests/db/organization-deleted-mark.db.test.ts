import "dotenv/config";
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
import { assertTestDatabase } from "../utils/assert-test-database";

vi.mock("server-only", () => ({}));
vi.unmock("@/lib/db");

import { POST as activate } from "@/app/api/admin/orgs/[orgId]/activate/route";

const DATABASE_URL = process.env.DATABASE_URL ?? "";
const PREFIX = "test-deleted-mark-";
const ORG = `${PREFIX}org`;
const FLOW = `${PREFIX}flow`;
const USER = `${PREFIX}user`;
const SECRET = "kha_test-admin-secret-12345";

describe("the mark of a deleted organization", () => {
  let sql: ReturnType<typeof postgres>;

  async function cleanup(): Promise<void> {
    await sql.begin(async (tx) => {
      // The audit log is append-only; this role skips its guard, here only.
      await tx`SET LOCAL session_replication_role = 'replica'`;
      await tx`DELETE FROM security_audit_log WHERE resource_id = ${ORG}`;
    });
    await sql`DELETE FROM workflows WHERE id = ${FLOW}`;
    await sql`DELETE FROM organization WHERE id = ${ORG}`;
    await sql`DELETE FROM users WHERE id = ${USER}`;
  }

  beforeAll(() => {
    assertTestDatabase(DATABASE_URL);
    vi.stubEnv("KH_ADMIN_SECRET", SECRET);
    sql = postgres(DATABASE_URL, { max: 1, onnotice: () => undefined });
  });

  beforeEach(async () => {
    await cleanup();
    await sql`INSERT INTO users (id, name, email, created_at, updated_at) VALUES (${USER}, 'Ada', 'ada@deleted-mark.test', now(), now())`;
    await sql`INSERT INTO organization (id, name, slug, created_at) VALUES (${ORG}, 'Acme', ${ORG}, now())`;
    await sql`INSERT INTO workflows (id, name, user_id, organization_id, nodes, edges) VALUES (${FLOW}, 'Flow', ${USER}, ${ORG}, '[]', '[]')`;
  });

  afterEach(cleanup);

  afterAll(async () => {
    await sql.end();
    vi.unstubAllEnvs();
  });

  const reopen = () =>
    activate(
      new Request("http://localhost", {
        method: "POST",
        headers: { Authorization: `Bearer ${SECRET}` },
      }),
      { params: Promise.resolve({ orgId: ORG }) }
    );

  it("always comes with the one that closes an organization", async () => {
    await expect(
      sql`UPDATE organization SET deleted_at = now() WHERE id = ${ORG}`
    ).rejects.toThrow("organization_deleted_is_deactivated");
    await expect(
      sql`UPDATE organization SET erased_at = now() WHERE id = ${ORG}`
    ).rejects.toThrow("organization_erased_is_deleted");
    await sql`UPDATE organization SET deleted_at = now(), deactivated_at = now() WHERE id = ${ORG}`;
    await expect(
      sql`UPDATE organization SET deactivated_at = NULL WHERE id = ${ORG}`
    ).rejects.toThrow("organization_deleted_is_deactivated");
  });

  it("refuses new runs", async () => {
    await sql`UPDATE organization SET deleted_at = now(), deactivated_at = now() WHERE id = ${ORG}`;
    await expect(
      sql`INSERT INTO workflow_executions (id, workflow_id, user_id, status) VALUES (${`${PREFIX}run`}, ${FLOW}, ${USER}, 'pending')`
    ).rejects.toThrow("Workflow organization is deactivated");
  });

  it("is not undone by activating the organization", async () => {
    await sql`UPDATE organization SET deactivated_at = now() WHERE id = ${ORG}`;
    expect((await reopen()).status).toBe(200);
    await sql`UPDATE organization SET deleted_at = now(), deactivated_at = now() WHERE id = ${ORG}`;
    const response = await reopen();
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "Organization is deleted" });
  });
});
