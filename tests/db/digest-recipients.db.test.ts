import "dotenv/config";
import { eq } from "drizzle-orm";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

const { sendDigest, sendOff, getDigest, eligible, caller, audit } = vi.hoisted(
  () => ({
    audit: vi.fn(),
    sendDigest: vi.fn(),
    sendOff: vi.fn(),
    getDigest: vi.fn(),
    eligible: vi.fn(),
    caller: { userId: "" },
  })
);

vi.mock("server-only", () => ({}));
// tests/setup.ts mocks @/lib/db; this suite needs the real database.
vi.unmock("@/lib/db");
vi.mock("@/lib/email", () => ({
  sendWorkflowExecutionDigestEmail: sendDigest,
  sendDigestOffEmail: sendOff,
}));
vi.mock("@/lib/features/server", () => ({ isFeatureEnabledForOrg: eligible }));
// The trail is append-only: real rows could never be cleaned up.
vi.mock("@/lib/security/audit-log", () => ({
  recordAuditEvent: audit,
  buildAuditMetadata: () => ({}),
}));
vi.mock("@/lib/internal-service-auth", () => ({
  authenticateInternalService: () => ({ authenticated: true }),
}));
vi.mock("@/lib/middleware/auth-helpers", () => ({
  getDualAuthContext: () => ({
    userId: caller.userId,
    organizationId: ORG,
    authMethod: "session",
    apiKeyId: null,
  }),
}));
vi.mock("@/lib/notifications/execution-digest", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/lib/notifications/execution-digest")
  >()),
  getOrgExecutionDigest: getDigest,
}));

import { GET as runJob } from "@/app/api/internal/execution-digest/route";
import {
  GET as getSettings,
  PUT as putSettings,
} from "@/app/api/organizations/[organizationId]/execution-digest/route";
import { db } from "@/lib/db";
import {
  member,
  organization,
  workflowExecutionDigestSettings as settings,
  users,
} from "@/lib/db/schema";
import { planIncludesDigest } from "@/lib/notifications/digest-recipients";
import { applyDigestChoice, offersDigest } from "@/lib/org/transfer-digest";
import { AUDIT_ACTIONS } from "@/lib/security/audit-actions";

const SKIP =
  !process.env.DATABASE_URL || process.env.SKIP_INFRA_TESTS === "true";

const ORG = "test_digest_rcpt_org";
const id = (name: string): string => `test_digest_rcpt_${name}`;
const OWNER = id("owner");
const ADMIN = id("admin");
const ADMIN_2 = id("admin2");
const PLAIN = id("member");
const WALLET = id("wallet");
const mail = (user: string): string => `${user}@digest.test`;
const WALLET_LOGIN = `0x${"ab".repeat(20)}@wallet.keeperhub.com`;
const ROLES: [string, string][] = [
  [OWNER, "owner"],
  [ADMIN, "admin"],
  [ADMIN_2, "admin"],
  [WALLET, "admin"],
  [PLAIN, "member"],
];

const store = async (
  subscriberUserIds: string[],
  enabled = true
): Promise<void> => {
  await db.insert(settings).values({
    organizationId: ORG,
    enabled,
    cadences: ["daily"],
    subscriberUserIds,
  });
};

const stored = async () =>
  (await db.select().from(settings).where(eq(settings.organizationId, ORG)))[0];

/** Runs `work` while another save of the subscribers is not committed yet. */
const duringSave = async <T>(
  subscriberUserIds: string[],
  work: () => Promise<T>
): Promise<T> => {
  let running: Promise<T> | undefined;
  await db.transaction(async (tx) => {
    await tx
      .update(settings)
      .set({ subscriberUserIds })
      .where(eq(settings.organizationId, ORG));
    running = work();
    await new Promise((resolve) => setTimeout(resolve, 400));
  });
  return running as Promise<T>;
};

const setUser = async (
  userId: string,
  values: Partial<typeof users.$inferInsert>
): Promise<void> => {
  await db.update(users).set(values).where(eq(users.id, userId));
};

const context = { params: Promise.resolve({ organizationId: ORG }) };
const url = `http://localhost/api/organizations/${ORG}/execution-digest`;
const read = async () => (await getSettings(new Request(url), context)).json();
const save = (body: unknown): Promise<Response> =>
  putSettings(
    new Request(url, { method: "PUT", body: JSON.stringify(body) }),
    context
  );
const job = async () =>
  (
    await runJob(new Request("http://localhost/api/internal/execution-digest"))
  ).json();
