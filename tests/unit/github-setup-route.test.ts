import { beforeEach, describe, expect, it, vi } from "vitest";

const { session, access, writes } = vi.hoisted(() => ({
  session: { user: null as { id: string } | null },
  access: { installation: true, controls: true },
  writes: { count: 0 },
}));

vi.mock("@/lib/github/sync", () => ({ isSyncRunning: () => false }));
vi.mock("@/lib/auth", () => ({
  auth: {
    api: { getSession: () => Promise.resolve(session.user ? session : null) },
  },
}));
vi.mock("@/lib/security/org-role", () => ({
  isOrgAdmin: () => Promise.resolve(true),
}));
vi.mock("@/lib/security/audit-log", () => ({
  recordAuditEvent: () => Promise.resolve(),
  buildAuditMetadata: () => ({}),
}));
vi.mock("@/lib/github/app", () => ({
  getGitHubAppConfig: () => ({ clientId: "c", clientSecret: "s" }),
  exchangeUserCode: () => Promise.resolve("user-token"),
  userCanAccessInstallation: () => Promise.resolve(access.installation),
  userControlsAccount: () => Promise.resolve(access.controls),
  getInstallation: () =>
    Promise.resolve({
      id: 9,
      account: { login: "acme", type: "Organization" },
    }),
}));
vi.mock("@/lib/github/connection", () => ({
  connectionForOrg: () => Promise.resolve(null),
  releaseManagedWorkflows: () => Promise.resolve(),
}));
vi.mock("@/lib/db", () => ({
  db: {
    insert: () => ({
      values: () => {
        writes.count += 1;
        return Promise.resolve();
      },
    }),
  },
}));

import { GET } from "@/app/api/github/setup/route";
import { encodeInstallState, readSetupResult } from "@/lib/github/signatures";

function callback(state: string): Request {
  const url = new URL("http://app.test/api/github/setup");
  url.searchParams.set("installation_id", "9");
  url.searchParams.set("code", "abc");
  url.searchParams.set("state", state);
  return new Request(url);
}

// The outcome travels in the signed cookie; the redirect URL carries none.
function result(response: Response): string | null {
  const location = new URL(response.headers.get("location") ?? "");
  expect(location.search).toBe("");
  const cookie = (response.headers.get("set-cookie") ?? "").split(";")[0];
  return readSetupResult(new Headers({ cookie }), "org_a", "alice");
}

describe("GitHub setup callback", () => {
  beforeEach(() => {
    vi.stubEnv("BETTER_AUTH_SECRET", "state-secret");
    session.user = { id: "alice" };
    access.installation = true;
    access.controls = true;
    writes.count = 0;
  });

  it("links the installation for the admin who started the install", async () => {
    const response = await GET(callback(encodeInstallState("org_a", "alice")));
    expect(result(response)).toBe("connected");
    expect(writes.count).toBe(1);
  });

  it("refuses an installation the GitHub user cannot access", async () => {
    access.installation = false;
    const response = await GET(callback(encodeInstallState("org_a", "alice")));
    expect(result(response)).toBe("forbidden");
    expect(writes.count).toBe(0);
  });

  it("refuses an installation on a GitHub account the user only belongs to", async () => {
    access.controls = false;
    const response = await GET(callback(encodeInstallState("org_a", "alice")));
    expect(result(response)).toBe("forbidden");
    expect(writes.count).toBe(0);
  });

  it("refuses a state started by someone else", async () => {
    session.user = { id: "mallory" };
    const response = await GET(callback(encodeInstallState("org_a", "alice")));
    expect(result(response)).toBe("forbidden");
    expect(writes.count).toBe(0);
  });

  it("refuses a tampered state", async () => {
    const response = await GET(
      callback(`${encodeInstallState("org_a", "alice")}x`)
    );
    expect(result(response)).toBe("invalid");
    expect(writes.count).toBe(0);
  });
});
