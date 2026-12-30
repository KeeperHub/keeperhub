import "dotenv/config";
import postgres from "postgres";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { assertTestDatabase } from "../utils/assert-test-database";

vi.mock("server-only", () => ({}));
vi.unmock("@/lib/db");
const { getSession, sendVerificationOTP } = vi.hoisted(() => ({
  getSession: vi.fn(),
  sendVerificationOTP: vi.fn(),
}));
vi.mock("@/lib/auth", () => ({ auth: { api: { getSession } } }));
vi.mock("@/lib/email", () => ({ sendVerificationOTP }));
vi.mock("@/lib/mfa/wallet-step-up", () => ({
  requireStepUp: async () => ({ ok: true }),
}));

import { DELETE, POST } from "@/app/api/user/step-up/email/route";

const DATABASE_URL = process.env.DATABASE_URL ?? "";
const USER = "test-step-up-audit-user";
const OLD = "old@step-up-audit.test";
const NEW = "new@step-up-audit.test";
let sql: ReturnType<typeof postgres>;

async function cleanup(): Promise<void> {
  // The audit log is append-only; this role skips its guard, here only.
  await sql.begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = 'replica'`;
    await tx`DELETE FROM security_audit_log WHERE resource_id = ${USER}`;
  });
  await sql`DELETE FROM users WHERE id = ${USER}`;
}

beforeAll(async () => {
  assertTestDatabase(DATABASE_URL);
  vi.stubEnv("BETTER_AUTH_SECRET", "db-test-server-secret-32-bytes-long");
  sql = postgres(DATABASE_URL, { max: 1, onnotice: () => undefined });
  await cleanup();
  const email = "0xabc@wallet.keeperhub.com";
  await sql`INSERT INTO users (id, email, email_verified, step_up_email, created_at, updated_at)
    VALUES (${USER}, ${email}, false, ${OLD}, now(), now())`;
  getSession.mockResolvedValue({ user: { id: USER, email } });
  sendVerificationOTP.mockResolvedValue(true);
}, 60_000);

afterAll(async () => {
  await cleanup();
  await sql.end();
  vi.unstubAllEnvs();
}, 60_000);

const request = (method: string, body: object): Request =>
  new Request("http://localhost/api/user/step-up/email", {
    method,
    body: JSON.stringify(body),
  });

it("keeps the address before each change in the audit log", async () => {
  await POST(request("POST", { email: NEW }));
  const { otp } = sendVerificationOTP.mock.lastCall?.[0] ?? {};
  await POST(request("POST", { email: NEW, code: otp }));
  await DELETE(request("DELETE", {}));

  const rows = await sql`SELECT action, diff FROM security_audit_log
    WHERE resource_id = ${USER} ORDER BY created_at`;
  expect(
    rows.map((row) => [row.action, row.diff[0].lhs, row.diff[0].rhs])
  ).toEqual([
    ["step_up_email.added", OLD, NEW],
    ["step_up_email.removed", NEW, null],
  ]);
});

it("changes neither while they asked for a delete", async () => {
  const org = "test-step-up-audit-org";
  await sql`UPDATE users SET step_up_email = ${OLD} WHERE id = ${USER}`;
  await sql`INSERT INTO organization (id, name, slug, created_at) VALUES (${org}, 'Acme', ${org}, now())`;
  try {
    await sql`INSERT INTO organization_delete_request (id, organization_id, requested_by, requester_name, emails, accepted, cancel_token_hash, delete_after)
      VALUES (${org}, ${org}, ${USER}, 'x', '[]', '[]', ${org}, now())`;
    sendVerificationOTP.mockClear();
    for (const answer of [
      await POST(request("POST", { email: NEW })),
      await DELETE(request("DELETE", {})),
    ]) {
      expect(answer.status).toBe(409);
      expect((await answer.json()).code).toBe("organization_delete_open");
    }
    expect(sendVerificationOTP).not.toHaveBeenCalled();
  } finally {
    await sql`DELETE FROM organization WHERE id = ${org}`;
  }
});
