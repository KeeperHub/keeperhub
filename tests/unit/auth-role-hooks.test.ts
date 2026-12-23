import { beforeEach, describe, expect, it, vi } from "vitest";

// lib/auth pulls in lib/redis (via login-risk) which imports ioredis.
vi.mock("server-only", () => ({}));
vi.mock("ioredis", () => ({ Redis: class {} }));
const { hasActiveOwner } = vi.hoisted(() => ({ hasActiveOwner: vi.fn() }));
vi.mock("@/lib/org/active-owner", () => ({
  hasActiveOwner,
  NO_ACTIVE_OWNER_MESSAGE: "no active owner",
}));
const { keepJoinIfOwnerActive, recordAuditEvent } = vi.hoisted(() => ({
  keepJoinIfOwnerActive: vi.fn(),
  recordAuditEvent: vi.fn(),
}));
vi.mock("@/lib/org/join-guard", () => ({ keepJoinIfOwnerActive }));
const { logSystemError, logSystemWarn } = vi.hoisted(() => ({
  logSystemError: vi.fn(),
  logSystemWarn: vi.fn(),
}));
vi.mock("@/lib/logging", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/logging")>()),
  logSystemError,
  logSystemWarn,
}));
vi.mock("@/lib/security/audit-log", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/security/audit-log")>()),
  recordAuditEvent,
}));

import { auth } from "@/lib/auth";
import {
  INVITATION_ROLE_MESSAGE,
  OWNER_ROLE_MESSAGE,
  ROLE_CHOICE_MESSAGE,
} from "@/lib/org/assignable-role";

type Hook = (data: unknown) => Promise<void>;

// The hooks better-auth runs on its own member and invitation endpoints.
function hook(name: string): Hook {
  const plugin = auth.options.plugins?.find((p) => p.id === "organization") as
    | { options?: { organizationHooks?: Record<string, Hook> } }
    | undefined;
  const found = plugin?.options?.organizationHooks?.[name];
  if (!found) {
    throw new Error(`${name} is not registered`);
  }
  return found;
}

describe("better-auth role hooks", () => {
  it("refuses changing the owner's role", async () => {
    await expect(
      hook("beforeUpdateMemberRole")({
        member: { role: "owner" },
        newRole: "admin",
      })
    ).rejects.toThrow(OWNER_ROLE_MESSAGE);
  });

  it("refuses making an admin the owner", async () => {
    await expect(
      hook("beforeUpdateMemberRole")({
        member: { role: "admin" },
        newRole: "owner",
      })
    ).rejects.toThrow(ROLE_CHOICE_MESSAGE);
  });

  it("allows an ordinary role change", async () => {
    await expect(
      hook("beforeUpdateMemberRole")({
        member: { role: "member" },
        newRole: "admin",
      })
    ).resolves.toBeUndefined();
  });

  it("refuses inviting someone as owner", async () => {
    await expect(
      hook("beforeCreateInvitation")({
        invitation: { role: "owner", email: "new@example.com" },
      })
    ).rejects.toThrow(ROLE_CHOICE_MESSAGE);
  });

  it("refuses joining an organization whose Owner was deactivated", async () => {
    hasActiveOwner.mockResolvedValueOnce(false);

    await expect(
      hook("beforeAcceptInvitation")({
        invitation: { role: "member", organizationId: "org_1" },
      })
    ).rejects.toMatchObject({ status: "CONFLICT", message: "no active owner" });
    expect(hasActiveOwner).toHaveBeenCalledWith(expect.anything(), "org_1");
  });

  it("lets an invitation be accepted while the Owner is active", async () => {
    hasActiveOwner.mockResolvedValueOnce(true);

    await expect(
      hook("beforeAcceptInvitation")({
        invitation: { role: "member", organizationId: "org_1" },
      })
    ).resolves.toBeUndefined();
  });

  it("refuses accepting an old invitation as owner", async () => {
    await expect(
      hook("beforeAcceptInvitation")({ invitation: { role: "owner" } })
    ).rejects.toThrow(INVITATION_ROLE_MESSAGE);
  });

  it("refuses adding a member with a role list", async () => {
    await expect(
      hook("beforeAddMember")({ member: { role: "admin,owner" } })
    ).rejects.toThrow(ROLE_CHOICE_MESSAGE);
  });

  describe("after an invitation is accepted", () => {
    beforeEach(() => {
      recordAuditEvent.mockClear();
    });

    const accepted = {
      invitation: { id: "inv_1" },
      member: { id: "mem_1", role: "member" },
      user: { id: "u_1" },
      organization: { id: "org_1" },
    };

    it("undoes the join when the Owner was deactivated meanwhile", async () => {
      keepJoinIfOwnerActive.mockResolvedValueOnce(false);

      await expect(
        hook("afterAcceptInvitation")(accepted)
      ).rejects.toMatchObject({
        status: "CONFLICT",
        body: { message: "no active owner", code: "NO_ACTIVE_OWNER" },
      });
      expect(keepJoinIfOwnerActive).toHaveBeenCalledWith({
        organizationId: "org_1",
        memberId: "mem_1",
        userId: "u_1",
        invitationId: "inv_1",
      });
      expect(recordAuditEvent).toHaveBeenCalledTimes(1);
      expect(recordAuditEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "member.join_undone",
          resourceId: "mem_1",
          metadata: { invitationId: "inv_1" },
        })
      );
      expect(logSystemWarn).toHaveBeenCalledWith(
        expect.anything(),
        "[Org] Undid a join: the organization has no active Owner",
        undefined,
        { organizationId: "org_1", invitationId: "inv_1" }
      );
    });

    it("keeps the join when the re-check itself fails", async () => {
      keepJoinIfOwnerActive.mockRejectedValueOnce(new Error("db down"));

      await expect(
        hook("afterAcceptInvitation")(accepted)
      ).resolves.toBeUndefined();
      expect(recordAuditEvent).toHaveBeenCalledWith(
        expect.objectContaining({ action: "member.joined" })
      );
      expect(logSystemError).toHaveBeenCalledWith(
        expect.anything(),
        "[Org] Owner re-check after invitation accept failed",
        expect.any(Error),
        { organizationId: accepted.organization.id }
      );
    });

    it("keeps the join and records it while the Owner is active", async () => {
      keepJoinIfOwnerActive.mockResolvedValueOnce(true);

      await expect(
        hook("afterAcceptInvitation")(accepted)
      ).resolves.toBeUndefined();
      expect(recordAuditEvent).toHaveBeenCalledWith(
        expect.objectContaining({ action: "member.joined" })
      );
    });
  });
});
