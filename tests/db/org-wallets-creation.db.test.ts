import "dotenv/config";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

vi.mock("server-only", () => ({}));
vi.unmock("@/lib/db");

const turnkey = vi.hoisted(() => ({ calls: [] as string[] }));
vi.mock("@/lib/turnkey/turnkey-client", () => ({
  turnkeySubOrgName: (name: string) => `keeperhub-${name}`,
  createOrFindEvmSubOrg: vi.fn(async (_email: string, name: string) => {
    turnkey.calls.push(name);
    // Slow enough for a second confirm to queue behind the lock.
    await new Promise((resolve) => setTimeout(resolve, 50));
    return {
      subOrgId: `sub-${name}`,
      walletId: `w-${name}`,
      privateKeyId: "",
      walletAddress: `0x${"ab".repeat(20)}`,
      solanaAddress: null,
    };
  }),
}));
vi.mock("@/lib/email", () => ({
  sendWalletEmailCode: vi.fn(async () => true),
}));
const allowed = vi.hoisted(() =>
  vi.fn(async (): Promise<Record<string, unknown>> => ({ ok: true }))
);
vi.mock("@/lib/org-wallets/policy", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/org-wallets/policy")>()),
  checkWalletCreationAllowed: allowed,
}));

import { db } from "@/lib/db";
import {
  organization,
  organizationWallets,
  users,
  walletCreationRequests,
} from "@/lib/db/schema";
import { REQUEST_START, WALLET_ERROR } from "@/lib/org-wallets/constants";
import {
  completeWalletCreation,
  renameWallet,
  subOrgNameFor,
} from "@/lib/org-wallets/provisioning";
import {
  claimResend,
  countActiveWallets,
  countOrgActiveWallets,
  findCreationRequest,
  findOrgWallet,
  findWalletByLabel,
  giveBackCodeTry,
  listOrgWallets,
  lockPendingCreationRequest,
  markCreationRequestUsed,
  markTurnkeyUnanswered,
  releaseResend,
  replaceCreationRequest,
  storeResentCode,
  takeCodeTry,
  walletEmailInUse,
} from "@/lib/org-wallets/repository";

const SKIP =
  !process.env.DATABASE_URL || process.env.SKIP_INFRA_TESTS === "true";
const DATABASE_URL = process.env.DATABASE_URL ?? "";
const PREFIX = "test_wallet_create_";
const ORG = `${PREFIX}org`;
const OTHER_ORG = `${PREFIX}other`;
const OWNER = `${PREFIX}owner`;
const OTHER_OWNER = `${PREFIX}owner2`;
const HOUR = 60 * 60 * 1000;

const address = (n: number): string => `0x${String(n).padStart(40, "0")}`;

