import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// lib/auth pulls in lib/redis which imports ioredis; stub it so the module resolves.
vi.mock("ioredis", () => ({ Redis: class {} }));

type SessionUpdateBefore = (
  data: Record<string, unknown>,
  context: unknown
) => Promise<{ data: Record<string, unknown> } | undefined>;

async function loadOptions() {
  const { auth } = await import("@/lib/auth");
  return auth.options;
}

function contextWithSession(session: Record<string, unknown>): unknown {
  return { context: { session: { session } } };
}

describe("session step-up integrity", () => {
  beforeAll(async () => {
    await loadOptions();
  }, 60_000);

  beforeEach(() => {
    vi.resetModules();
  });

  it("keeps step-up session fields server controlled", async () => {
    const options = await loadOptions();
    const fields: Record<string, { input?: boolean } | undefined> =
      options.session?.additionalFields ?? {};
    for (const name of ["requiresMfa", "mfaVerifiedAt", "riskFlagsJson"]) {
      expect(fields[name]?.input).toBe(false);
    }
  });

  it("disables the update-session endpoint", async () => {
    const options = await loadOptions();
    expect(options.disabledPaths).toContain("/update-session");
  });

  it("answers 404 on better-auth's own leave endpoint", async () => {
    const { auth } = await import("@/lib/auth");
    const response = await auth.handler(
      new Request("http://localhost:3000/api/auth/organization/leave", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "http://localhost:3000",
        },
        body: JSON.stringify({ organizationId: "org_1" }),
      })
    );
    expect(response.status).toBe(404);
  });

  it("disables id token sign-in for google", async () => {
    const options = await loadOptions();
    const google = options.socialProviders?.google as
      | { disableIdTokenSignIn?: boolean }
      | undefined;
    expect(google?.disableIdTokenSignIn).toBe(true);
  });

  describe("session refresh", () => {
    async function loadHook(): Promise<SessionUpdateBefore> {
      const options = await loadOptions();
      return options.databaseHooks?.session?.update
        ?.before as unknown as SessionUpdateBefore;
    }

    it("does not extend a session that still requires step-up", async () => {
      const refresh = await loadHook();
      const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
      const result = await refresh(
        {
          expiresAt: new Date(Date.now() + 7 * 86_400_000),
          updatedAt: new Date(),
        },
        contextWithSession({ requiresMfa: true, expiresAt })
      );
      expect(result?.data.expiresAt).toBe(expiresAt);
    });

    it("still extends a fully verified session", async () => {
      const refresh = await loadHook();
      const result = await refresh(
        { expiresAt: new Date(Date.now() + 7 * 86_400_000) },
        contextWithSession({
          requiresMfa: false,
          expiresAt: new Date(Date.now() + 1000),
        })
      );
      expect(result).toBeUndefined();
    });
  });
});