const digestSentTo = (): string[] =>
  sendDigest.mock.calls
    .map(([data]) => data)
    .filter((data) => data.organizationId === ORG)
    .map((data) => data.to);
const offSentTo = (): string[] => sendOff.mock.calls.map(([d]) => d.email);

describe.skipIf(SKIP)("digest recipients (db-backed)", () => {
  async function cleanup(): Promise<void> {
    await db.delete(settings).where(eq(settings.organizationId, ORG));
    await db.delete(member).where(eq(member.organizationId, ORG));
    await db.delete(organization).where(eq(organization.id, ORG));
    for (const [userId] of ROLES) {
      await db.delete(users).where(eq(users.id, userId));
    }
  }

  beforeAll(cleanup);
  afterAll(cleanup);

  beforeEach(async () => {
    vi.clearAllMocks();
    // The job goes through the whole database: only this org has the plan, so
    // it leaves every other one alone.
    eligible.mockImplementation((_feature, org) =>
      Promise.resolve(org === ORG)
    );
    sendOff.mockResolvedValue(true);
    getDigest.mockResolvedValue({ total: 3, skipped: 0 });
    caller.userId = OWNER;
    await cleanup();
    const now = new Date();
    await db
      .insert(organization)
      .values({ id: ORG, name: "Acme Ops", slug: ORG, createdAt: now });
    await db.insert(users).values(
      ROLES.map(([userId]) => ({
        id: userId,
        name: userId,
        email: userId === WALLET ? WALLET_LOGIN : mail(userId),
        emailVerified: userId !== WALLET,
        createdAt: now,
        updatedAt: now,
      }))
    );
    await db.insert(member).values(
      ROLES.map(([userId, role]) => ({
        id: `${userId}_m`,
        organizationId: ORG,
        userId,
        role,
        createdAt: now,
      }))
    );
  });

  describe("settings", () => {
    it("shows only the subscribers who can get it", async () => {
      await setUser(ADMIN_2, { deactivatedAt: new Date() });
      await store([OWNER, PLAIN, ADMIN_2, WALLET, "gone"]);

      const body = await read();

      expect(body).toMatchObject({
        enabled: true,
        noRecipients: false,
        subscriberUserIds: [OWNER],
      });
      const people = body.members as { userId: string; reachable: boolean }[];
      expect(
        Object.fromEntries(people.map((m) => [m.userId, m.reachable]))
      ).toEqual({ [OWNER]: true, [ADMIN]: true, [WALLET]: false });
    });

    it("shows a digest nobody can get as off, and says so", async () => {
      await store([PLAIN]);
      expect(await read()).toMatchObject({
        enabled: false,
        noRecipients: true,
        subscriberUserIds: [],
        cadences: ["daily"],
      });
      expect((await stored()).enabled).toBe(true);
    });

    it("does not say so for a digest that is off", async () => {
      await store([PLAIN], false);
      expect(await read()).toMatchObject({
        enabled: false,
        noRecipients: false,
      });
    });

    it("never returns a wallet account's confirmed address", async () => {
      await setUser(WALLET, { stepUpEmail: "private@digest.test" });
      await store([WALLET]);
      const body = await read();
      expect(body.subscriberUserIds).toEqual([WALLET]);
      expect(JSON.stringify(body)).not.toContain("private@digest.test");
      expect(JSON.stringify(body)).toContain(WALLET_LOGIN);
    });

    it("saves only people who can get it", async () => {
      const res = await save({
        enabled: true,
        cadences: ["weekly"],
        subscriberUserIds: [ADMIN, PLAIN, WALLET],
      });
      expect(res.status).toBe(200);
      expect((await res.json()).subscriberUserIds).toEqual([ADMIN]);
      expect((await stored()).subscriberUserIds).toEqual([ADMIN]);
    });

    it("records what a save replaced", async () => {
      await store([ADMIN_2, OWNER]);
      await save({
        enabled: true,
        cadences: ["daily"],
        subscriberUserIds: [OWNER, ADMIN],
      });
      expect(audit).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          before: {
            enabled: true,
            cadences: ["daily"],
            subscriberUserIds: [ADMIN_2, OWNER],
          },
          after: {
            enabled: true,
            cadences: ["daily"],
            subscriberUserIds: [OWNER, ADMIN],
          },
        })
      );
    });

    it("records what it replaced when another save was under way", async () => {
      await store([OWNER]);
      await duringSave([ADMIN_2], () =>
        save({ enabled: true, cadences: ["daily"], subscriberUserIds: [ADMIN] })
      );
      expect(audit.mock.calls[0][0].before.subscriberUserIds).toEqual([
        ADMIN_2,
      ]);
    });

    it("does not record a new order as a change", async () => {
      await store([ADMIN_2, OWNER]);
      const { subscriberUserIds } = await read();
      await save({
        enabled: true,
        cadences: ["weekly"],
        subscriberUserIds: [...subscriberUserIds].reverse(),
      });
      await save({
        enabled: true,
        cadences: ["weekly"],
        subscriberUserIds: [OWNER, ADMIN_2],
      });
      expect(audit).toHaveBeenCalledTimes(2);
      for (const [event] of audit.mock.calls) {
        expect(event.after.subscriberUserIds).toEqual([ADMIN_2, OWNER]);
      }
    });

    it("refuses to turn it on when none of them can", async () => {
      const res = await save({
        enabled: true,
        cadences: ["weekly"],
        subscriberUserIds: [PLAIN, WALLET],
      });
      expect(res.status).toBe(400);
      expect(await stored()).toBeUndefined();
    });
  });

  describe("send job", () => {
    it("emails only the subscribers who can get it", async () => {
      await setUser(ADMIN, { deactivatedAt: new Date() });
      await store([OWNER, PLAIN, WALLET, ADMIN]);
      await job();
      expect(digestSentTo()).toEqual([mail(OWNER)]);
      expect(sendOff).not.toHaveBeenCalled();
      expect((await stored()).lastSent.daily).toBeDefined();
    });

    it("emails a wallet account at its confirmed address, one email per address", async () => {
      await setUser(WALLET, { stepUpEmail: "confirmed@digest.test" });
      await store([WALLET]);
      await job();
      expect(digestSentTo()).toEqual(["confirmed@digest.test"]);

      sendDigest.mockClear();
      await setUser(WALLET, { stepUpEmail: mail(OWNER) });
      await db
        .update(settings)
        .set({ subscriberUserIds: [OWNER, WALLET], lastSent: {} })
        .where(eq(settings.organizationId, ORG));
      await job();
      expect(digestSentTo()).toEqual([mail(OWNER)]);
    });

    it("turns off a digest nobody can get and tells the owner, even with no runs", async () => {
      getDigest.mockResolvedValue({ total: 0, skipped: 0 });
      await store([PLAIN]);

      const answer = await job();

      expect(answer).toMatchObject({ sent: 0, errors: 0, notified: [] });
      expect(answer.skipped).toBe(answer.orgsProcessed);
      expect(digestSentTo()).toEqual([]);
      expect(sendOff).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          email: mail(OWNER),
          organizationName: "Acme Ops",
          settingsUrl: expect.stringContaining(
            `/settings/${ORG}/notifications`
          ),
        })
      );
      expect(await stored()).toMatchObject({
        enabled: false,
        cadences: ["daily"],
        subscriberUserIds: [PLAIN],
      });
      expect((await stored()).lastSent).toEqual({});
      const kept = { cadences: ["daily"], subscriberUserIds: [PLAIN] };
      expect(audit).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          action: AUDIT_ACTIONS.orgDigestSettingsChanged,
          actor: expect.objectContaining({
            userId: null,
            organizationId: ORG,
            authMethod: "internal",
            actorLabel: "Execution digest",
          }),
          // In the same transaction as the change.
          executor: expect.objectContaining({ rollback: expect.anything() }),
          before: { enabled: true, ...kept },
          after: { enabled: false, ...kept },
        })
      );

      // Off now, so the next run does not email again.
      await job();
      expect(sendOff).toHaveBeenCalledTimes(1);
    });

    it("turns it off and emails once when two jobs run together", async () => {
      await store([PLAIN]);
      await Promise.all([job(), job()]);
      expect(sendOff).toHaveBeenCalledTimes(1);
      expect(audit).toHaveBeenCalledTimes(1);
    });

    it("turns off every frequency with the first one that is due", async () => {
      await store([PLAIN]);
      await db
        .update(settings)
        .set({
          cadences: ["daily", "weekly"],
          lastSent: { weekly: new Date().toISOString() },
        })
        .where(eq(settings.organizationId, ORG));
      await job();
      expect(await stored()).toMatchObject({
        enabled: false,
        cadences: ["daily", "weekly"],
      });
    });

    it("stays off when the email fails", async () => {
      sendOff.mockResolvedValue(false);
      await store([PLAIN]);
      expect((await job()).errors).toBe(0);
      expect((await stored()).enabled).toBe(false);
    });

    it("only records it when nobody can be emailed", async () => {
      for (const userId of [OWNER, ADMIN, ADMIN_2]) {
        await setUser(userId, { emailVerified: false });
      }
      await store([PLAIN]);
      expect((await job()).errors).toBe(0);
      expect(sendOff).not.toHaveBeenCalled();
      expect(audit).toHaveBeenCalledTimes(1);
      expect((await stored()).enabled).toBe(false);
    });

    it("tells each admin on their own when the owner cannot be emailed", async () => {
      await setUser(OWNER, { emailVerified: false });
      await store([PLAIN]);
      await job();
      expect(offSentTo().sort()).toEqual([mail(ADMIN), mail(ADMIN_2)].sort());
    });

    it("sends after all when a subscriber became an admin at that moment", async () => {
      await store([PLAIN]);
      // The change lands after the first look and before the lock.
      const transaction = db.transaction.bind(db);
      vi.spyOn(db, "transaction").mockImplementationOnce(async (...args) => {
        await db
          .update(member)
          .set({ role: "admin" })
          .where(eq(member.userId, PLAIN));
        return transaction(...args);
      });
      await job();
      expect(digestSentTo()).toEqual([mail(PLAIN)]);
      expect(sendOff).not.toHaveBeenCalled();
    });

    it("waits for a save under way, and does nothing when it turned it off", async () => {
      await store([PLAIN]);
      let running: Promise<unknown> = Promise.resolve();
      await db.transaction(async (tx) => {
        await tx
          .update(settings)
          .set({ enabled: false })
          .where(eq(settings.organizationId, ORG));
        // The job still reads it as on, then has to wait for this commit.
        running = job();
        await new Promise((resolve) => setTimeout(resolve, 400));
      });
      await running;
      expect(sendOff).not.toHaveBeenCalled();
      expect(audit).not.toHaveBeenCalled();
    });

    it("does nothing when another run already sent it at that moment", async () => {
      await store([PLAIN]);
      const transaction = db.transaction.bind(db);
      vi.spyOn(db, "transaction").mockImplementationOnce(async (...args) => {
        await db
          .update(settings)
          .set({ lastSent: { daily: new Date().toISOString() } })
          .where(eq(settings.organizationId, ORG));
        return transaction(...args);
      });
      await job();
      expect((await stored()).enabled).toBe(true);
      expect(sendOff).not.toHaveBeenCalled();
    });

    it("leaves it on when the plan does not include it", async () => {
      eligible.mockResolvedValue(false);
      await store([PLAIN]);
      await job();
      expect((await stored()).enabled).toBe(true);
      expect(sendOff).not.toHaveBeenCalled();
    });

    it("leaves a digest that is not due alone", async () => {
      await store([PLAIN]);
      await db
        .update(settings)
        .set({ lastSent: { daily: new Date().toISOString() } })
        .where(eq(settings.organizationId, ORG));
      await job();
      expect((await stored()).enabled).toBe(true);
      expect(sendOff).not.toHaveBeenCalled();
    });

    it("skips a deactivated organization", async () => {
      await store([PLAIN]);
      await db
        .update(organization)
        .set({ deactivatedAt: new Date() })
        .where(eq(organization.id, ORG));
      await job();
      expect((await stored()).enabled).toBe(true);
      expect(sendOff).not.toHaveBeenCalled();
    });
  });

  describe("ownership transfer", () => {
    const people = {
      organizationId: ORG,
      previousOwnerUserId: OWNER,
      newOwnerUserId: ADMIN,
    };
    // The roles are already swapped when the choice is applied.
    const choose = (takeOver: boolean, planIncluded = true) =>
      db.transaction(async (tx) => {
        await tx
          .update(member)
          .set({ role: "admin" })
          .where(eq(member.userId, OWNER));
        await tx
          .update(member)
          .set({ role: "owner" })
          .where(eq(member.userId, ADMIN));
        return applyDigestChoice(tx, { ...people, takeOver, planIncluded });
      });

    const LAST_SENT = { daily: "2026-12-01T08:00:00.000Z" };
    const storeSent = async (subscriberUserIds: string[]): Promise<void> => {
      await store(subscriberUserIds);
      await db
        .update(settings)
        .set({ lastSent: LAST_SENT })
        .where(eq(settings.organizationId, ORG));
    };

    it("offers it when the owner gets it and the new one does not", async () => {
      await store([OWNER, ADMIN_2]);
      expect(await offersDigest(people)).toBe(true);
    });

    it.each([
      ["with a confirmed email", "inbox@digest.test", true],
      ["without one", null, false],
    ])(
      "asks a wallet account %s: %s -> %s",
      async (_name, stepUpEmail, offered) => {
        await store([OWNER]);
        await setUser(WALLET, { stepUpEmail });
        expect(await offersDigest({ ...people, newOwnerUserId: WALLET })).toBe(
          offered
        );
      }
    );

    const NOT_OFFERED: [string, () => Promise<unknown>][] = [
      ["there are no settings", () => Promise.resolve()],
      ["it is off", () => store([OWNER], false)],
      ["the owner does not get it", () => store([ADMIN_2])],
      ["the new owner already gets it", () => store([OWNER, ADMIN])],
      [
        "the owner cannot be emailed",
        async () => {
          await store([OWNER, ADMIN_2]);
          await setUser(OWNER, { emailVerified: false });
        },
      ],
      [
        "the new owner cannot be emailed",
        async () => {
          await store([OWNER]);
          await setUser(ADMIN, { emailVerified: false });
        },
      ],
      [
        "the owner is deactivated",
        async () => {
          await store([OWNER, ADMIN_2]);
          await setUser(OWNER, { deactivatedAt: new Date() });
        },
      ],
      [
        "the plan does not include it",
        async () => {
          await store([OWNER]);
          eligible.mockResolvedValue(false);
        },
      ],
    ];
    it.each(NOT_OFFERED)(
      "does not offer it when %s",
      async (_name, arrange) => {
        await arrange();
        expect(await offersDigest(people)).toBe(false);
      }
    );

    it("puts the new owner in the previous one's place", async () => {
      await storeSent([OWNER, ADMIN_2, PLAIN]);
      const result = await choose(true);
      expect(result.outcome).toBe("taken_over");
      expect(result.audit?.before.subscriberUserIds).toContain(OWNER);
      expect(await stored()).toMatchObject({
        enabled: true,
        cadences: ["daily"],
        lastSent: LAST_SENT,
        subscriberUserIds: [ADMIN, ADMIN_2, PLAIN],
      });
    });

    it("keeps it on for the others when the new owner says no", async () => {
      await storeSent([OWNER, ADMIN_2]);
      expect((await choose(false)).outcome).toBe("left_to_others");
      expect(await stored()).toMatchObject({
        enabled: true,
        cadences: ["daily"],
        lastSent: LAST_SENT,
        subscriberUserIds: [ADMIN_2],
      });
    });

    it("turns it off when the new owner says no and nobody else can get it", async () => {
      await storeSent([OWNER, PLAIN]);
      expect((await choose(false)).outcome).toBe("turned_off");
      expect(await stored()).toMatchObject({
        enabled: false,
        cadences: ["daily"],
        lastSent: LAST_SENT,
        subscriberUserIds: [PLAIN],
      });
    });

    it("keeps what a save under way changed", async () => {
      await store([OWNER]);
      await duringSave([OWNER, ADMIN_2], () => choose(true));
      expect((await stored()).subscriberUserIds).toEqual([ADMIN, ADMIN_2]);
    });

    it("goes back when the transfer fails after it", async () => {
      await store([OWNER, ADMIN_2]);
      await expect(
        db.transaction(async (tx) => {
          const { outcome } = await applyDigestChoice(tx, {
            ...people,
            takeOver: true,
            planIncluded: true,
          });
          expect(outcome).toBe("taken_over");
          throw new Error("the billing provider failed");
        })
      ).rejects.toThrow("the billing provider failed");
      expect((await stored()).subscriberUserIds).toEqual([OWNER, ADMIN_2]);
    });

    // Every reason not to offer it can also come up between page and accept.
    it.each(
      NOT_OFFERED.flatMap(([name, arrange]) =>
        [true, false].map((takeOver) => ({ name, takeOver, arrange }))
      )
    )(
      "ignores the choice $takeOver when by then $name",
      async ({ takeOver, arrange }) => {
        await arrange();
        const before = await stored();
        const planIncluded = await planIncludesDigest(ORG);
        expect(await choose(takeOver, planIncluded)).toEqual({
          outcome: "ignored",
        });
        expect(await stored()).toEqual(before);
      }
    );
  });
});
