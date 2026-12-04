import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockLimit } = vi.hoisted(() => ({ mockLimit: vi.fn() }));

vi.mock("@/lib/db", () => {
  const chain = {
    select: () => chain,
    from: () => chain,
    leftJoin: () => chain,
    where: () => chain,
    limit: mockLimit,
  };
  return { db: chain };
});

const invitationRow = (status: string): Record<string, unknown> => ({
  id: "inv_1",
  email: "joiner@example.com",
  role: "member",
  status,
  expiresAt: new Date(Date.now() + 86_400_000),
  organizationId: "org_1",
  organizationName: "Acme",
  inviterName: "Owner",
});

async function lookUp(status: string): Promise<Response> {
  mockLimit.mockResolvedValueOnce([invitationRow(status)]);
  const { GET } = await import("@/app/api/invitations/[inviteId]/route");
  return GET(new Request("http://localhost:3000/api/invitations/inv_1"), {
    params: Promise.resolve({ inviteId: "inv_1" }),
  });
}

describe("GET /api/invitations/[inviteId]", () => {
  beforeEach(async () => {
    const { __resetInviteFetchRateLimitForTests } = await import(
      "@/app/api/invitations/_lib/rate-limit"
    );
    __resetInviteFetchRateLimitForTests();
  });

  it("answers 410 for a cancelled invitation, so the page does not offer to accept it", async () => {
    const response = await lookUp("canceled");

    expect(response.status).toBe(410);
    expect(await response.json()).toEqual({
      error:
        "This invitation was cancelled. Ask the organization for a new one if you still need access.",
      canceled: true,
      invitation: { email: "joiner@example.com", organizationName: "Acme" },
    });
  });

  it("still returns a pending invitation", async () => {
    const response = await lookUp("pending");

    expect(response.status).toBe(200);
    expect((await response.json()).invitation.status).toBe("pending");
  });
});
