import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { deviceAuthorization } from "better-auth/plugins";
import { beforeAll, describe, expect, it, vi } from "vitest";

// The real login library on an in-memory store, so its code rules are tested.
const h = vi.hoisted(() => ({ auth: undefined as unknown, stepUp: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth", () => ({
  get auth() {
    return h.auth;
  },
}));
vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/cli-login-organization", () => ({
  keepCliLoginOrganization: () => Promise.resolve(true),
}));
vi.mock("@/lib/middleware/authorize-action", () => ({
  authorizeAction: h.stepUp,
}));
vi.mock("@/lib/organization/default-membership", () => ({
  defaultMembership: () => Promise.resolve({ organizationId: "org-1" }),
}));
vi.mock("@/lib/organization-api-key", () => ({
  CLI_KEY_DAYS: 30,
  cliKeyScope: () => Promise.resolve("mcp:write"),
}));
vi.mock("@/lib/security/org-role", () => ({
  getOrgRole: () => Promise.resolve("member"),
}));

import { POST } from "@/app/api/user/cli-login/route";

const ORIGIN = "http://localhost:3000";
const store: Record<string, Record<string, unknown>[]> = {
  user: [],
  session: [],
  account: [],
  verification: [],
  deviceCode: [],
};
const library = betterAuth({
  baseURL: ORIGIN,
  secret: "x".repeat(40),
  database: memoryAdapter(store),
  emailAndPassword: { enabled: true },
  plugins: [deviceAuthorization({ expiresIn: "15m", interval: "5s" })],
});

let ana = "";
let ben = "";

async function signUp(email: string): Promise<string> {
  const res = await library.api.signUpEmail({
    body: { email, password: "password1234", name: "x" },
    asResponse: true,
  });
  return res.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .join("; ");
}

const newCode = async (): Promise<string> =>
  (await library.api.deviceCode({ body: { client_id: "kh" } })).user_code;

/** The status, and whether codes were asked for. */
async function approve(
  userCode: string,
  cookie: string
): Promise<[number, boolean]> {
  h.stepUp.mockClear();
  const res = await POST(
    new Request(`${ORIGIN}/api/user/cli-login`, {
      method: "POST",
      headers: { cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ userCode, organizationId: "org-1" }),
    })
  );
  return [res.status, h.stepUp.mock.calls.length > 0];
}

describe("CLI login on the real login library", () => {
  beforeAll(async () => {
    h.auth = library;
    h.stepUp.mockResolvedValue({ ok: true });
    ana = await signUp("ana@example.com");
    ben = await signUp("ben@example.com");
  });

  it("approves a code as printed, in small letters or with a dash", async () => {
    expect(await approve(await newCode(), ana)).toEqual([200, true]);
    expect(await approve((await newCode()).toLowerCase(), ana)).toEqual([
      200,
      true,
    ]);
    const code = await newCode();
    expect(await approve(`${code.slice(0, 4)}-${code.slice(4)}`, ana)).toEqual([
      200,
      true,
    ]);
  });

  it("refuses an unknown, used or expired code without asking for codes", async () => {
    expect(await approve("ZZZZZZZZ", ana)).toEqual([409, false]);
    const used = await newCode();
    await approve(used, ana);
    expect(await approve(used, ana)).toEqual([409, false]);
    const old = await newCode();
    const row = store.deviceCode.find((entry) => entry.userCode === old);
    Object.assign(row ?? {}, { expiresAt: new Date(0) });
    expect(await approve(old, ana)).toEqual([409, false]);
  });

  it("leaves a code to the account that opened it first", async () => {
    const code = await newCode();
    await library.api.deviceVerify({
      query: { user_code: code },
      headers: new Headers({ cookie: ben }),
    });
    expect(await approve(code, ana)).toEqual([409, false]);
    expect(await approve(code, ben)).toEqual([200, true]);
  });
});
