import { beforeEach, describe, expect, it, vi } from "vitest";

// Chainable drizzle-query stubs. resolveOwnerEmails ends on `.where()`;
// resolveActorLabel ends on `.limit()`. The terminal method returns the
// resolved rows so the builder never needs a `then` property. The query shape
// is picked by the selection: resolveActorLabel selects `{ name, email }`,
// resolveOwnerEmails selects `{ email, stepUpEmail }`. Wallet accounts are
// reached at their step-up email, or not at all without one.
const OWNER_ROWS = [
  { email: "owner@example.com", stepUpEmail: null },
  {
    email: "0xabc@wallet.keeperhub.com",
    stepUpEmail: "wallet-owner@example.com",
  },
  { email: "0xdef@wallet.keeperhub.com", stepUpEmail: null },
];
const ACTOR_ROWS = [{ name: "Ada Lovelace", email: "actor@example.com" }];
const owners = { rows: OWNER_ROWS };

function ownerBuilder() {
  const builder = {
    from: () => builder,
    innerJoin: () => builder,
    where: () => Promise.resolve(owners.rows),
  };
  return builder;
}

function actorBuilder() {
  const builder = {
    from: () => builder,
    where: () => builder,
    limit: () => Promise.resolve(ACTOR_ROWS),
  };
  return builder;
}

const { sendSecurityAlertEmail } = vi.hoisted(() => ({
  sendSecurityAlertEmail: vi.fn().mockResolvedValue(true),
}));

vi.mock("@/lib/db", () => ({
  db: {
    select: (selection: Record<string, unknown>) =>
      "name" in selection ? actorBuilder() : ownerBuilder(),
  },
}));
vi.mock("@/lib/db/schema", () => ({
  member: { organizationId: {}, role: {}, userId: {} },
  users: { id: {}, email: {}, name: {}, stepUpEmail: {} },
}));
vi.mock("@/lib/email", () => ({ sendSecurityAlertEmail }));
const { logWarn } = vi.hoisted(() => ({ logWarn: vi.fn() }));
vi.mock("@/lib/logging", () => ({ logWarn }));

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
  logWarn.mockClear();
  owners.rows = OWNER_ROWS;
});

describe("notifyOwnersOfHighRiskAction", () => {
  it("emails each owner for a high-risk action, resolving the actor's name", async () => {
    notifyOwnersOfHighRiskAction(baseInput);
    await flush();

    expect(sendSecurityAlertEmail).toHaveBeenCalledTimes(2);
    expect(sendSecurityAlertEmail).toHaveBeenCalledWith({
      email: "owner@example.com",
      actionPhrase: "exported a wallet private key",
      actorLabel: "Ada Lovelace",
      when: baseInput.when,
      resourceType: "wallet",
      details: [],
    });
    expect(sendSecurityAlertEmail).toHaveBeenCalledWith(
      expect.objectContaining({ email: "wallet-owner@example.com" })
    );
  });

  it("warns when no owner has an inbox to alert", async () => {
    owners.rows = [{ email: "0xdef@wallet.keeperhub.com", stepUpEmail: null }];
    notifyOwnersOfHighRiskAction(baseInput);
    await flush();
    expect(sendSecurityAlertEmail).not.toHaveBeenCalled();
    expect(logWarn).toHaveBeenCalledWith(
      expect.stringContaining("no owner inbox"),
      { organization_id: "org-1", action: baseInput.action }
    );
  });

  it("passes the detail lines, e.g. the added wallet", async () => {
    notifyOwnersOfHighRiskAction({
      ...baseInput,
      action: "org_wallet.added",
      details: ["Wallet: Treasury (0x1)"],
    });
    await flush();
    expect(sendSecurityAlertEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        actionPhrase: "added an org wallet",
        details: ["Wallet: Treasury (0x1)"],
      })
    );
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
