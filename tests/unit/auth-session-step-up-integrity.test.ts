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

async function postStatus(path: string): Promise<number> {
  const { auth } = await import("@/lib/auth");
  const response = await auth.handler(
    new Request(`http://localhost:3000/api/auth${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://localhost:3000",
      },
      body: "{}",
    })
  );
  return response.status;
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

  it("deletes an organization only through our own route, which asks for codes", async () => {
    const { auth } = await import("@/lib/auth");
    const response = await auth.handler(
      new Request("http://localhost:3000/api/auth/organization/delete", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "http://localhost:3000",
        },
        body: JSON.stringify({ organizationId: "org_1" }),
      })
    );
    expect(response.status).toBe(404);
    expect((await loadOptions()).disabledPaths).toContain(
      "/organization/delete"
    );
  });

  it("drops unproven sign-in methods on every email verification", async () => {
    const options = await loadOptions();
    expect(options.emailVerification?.beforeEmailVerification?.name).toBe(
      "dropUnprovenSignInMethods"
    );
    expect(options.disabledPaths).toContain("/email-otp/verify-email");
  });

  it.each([
    "/two-factor/enable",
    "/two-factor/disable",
    "/two-factor/get-totp-uri",
    "/two-factor/generate-backup-codes",
    "/two-factor/verify-totp",
    "/two-factor/send-otp",
    "/two-factor/verify-otp",
    "/change-password",
    "/request-password-reset",
    "/reset-password",
    "/forget-password/email-otp",
    "/email-otp/request-password-reset",
    "/email-otp/reset-password",
    "/revoke-session",
    "/revoke-sessions",
    "/revoke-other-sessions",
  ])("answers 404 on better-auth's own %s", async (path) => {
    for (const suffix of ["", "/"]) {
      expect(await postStatus(`${path}${suffix}`)).toBe(404);
    }
  });

  it("keeps the backup code endpoint: nothing else takes one", async () => {
    expect(await postStatus("/two-factor/verify-backup-code")).not.toBe(404);
  });

  it("closes the built-in CLI approval to requests, not to our own route", async () => {
    const { auth } = await import("@/lib/auth");
    for (const path of ["/device/approve", "/device/approve/"]) {
      expect(await postStatus(path)).toBe(404);
    }
    // Called in code it runs, and here refuses because nobody is signed in.
    await expect(
      auth.api.deviceApprove({
        body: { userCode: "ABCD1234" },
        headers: new Headers(),
      })
    ).rejects.toMatchObject({ statusCode: 401 });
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