describe.skipIf(SKIP)("org wallet creation (db-backed)", () => {
  let queryClient: ReturnType<typeof postgres>;
  let seedDb: ReturnType<typeof drizzle>;

  async function addWallet(
    id: string,
    values: {
      organizationId?: string;
      email: string;
      label: string;
      isPrimary?: boolean;
      isActive?: boolean;
      n: number;
    }
  ): Promise<void> {
    await seedDb.insert(organizationWallets).values({
      id: `${PREFIX}${id}`,
      userId: OWNER,
      organizationId: values.organizationId ?? ORG,
      email: values.email,
      label: values.label,
      isPrimary: values.isPrimary ?? false,
      isActive: values.isActive ?? true,
      walletAddress: address(values.n),
    });
  }

  function requestRow(id: string, organizationId: string, ownerUserId: string) {
    return {
      id: `${PREFIX}${id}`,
      organizationId,
      ownerUserId,
      label: "Treasury",
      email: "treasury@example.com",
      emailCodeHash: "hash",
      codeExpiresAt: new Date(Date.now() + HOUR),
      expiresAt: new Date(Date.now() + 24 * HOUR),
    };
  }

  async function newRequest(
    id: string,
    organizationId = ORG,
    expiresAt = new Date(Date.now() + 24 * HOUR),
    ownerUserId = OWNER
  ): Promise<string> {
    const row = { ...requestRow(id, organizationId, ownerUserId), expiresAt };
    // A high window limit: these tests are not about the daily limit.
    const started = await replaceCreationRequest(
      row,
      new Date(Date.now() - 24 * HOUR),
      100
    );
    expect(started.outcome).toBe(REQUEST_START.STARTED);
    return row.id;
  }

  async function cleanup(): Promise<void> {
    await queryClient`DELETE FROM wallet_creation_requests WHERE organization_id LIKE ${`${PREFIX}%`}`;
    await queryClient`DELETE FROM organization_wallets WHERE organization_id LIKE ${`${PREFIX}%`}`;
  }

  beforeAll(async () => {
    queryClient = postgres(DATABASE_URL);
    seedDb = drizzle(queryClient);
    await cleanup();
    await queryClient`DELETE FROM organization WHERE id LIKE ${`${PREFIX}%`}`;
    await queryClient`DELETE FROM users WHERE id LIKE ${`${PREFIX}%`}`;
    const now = new Date();
    await seedDb.insert(users).values(
      [OWNER, OTHER_OWNER].map((id) => ({
        id,
        email: `${id}@wallets.test`,
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      }))
    );
    await seedDb.insert(organization).values([
      { id: ORG, name: ORG, slug: ORG, createdAt: now },
      { id: OTHER_ORG, name: OTHER_ORG, slug: OTHER_ORG, createdAt: now },
    ]);
  });

  beforeEach(async () => {
    await cleanup();
    turnkey.calls.length = 0;
    vi.unstubAllEnvs();
    allowed.mockResolvedValue({ ok: true });
    await addWallet("primary", {
      email: "Owner+keeper@Example.com",
      label: "Primary",
      isPrimary: true,
      n: 1,
    });
  });

  afterAll(async () => {
    await cleanup();
    await queryClient`DELETE FROM organization WHERE id LIKE ${`${PREFIX}%`}`;
    await queryClient`DELETE FROM users WHERE id LIKE ${`${PREFIX}%`}`;
    await queryClient.end();
  });

  it("counts and lists only the org's active wallets, primary first", async () => {
    await addWallet("b", { email: "b@x.test", label: "Ops", n: 2 });
    await addWallet("gone", {
      email: "g@x.test",
      label: "Gone",
      isActive: false,
      n: 3,
    });
    await addWallet("elsewhere", {
      organizationId: OTHER_ORG,
      email: "o@x.test",
      label: "Other",
      isPrimary: true,
      n: 4,
    });
    expect(await countOrgActiveWallets(ORG)).toBe(2);
    // The metric splits primaries from added wallets (other test data may exist).
    const counts = await countActiveWallets(db);
    expect(counts.primary).toBeGreaterThanOrEqual(2);
    expect(counts.added).toBeGreaterThanOrEqual(1);
    const listed = await listOrgWallets(ORG);
    expect(listed.map((w) => w.label)).toEqual(["Primary", "Ops"]);
    // Only the primary can send for now.
    expect(listed.map((w) => w.canSend)).toEqual([true, false]);
    expect(listed[0].emailMasked).toBe("Ow***@Example.com");
    expect(listed[0].email).toBeNull();
    expect((await listOrgWallets(ORG, true))[0].email).toBe(
      "Owner+keeper@Example.com"
    );
    expect(await findOrgWallet(ORG, `${PREFIX}elsewhere`)).toBeNull();
    expect(await findOrgWallet(ORG, `${PREFIX}gone`)).toBeNull();
  });

  it("finds labels without case and inboxes without case or +tag", async () => {
    expect(await findWalletByLabel(ORG, "primary")).toBe(`${PREFIX}primary`);
    expect(await findWalletByLabel(OTHER_ORG, "Primary")).toBeNull();
    expect(await walletEmailInUse(ORG, "owner@example.com")).toBe(true);
    expect(await walletEmailInUse(ORG, "OWNER+x@example.com")).toBe(true);
    expect(await walletEmailInUse(ORG, "owner2@example.com")).toBe(false);
    expect(await walletEmailInUse(OTHER_ORG, "owner@example.com")).toBe(false);
  });

  it("renames only the org's own active wallet and refuses a taken label", async () => {
    await addWallet("b", { email: "b@x.test", label: "Ops", n: 2 });
    await addWallet("c", { email: "c@x.test", label: "Payroll", n: 3 });
    expect(await renameWallet(ORG, `${PREFIX}b`, "Payouts")).toMatchObject({
      ok: true,
      previous: "Ops",
      label: "Payouts",
    });
    expect(await renameWallet(OTHER_ORG, `${PREFIX}b`, "X")).toMatchObject({
      ok: false,
      code: WALLET_ERROR.WALLET_NOT_FOUND,
    });
    expect(await renameWallet(ORG, `${PREFIX}b`, "payroll")).toMatchObject({
      ok: false,
      code: WALLET_ERROR.LABEL_TAKEN,
    });
  });

  it("keeps Primary for the primary wallet", async () => {
    await addWallet("b", { email: "b@x.test", label: "Ops", n: 2 });
    expect(await renameWallet(ORG, `${PREFIX}primary`, "Main")).toMatchObject({
      ok: true,
    });
    // Free now, but still not for an added wallet.
    expect(await renameWallet(ORG, `${PREFIX}b`, "PRIMARY")).toMatchObject({
      code: WALLET_ERROR.LABEL_INVALID,
    });
    expect(
      await renameWallet(ORG, `${PREFIX}primary`, "primary")
    ).toMatchObject({ ok: true, label: "primary" });
  });

  it("finds a request in any state, only for its org and owner", async () => {
    const id = await newRequest("mine");
    expect(await findCreationRequest(ORG, OWNER, id)).not.toBeNull();
    expect(await findCreationRequest(OTHER_ORG, OWNER, id)).toBeNull();
    expect(await findCreationRequest(ORG, OTHER_OWNER, id)).toBeNull();
    await newRequest("replacer");
    expect(
      (await findCreationRequest(ORG, OWNER, id))?.cancelledAt
    ).not.toBeNull();
  });

  it("keeps a request whose Turnkey call failed until a late sub-org can be found", async () => {
    const since = new Date(Date.now() - 24 * HOUR);
    const id = await newRequest("late");
    await db.transaction(async (tx) => {
      await markTurnkeyUnanswered(tx, id);
    });
    // The mark is committed with the transaction.
    expect(
      (await findCreationRequest(ORG, OWNER, id))?.turnkeyUnansweredAt
    ).not.toBeNull();
    expect(
      (
        await replaceCreationRequest(
          requestRow("after", ORG, OWNER),
          since,
          100
        )
      ).outcome
    ).toBe(REQUEST_START.PENDING);
    expect((await findCreationRequest(ORG, OWNER, id))?.cancelledAt).toBeNull();
    // After the window it is replaced, and named as a possible orphan.
    await queryClient`
      UPDATE wallet_creation_requests
      SET turnkey_unanswered_at = now() - interval '4 minutes' WHERE id = ${id}`;
    expect(
      await replaceCreationRequest(requestRow("later", ORG, OWNER), since, 100)
    ).toEqual({
      outcome: REQUEST_START.STARTED,
      abandonedAfterFailure: [id],
    });
  });

  it("starts at most the window's limit of requests, even all at once", async () => {
    const since = new Date(Date.now() - 24 * HOUR);
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        replaceCreationRequest(requestRow(`burst${i}`, ORG, OWNER), since, 2)
      )
    );
    const outcomes = results.map((r) => r.outcome);
    expect(outcomes.filter((o) => o === REQUEST_START.STARTED)).toHaveLength(2);
    // Cancelled requests count too, and another org has its own limit.
    expect(
      (await replaceCreationRequest(requestRow("more", ORG, OWNER), since, 2))
        .outcome
    ).toBe(REQUEST_START.LIMIT);
    expect(
      (
        await replaceCreationRequest(
          requestRow("theirs", OTHER_ORG, OWNER),
          since,
          2
        )
      ).outcome
    ).toBe(REQUEST_START.STARTED);
    const pending = await queryClient`
      SELECT count(*)::int AS n FROM wallet_creation_requests
      WHERE organization_id = ${ORG} AND cancelled_at IS NULL`;
    expect(pending[0].n).toBe(1);
  });

  it("keeps one pending request per org: a new one cancels the old", async () => {
    const first = await newRequest("r1");
    const second = await newRequest("r2");
    const rows = await queryClient`
      SELECT id, cancelled_at FROM wallet_creation_requests
      WHERE organization_id = ${ORG} ORDER BY created_at`;
    expect(rows.map((row) => row.id)).toEqual([first, second]);
    expect(rows[0].cancelled_at).not.toBeNull();
    expect(rows[1].cancelled_at).toBeNull();
  });

  it("gives exactly five code tries, even all at once", async () => {
    const id = await newRequest("tries");
    const results = await Promise.all(
      Array.from({ length: 8 }, () => takeCodeTry(id, 5))
    );
    expect(results.filter(Boolean)).toHaveLength(5);
  });

  it("lets right codes give their try back, without going below zero", async () => {
    const id = await newRequest("give-back");
    await giveBackCodeTry(id);
    for (let i = 0; i < 6; i++) {
      expect(await takeCodeTry(id, 5)).toBe(true);
      await giveBackCodeTry(id);
    }
    const [row] = await queryClient`
      SELECT attempts FROM wallet_creation_requests WHERE id = ${id}`;
    expect(row.attempts).toBe(0);
  });

  it("claims at most two resends, even all at once, and gives one back", async () => {
    const id = await newRequest("resend");
    const claims = await Promise.all(
      Array.from({ length: 8 }, () => claimResend(id, 2))
    );
    expect(claims.filter((n) => n !== null).sort()).toEqual([1, 2]);
    await releaseResend(id);
    expect(await claimResend(id, 2)).toBe(2);
    expect(await claimResend(id, 2)).toBeNull();
  });

  it("stores a sent code with five fresh tries, only while the request is open", async () => {
    const id = await newRequest("store");
    for (let i = 0; i < 5; i++) {
      await takeCodeTry(id, 5);
    }
    expect(await takeCodeTry(id, 5)).toBe(false);
    const later = new Date(Date.now() + HOUR);
    expect(await storeResentCode(id, "h2", later)).toBe(true);
    expect(await takeCodeTry(id, 5)).toBe(true);
    await newRequest("newer");
    expect(await storeResentCode(id, "h3", later)).toBe(false);
  });

  it("closes a used request for good", async () => {
    const id = await newRequest("used");
    await db.transaction(async (tx) => {
      expect(await lockPendingCreationRequest(tx, id)).not.toBeNull();
      await markCreationRequestUsed(tx, id, `${PREFIX}primary`);
    });
    await db.transaction(async (tx) => {
      expect(await lockPendingCreationRequest(tx, id)).toBeNull();
    });
    expect(await takeCodeTry(id, 5)).toBe(false);
  });

  const OWNER_CONTEXT = {
    organizationId: ORG,
    organizationName: "Org",
    ownerUserId: OWNER,
    ownerLabel: "Owner",
  };

  it("creates one wallet when the same request is confirmed twice at once", async () => {
    vi.stubEnv("MAX_ORG_EVM_WALLETS", "5");
    const id = await newRequest("twice");
    const results = await Promise.all([
      completeWalletCreation(OWNER_CONTEXT, id),
      completeWalletCreation(OWNER_CONTEXT, id),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    const added = results.find((r) => r.ok);
    expect(added?.ok && added.subOrgId).toBe(`sub-${subOrgNameFor(ORG, id)}`);
    // The loser waited on the lock and is told the wallet was added.
    const refused = results.find((r) => !r.ok);
    expect(refused).toMatchObject({
      code: WALLET_ERROR.REQUEST_USED,
      walletId: added?.ok ? added.wallet.id : "none",
    });
    expect(await countOrgActiveWallets(ORG)).toBe(2);
    expect(turnkey.calls).toEqual([subOrgNameFor(ORG, id)]);
    const [row] = await queryClient`
      SELECT label, is_primary, created_by_user_id, turnkey_sub_org_id
      FROM organization_wallets WHERE organization_id = ${ORG} AND is_primary = false`;
    expect(row).toMatchObject({
      label: "Treasury",
      is_primary: false,
      created_by_user_id: OWNER,
      turnkey_sub_org_id: `sub-${subOrgNameFor(ORG, id)}`,
    });
    // It cannot send yet, so it is not offered as a destination.
    const book = await queryClient`
      SELECT 1 FROM address_book_entry WHERE organization_id = ${ORG}`;
    expect(book).toHaveLength(0);
  });

  it("counts the cap again at creation and refuses at the limit", async () => {
    vi.stubEnv("MAX_ORG_EVM_WALLETS", "2");
    await addWallet("b", { email: "b@x.test", label: "Ops", n: 2 });
    const id = await newRequest("capped");
    const result = await completeWalletCreation(OWNER_CONTEXT, id);
    expect(result).toMatchObject({ ok: false, code: WALLET_ERROR.AT_CAP });
    expect(turnkey.calls).toEqual([]);
  });

  it("refuses a label another wallet took after the request", async () => {
    vi.stubEnv("MAX_ORG_EVM_WALLETS", "5");
    const id = await newRequest("late-clash");
    await addWallet("b", { email: "b@x.test", label: "treasury", n: 2 });
    const result = await completeWalletCreation(OWNER_CONTEXT, id);
    expect(result).toMatchObject({
      ok: false,
      code: WALLET_ERROR.LABEL_TAKEN,
    });
    expect(turnkey.calls).toEqual([]);
  });

  it("makes a rename wait for a creation, so labels stay unique without case", async () => {
    vi.stubEnv("MAX_ORG_EVM_WALLETS", "5");
    await addWallet("b", { email: "b@x.test", label: "Ops", n: 2 });
    const id = await newRequest("race");
    const [created, renamed] = await Promise.all([
      completeWalletCreation(OWNER_CONTEXT, id),
      // Starts while the creation holds the lock (Turnkey takes 50 ms).
      new Promise((resolve) => setTimeout(resolve, 10)).then(() =>
        renameWallet(ORG, `${PREFIX}b`, "treasury")
      ),
    ]);
    // Whichever runs second sees the label taken.
    expect([created.ok, renamed.ok].filter(Boolean)).toHaveLength(1);
    const labels = await queryClient`
      SELECT lower(label) AS label FROM organization_wallets
      WHERE organization_id = ${ORG} AND is_active`;
    expect(labels.filter((row) => row.label === "treasury")).toHaveLength(1);
  });

  it("refuses an email another wallet took after the request", async () => {
    vi.stubEnv("MAX_ORG_EVM_WALLETS", "5");
    const id = await newRequest("late-email");
    await addWallet("b", {
      email: "Treasury+x@example.com",
      label: "Other",
      n: 2,
    });
    const result = await completeWalletCreation(OWNER_CONTEXT, id);
    expect(result).toMatchObject({
      ok: false,
      code: WALLET_ERROR.EMAIL_TAKEN,
    });
    expect(turnkey.calls).toEqual([]);
  });

  it("refuses an expired request at creation", async () => {
    vi.stubEnv("MAX_ORG_EVM_WALLETS", "5");
    const id = await newRequest("old", ORG, new Date(Date.now() - 1000));
    const result = await completeWalletCreation(OWNER_CONTEXT, id);
    expect(result).toMatchObject({
      ok: false,
      code: WALLET_ERROR.REQUEST_EXPIRED,
    });
    expect(turnkey.calls).toEqual([]);
  });

  it.each([
    ["org", OTHER_ORG, OWNER],
    ["owner", ORG, OTHER_OWNER],
  ])("refuses another %s's request", async (_name, org, owner) => {
    vi.stubEnv("MAX_ORG_EVM_WALLETS", "5");
    const id = await newRequest(`foreign-${_name}`, org, undefined, owner);
    const result = await completeWalletCreation(OWNER_CONTEXT, id);
    expect(result).toMatchObject({
      ok: false,
      code: WALLET_ERROR.REQUEST_NOT_FOUND,
    });
    const rows = await seedDb.select().from(walletCreationRequests);
    expect(rows.find((r) => r.id === id)?.consumedAt).toBeNull();
    expect(turnkey.calls).toEqual([]);
  });

  it("checks the plan again at creation, e.g. after a downgrade", async () => {
    vi.stubEnv("MAX_ORG_EVM_WALLETS", "5");
    const id = await newRequest("downgraded");
    allowed.mockResolvedValue({
      ok: false,
      code: WALLET_ERROR.NOT_ENTERPRISE,
      message: "Enterprise only.",
    });
    const result = await completeWalletCreation(OWNER_CONTEXT, id);
    expect(result).toMatchObject({ code: WALLET_ERROR.NOT_ENTERPRISE });
    expect(turnkey.calls).toEqual([]);
    expect(await countOrgActiveWallets(ORG)).toBe(1);
  });
});
