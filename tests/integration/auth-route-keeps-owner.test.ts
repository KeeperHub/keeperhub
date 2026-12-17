import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { mockHandlerPost } = vi.hoisted(() => ({ mockHandlerPost: vi.fn() }));

vi.mock("@/lib/auth", () => ({ auth: { api: { getSession: vi.fn() } } }));
vi.mock("better-auth/next-js", () => ({
  toNextJsHandler: () => ({ GET: vi.fn(), POST: mockHandlerPost }),
}));

import { POST } from "@/app/api/auth/[...all]/route";
import {
  KEEPS_OWNER_MESSAGE,
  noteKeepsOwnerRefusal,
} from "@/lib/org/keeps-owner";

const refusal = new Error("Failed query", {
  cause: Object.assign(new Error("would have members but no Owner"), {
    code: "23514",
    constraint_name: "member_org_keeps_owner",
  }),
});

function updateRole(): Request {
  return new Request(
    "http://localhost:3000/api/auth/organization/update-member-role",
    {
      method: "POST",
      body: JSON.stringify({ memberId: "m_1", role: "member" }),
    }
  );
}

describe("auth route: an organization keeps its Owner", () => {
  beforeEach(() => {
    mockHandlerPost.mockReset();
  });

  it("answers better-auth's empty 500 for the refusal with a 409", async () => {
    // better-auth's onAPIError notes the refusal, then the router answers 500.
    mockHandlerPost.mockImplementation(() => {
      noteKeepsOwnerRefusal(refusal);
      return Promise.resolve(new Response(null, { status: 500 }));
    });

    const response = await POST(updateRole());

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      code: "ORGANIZATION_MUST_KEEP_OWNER",
      message: KEEPS_OWNER_MESSAGE,
    });
  });

  it("passes other answers through", async () => {
    mockHandlerPost.mockResolvedValue(Response.json({ ok: true }));

    const response = await POST(updateRole());

    expect(response.status).toBe(200);
  });
});
