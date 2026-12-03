import { beforeEach, describe, expect, it, vi } from "vitest";

const { getSession, state, getInviteChallengeMessage, hasActiveOwner } =
  vi.hoisted(() => ({
    getSession: vi.fn(),
    hasActiveOwner: vi.fn(),
    getInviteChallengeMessage: vi.fn(),
    state: { invite: {} as Record<string, unknown> },
  }));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth", () => ({ auth: { api: { getSession } } }));
vi.mock("@/lib/org/active-owner", () => ({ hasActiveOwner }));
vi.mock("@/lib/org/wallet-invite-challenge", () => ({
  getInviteChallengeMessage,
  verifyInviteChallenge: vi.fn(),
}));
vi.mock("@/lib/db", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({ limit: () => Promise.resolve([state.invite]) }),
      }),
    }),
  },
}));

import { GET } from "@/app/api/organizations/invitations/[invitationId]/wallet-accept/route";

const WALLET_EMAIL = `0x${"ab".repeat(20)}@wallet.keeperhub.com`;

function get(): Promise<Response> {
  return GET(
    new Request("http://localhost/api/organizations/invitations/inv_1"),
    { params: Promise.resolve({ invitationId: "inv_1" }) }
  );
}

describe("wallet invitation accept: role", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getSession.mockResolvedValue({
      user: { id: "u_wallet", email: WALLET_EMAIL },
    });
    getInviteChallengeMessage.mockResolvedValue("sign this");
    hasActiveOwner.mockResolvedValue(true);
    state.invite = {
      id: "inv_1",
      email: WALLET_EMAIL,
      role: "member",
      status: "pending",
      organizationId: "org_1",
      expiresAt: new Date(Date.now() + 60_000),
    };
  });

  it.each(["member", "admin", "viewer", null])(
    "goes on for a %j invitation",
    async (role) => {
      state.invite.role = role;

      const response = await get();

      expect(response.status).toBe(200);
    }
  );

  it.each(["owner", "admin,owner"])(
    "refuses a %j invitation: it skips better-auth's role hooks",
    async (role) => {
      state.invite.role = role;

      const response = await get();

      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.code).toBe("invalid_role");
      expect(body.error).toContain("Ask the organization for a new one");
      expect(getInviteChallengeMessage).not.toHaveBeenCalled();
    }
  );

  it("refuses when the organization's Owner was deactivated", async () => {
    hasActiveOwner.mockResolvedValue(false);

    const response = await get();

    expect(response.status).toBe(400);
    expect(hasActiveOwner).toHaveBeenCalledWith(expect.anything(), "org_1");
    expect(getInviteChallengeMessage).not.toHaveBeenCalled();
  });
});
