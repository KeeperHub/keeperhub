import { beforeEach, describe, expect, it, vi } from "vitest";

const ACTOR_ROWS = [{ name: "Ada Lovelace", email: "actor@example.com" }];

const owner = (deliverable: string | null) => ({
  userId: `user-${deliverable}`,
  role: "owner",
  email: "login@example.com",
  name: null,
  deliverable,
});

function actorBuilder() {
  const builder = {
    from: () => builder,
    where: () => builder,
    limit: () => Promise.resolve(ACTOR_ROWS),
  };
  return builder;
}

const { sendSecurityAlertEmail, loadOrgMembers, logSystemWarn } = vi.hoisted(
  () => ({
    logSystemWarn: vi.fn(),
    sendSecurityAlertEmail: vi.fn().mockResolvedValue(true),
    loadOrgMembers: vi.fn(),
  })
);

vi.mock("server-only", () => ({}));
vi.mock("@/lib/logging", () => ({
  ErrorCategory: { EXTERNAL_SERVICE: "external_service" },
  logSystemWarn,
}));
vi.mock("@/lib/db", () => ({ db: { select: () => actorBuilder() } }));
vi.mock("@/lib/email", () => ({ sendSecurityAlertEmail }));
vi.mock("@/lib/notifications/org-recipients", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/lib/notifications/org-recipients")
  >()),
  loadOrgMembers,
}));

import { notifyOwnersOfHighRiskAction } from "@/lib/security/audit-owner-alert";

// Let the fire-and-forget promise chain settle.
function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

const baseInput = {
  action: "wallet.private_key_exported",
  organizationId: "org-1",
  actorUserId: "user-1",
  actorLabel: null,
  resourceType: "wallet",
  when: new Date("2026-06-15T00:00:00.000Z"),
};

beforeEach(() => {
  sendSecurityAlertEmail.mockClear();
  loadOrgMembers.mockReset().mockResolvedValue([owner("owner@example.com")]);
});

describe("notifyOwnersOfHighRiskAction", () => {
  it("emails each owner for a high-risk action, resolving the actor's name", async () => {
    notifyOwnersOfHighRiskAction(baseInput);
    await flush();

    expect(sendSecurityAlertEmail).toHaveBeenCalledTimes(1);
    expect(sendSecurityAlertEmail).toHaveBeenCalledWith({
      email: "owner@example.com",
      actionPhrase: "exported a wallet private key",
      actorLabel: "Ada Lovelace",
      when: baseInput.when,
      resourceType: "wallet",
    });
  });

  it("emails the address that reaches each owner, once, and skips the unreachable", async () => {
    loadOrgMembers.mockResolvedValue([
      owner("confirmed@example.com"),
      owner("confirmed@example.com"),
      owner(null),
    ]);
    notifyOwnersOfHighRiskAction(baseInput);
    await flush();

    // loadOrgMembers leaves out deactivated accounts.
    expect(loadOrgMembers).toHaveBeenCalledWith("org-1", ["owner"]);
    expect(
      sendSecurityAlertEmail.mock.calls.map(([mail]) => mail.email)
    ).toEqual(["confirmed@example.com"]);
  });

  it("logs it, without an address, when no owner can be emailed", async () => {
    loadOrgMembers.mockResolvedValue([owner(null)]);
    notifyOwnersOfHighRiskAction(baseInput);
    await flush();

    expect(sendSecurityAlertEmail).not.toHaveBeenCalled();
    expect(logSystemWarn).toHaveBeenCalledOnce();
    expect(JSON.stringify(logSystemWarn.mock.calls)).not.toContain("@example");
  });

  it("prefers a denormalized actorLabel over a user lookup", async () => {
    notifyOwnersOfHighRiskAction({
      ...baseInput,
      actorLabel: "KeeperHub admin",
    });
    await flush();

    expect(sendSecurityAlertEmail).toHaveBeenCalledWith(
      expect.objectContaining({ actorLabel: "KeeperHub admin" })
    );
  });

  it("is a no-op for a non-high-risk action", async () => {
    notifyOwnersOfHighRiskAction({ ...baseInput, action: "project.created" });
    await flush();
    expect(sendSecurityAlertEmail).not.toHaveBeenCalled();
  });

  it("is a no-op when there is no organization context", async () => {
    notifyOwnersOfHighRiskAction({ ...baseInput, organizationId: null });
    await flush();
    expect(sendSecurityAlertEmail).not.toHaveBeenCalled();
  });
});
