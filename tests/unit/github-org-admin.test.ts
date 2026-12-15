import { beforeEach, describe, expect, it, vi } from "vitest";

const { session, roles } = vi.hoisted(() => ({
  session: { user: null as { id: string } | null },
  roles: new Map<string, string>(),
}));

vi.mock("@/lib/auth", () => ({
  auth: {
    api: { getSession: () => Promise.resolve(session.user ? session : null) },
  },
}));
vi.mock("@/lib/security/org-role", () => ({
  isOrgAdmin: (userId: string, organizationId: string) => {
    const role = roles.get(`${userId}:${organizationId}`);
    return Promise.resolve(role === "owner" || role === "admin");
  },
}));

import { requireGitHubAdmin } from "@/lib/github/org-admin";

const request = new Request("http://x.test/api/organizations/org_a/github");

describe("requireGitHubAdmin", () => {
  beforeEach(() => {
    roles.clear();
    roles.set("alice:org_a", "admin");
    roles.set("bob:org_a", "member");
    roles.set("carol:org_b", "owner");
  });

  it("lets an admin of the organization in the path through", async () => {
    session.user = { id: "alice" };
    expect(await requireGitHubAdmin(request, "org_a")).toEqual({
      userId: "alice",
    });
  });

  it("refuses a caller with no session, such as an API key", async () => {
    session.user = null;
    const result = await requireGitHubAdmin(request, "org_a");
    expect("response" in result && result.response.status).toBe(401);
  });

  it("refuses a plain member", async () => {
    session.user = { id: "bob" };
    const result = await requireGitHubAdmin(request, "org_a");
    expect("response" in result && result.response.status).toBe(403);
  });

  it("refuses an owner of a different organization", async () => {
    session.user = { id: "carol" };
    const result = await requireGitHubAdmin(request, "org_a");
    expect("response" in result && result.response.status).toBe(403);
  });
});
