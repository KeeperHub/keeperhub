import { beforeEach, describe, expect, it, vi } from "vitest";

const { logSystemWarn } = vi.hoisted(() => ({ logSystemWarn: vi.fn() }));
vi.mock("@/lib/logging", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/logging")>()),
  logSystemWarn,
}));

import {
  isKeepsOwnerRefusal,
  KEEPS_OWNER_MESSAGE,
  noteKeepsOwnerRefusal,
  withKeepsOwnerReply,
} from "@/lib/org/keeps-owner";

// What postgres.js raises, as drizzle wraps it.
const refusal = new Error("Failed query", {
  cause: Object.assign(new Error("would have members but no Owner"), {
    code: "23514",
    constraint_name: "member_org_keeps_owner",
  }),
});
const otherCheck = new Error("Failed query", {
  cause: Object.assign(new Error("check"), {
    code: "23514",
    constraint_name: "some_other_check",
  }),
});
const emptyServerError = (): Response => new Response(null, { status: 500 });

describe("keeping an Owner: the reply", () => {
  beforeEach(() => {
    logSystemWarn.mockClear();
  });

  it("knows the trigger's refusal under a wrapper, and nothing else", () => {
    expect(isKeepsOwnerRefusal(refusal)).toBe(true);
    expect(isKeepsOwnerRefusal(otherCheck)).toBe(false);
    // Same name, another kind of error.
    const otherCode = new Error("Failed query", {
      cause: Object.assign(new Error("dup"), {
        code: "23505",
        constraint_name: "member_org_keeps_owner",
      }),
    });
    expect(isKeepsOwnerRefusal(otherCode)).toBe(false);
    // node-postgres names the constraint in `constraint`.
    const nodePg = Object.assign(new Error("check"), {
      code: "23514",
      constraint: "member_org_keeps_owner",
    });
    expect(isKeepsOwnerRefusal(nodePg)).toBe(true);
    expect(isKeepsOwnerRefusal(new Error("boom"))).toBe(false);
    expect(isKeepsOwnerRefusal(undefined)).toBe(false);
  });

  it("turns better-auth's empty 500 for the refusal into a 409 with a message", async () => {
    const response = await withKeepsOwnerReply(async () => {
      await Promise.resolve();
      // better-auth's onAPIError runs inside the request, then answers 500.
      noteKeepsOwnerRefusal(refusal);
      return emptyServerError();
    });

    expect(response.status).toBe(409);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(logSystemWarn).toHaveBeenCalledTimes(1);
    expect(await response.json()).toEqual({
      code: "ORGANIZATION_MUST_KEEP_OWNER",
      message: KEEPS_OWNER_MESSAGE,
    });
  });

  it("leaves other server errors as they are", async () => {
    const response = await withKeepsOwnerReply(() => {
      noteKeepsOwnerRefusal(otherCheck);
      return Promise.resolve(emptyServerError());
    });

    expect(response.status).toBe(500);
    expect(logSystemWarn).not.toHaveBeenCalled();
  });

  it("rewrites only a 500: another answer from the same request stays", async () => {
    const response = await withKeepsOwnerReply(() => {
      noteKeepsOwnerRefusal(refusal);
      return Promise.resolve(new Response(null, { status: 400 }));
    });

    expect(response.status).toBe(400);
  });

  it("does not leak a refusal into the next request", async () => {
    await withKeepsOwnerReply(() => {
      noteKeepsOwnerRefusal(refusal);
      return Promise.resolve(emptyServerError());
    });
    // Outside any request: nothing to mark.
    noteKeepsOwnerRefusal(refusal);

    const response = await withKeepsOwnerReply(() =>
      Promise.resolve(emptyServerError())
    );

    expect(response.status).toBe(500);
  });
});
