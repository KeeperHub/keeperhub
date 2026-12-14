import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  getSession,
  state,
  getInviteChallengeMessage,
  hasActiveOwner,
  verifyInviteChallenge,
  inserted,
} = vi.hoisted(() => ({
  getSession: vi.fn(),
  hasActiveOwner: vi.fn(),
  verifyInviteChallenge: vi.fn(),
  inserted: [] as unknown[],
  getInviteChallengeMessage: vi.fn(),
  state: { invite: {} as Record<string, unknown>, claimable: true },
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth", () => ({ auth: { api: { getSession } } }));
vi.mock("@/lib/org/active-owner", () => ({
  hasActiveOwner,
  lockOwnerRows: vi.fn(),
  NO_ACTIVE_OWNER_MESSAGE: "no active owner",
}));
vi.mock("@/lib/org/wallet-invite-challenge", () => ({
  getInviteChallengeMessage,
  verifyInviteChallenge,
}));
vi.mock("@/lib/security/audit-log", () => ({
  buildAuditMetadata: () => ({}),
  recordAuditEvent: vi.fn(),
}));
vi.mock("@/lib/db", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({ limit: () => Promise.resolve([state.invite]) }),
      }),
    }),
    // The join: claim the invitation, then insert the member.
    transaction: (run: (tx: unknown) => Promise<unknown>) =>
      run({
        update: () => ({
          set: () => ({
            where: () => ({
              returning: () =>
                Promise.resolve(state.claimable ? [{ id: "inv_1" }] : []),
            }),
          }),
        }),
        select: () => ({
          from: () => ({
            where: () => ({ limit: () => Promise.resolve([]) }),
          }),
        }),
        insert: () => ({
          values: (row: unknown) => {
            inserted.push(row);
            return Promise.resolve();
          },
        }),
      }),
  },
}));

import {
  GET,
  POST,
} from "@/app/api/organizations/invitations/[invitationId]/wallet-accept/route";

const WALLET_EMAIL = `0x${"ab".repeat(20)}@wallet.keeperhub.com`;

function get(): Promise<Response> {
  return GET(
    new Request("http://localhost/api/organizations/invitations/inv_1"),
    { params: Promise.resolve({ invitationId: "inv_1" }) }
  );
}

function post(): Promise<Response> {
  return POST(
    new Request("http://localhost/api/organizations/invitations/inv_1", {
      method: "POST",
      body: JSON.stringify({ signature: "0xsig" }),
    }),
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
    verifyInviteChallenge.mockResolvedValue(true);
    state.claimable = true;
    inserted.length = 0;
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

  it("names an unknown invitation not_found, so the page can close", async () => {
    state.invite = undefined as unknown as Record<string, unknown>;

    const response = await get();

    expect(response.status).toBe(404);
    expect((await response.json()).code).toBe("not_found");
  });

  it("refuses when the organization's Owner was deactivated", async () => {
    hasActiveOwner.mockResolvedValue(false);

    const response = await get();

    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe("no_active_owner");
    expect(hasActiveOwner).toHaveBeenCalledWith(expect.anything(), "org_1");
    expect(getInviteChallengeMessage).not.toHaveBeenCalled();
  });

  it("joins once the invitation is claimed", async () => {
    const response = await post();

    expect(response.status).toBe(200);
    expect(inserted).toHaveLength(1);
  });

  it("does not join when the invitation closed during the signature", async () => {
    state.claimable = false;

    const response = await post();

    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe("not_pending");
    expect(inserted).toHaveLength(0);
  });

  it("does not join when the Owner was deactivated during the signature", async () => {
    // Active at the first check, gone by the join.
    hasActiveOwner.mockResolvedValueOnce(true).mockResolvedValueOnce(false);

    const response = await post();

    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe("no_active_owner");
    expect(inserted).toHaveLength(0);
  });
});
