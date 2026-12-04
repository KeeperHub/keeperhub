import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { createAuthEndpoint } from "better-auth/api";
import { describe, expect, it, vi } from "vitest";

// lib/auth pulls in lib/redis (via login-risk) which imports ioredis.
vi.mock("ioredis", () => ({ Redis: class {} }));

import { auth } from "@/lib/auth";
import { withKeepsOwnerReply } from "@/lib/org/keeps-owner";

const refusal = new Error("Failed query", {
  cause: Object.assign(new Error("would have members but no Owner"), {
    code: "23514",
    constraint_name: "member_org_keeps_owner",
  }),
});

// A real better-auth instance with the app's onAPIError, and one endpoint
// whose write the database refuses, as update-member-role's would.
const probe = betterAuth({
  baseURL: "http://localhost:3000",
  secret: "keeps-owner-probe-secret-0123456789abcdef",
  database: memoryAdapter({}),
  onAPIError: auth.options.onAPIError,
  plugins: [
    {
      id: "keeps-owner-probe",
      endpoints: {
        refused: createAuthEndpoint(
          "/keeps-owner-probe",
          { method: "POST" },
          () => Promise.reject(refusal)
        ),
      },
    },
  ],
});

const call = (): Promise<Response> =>
  probe.handler(
    new Request("http://localhost:3000/api/auth/keeps-owner-probe", {
      method: "POST",
    })
  );

describe("keeping an Owner: through better-auth's own error handling", () => {
  it("is an empty 500 from better-auth alone", async () => {
    const response = await call();

    expect(response.status).toBe(500);
  });

  it("becomes a 409 once the app's onAPIError has noted it", async () => {
    const response = await withKeepsOwnerReply(call);

    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe("ORGANIZATION_MUST_KEEP_OWNER");
  });
});
