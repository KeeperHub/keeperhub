import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const repo = vi.hoisted(() => ({
  countOrgActiveWallets: vi.fn(async () => 1),
  findWalletByLabel: vi.fn(async (): Promise<string | null> => null),
  hasPrimaryWallet: vi.fn(async () => true),
  walletEmailInUse: vi.fn(async () => false),
}));
const plan = vi.hoisted(() => ({
  resolveOrgPlan: vi.fn(
    async (): Promise<{ plan: string } | null> => ({ plan: "enterprise" })
  ),
  isOrgHalted: vi.fn(async () => false),
}));
vi.mock("@/lib/org-wallets/repository", () => repo);
vi.mock("@/lib/billing/subscription-read", () => ({
  resolveOrgPlan: plan.resolveOrgPlan,
}));
vi.mock("@/lib/execute/org-circuit-breaker", () => ({
  isOrgHalted: plan.isOrgHalted,
}));
vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/email", () => ({ sendVerificationOTP: vi.fn() }));

import { ADD_WALLET_STATE, WALLET_ERROR } from "@/lib/org-wallets/constants";
import {
  addWalletStatus,
  checkWalletCreationAllowed,
  cleanWalletEmail,
  cleanWalletLabel,
} from "@/lib/org-wallets/policy";

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.stubEnv("NEXT_PUBLIC_BILLING_ENABLED", "true");
  vi.stubEnv("MAX_ORG_EVM_WALLETS", "3");
  repo.countOrgActiveWallets.mockResolvedValue(1);
  repo.findWalletByLabel.mockResolvedValue(null);
  repo.hasPrimaryWallet.mockResolvedValue(true);
  repo.walletEmailInUse.mockResolvedValue(false);
  plan.resolveOrgPlan.mockResolvedValue({ plan: "enterprise" });
  plan.isOrgHalted.mockResolvedValue(false);
});

describe("addWalletStatus", () => {
  it("hides the feature when billing is off, even on Enterprise", async () => {
    vi.stubEnv("NEXT_PUBLIC_BILLING_ENABLED", "false");
    expect(await addWalletStatus("org")).toEqual({
      state: ADD_WALLET_STATE.HIDDEN,
      cap: 3,
      count: 1,
      reason: null,
    });
  });

  it("hides the feature when the cap is 1", async () => {
    vi.stubEnv("MAX_ORG_EVM_WALLETS", "1");
    expect((await addWalletStatus("org")).state).toBe(ADD_WALLET_STATE.HIDDEN);
  });

  it("asks for Enterprise below it, with the reason to show", async () => {
    plan.resolveOrgPlan.mockResolvedValue({ plan: "business" });
    expect(await addWalletStatus("org")).toMatchObject({
      state: ADD_WALLET_STATE.NOT_ENTERPRISE,
      reason: expect.stringContaining("Enterprise"),
    });
  });

  it("says why when the org is halted or the plan cannot be read", async () => {
    plan.isOrgHalted.mockResolvedValue(true);
    expect(await addWalletStatus("org")).toMatchObject({
      state: ADD_WALLET_STATE.UNAVAILABLE,
      reason: expect.stringContaining("halted"),
    });
    plan.resolveOrgPlan.mockResolvedValue(null);
    expect(await addWalletStatus("org")).toMatchObject({
      state: ADD_WALLET_STATE.UNAVAILABLE,
      reason: expect.stringContaining("plan could not be checked"),
    });
  });

  it("is available below the cap and full at it", async () => {
    expect((await addWalletStatus("org")).state).toBe(
      ADD_WALLET_STATE.AVAILABLE
    );
    repo.countOrgActiveWallets.mockResolvedValue(3);
    expect(await addWalletStatus("org")).toMatchObject({
      state: ADD_WALLET_STATE.AT_CAP,
      reason: expect.any(String),
    });
  });
});

describe("checkWalletCreationAllowed", () => {
  it("allows an active Enterprise org below the cap", async () => {
    expect(await checkWalletCreationAllowed("org")).toEqual({ ok: true });
  });

  it.each([
    [
      "billing off",
      () => vi.stubEnv("NEXT_PUBLIC_BILLING_ENABLED", "false"),
      WALLET_ERROR.FEATURE_OFF,
    ],
    [
      "a cap of 1",
      () => vi.stubEnv("MAX_ORG_EVM_WALLETS", "1"),
      WALLET_ERROR.FEATURE_OFF,
    ],
    [
      "an unreadable plan",
      () => plan.resolveOrgPlan.mockResolvedValue(null),
      WALLET_ERROR.PLAN_UNKNOWN,
    ],
    [
      "a plan below Enterprise",
      () => plan.resolveOrgPlan.mockResolvedValue({ plan: "business" }),
      WALLET_ERROR.NOT_ENTERPRISE,
    ],
    [
      "a halted org",
      () => plan.isOrgHalted.mockResolvedValue(true),
      WALLET_ERROR.ORG_HALTED,
    ],
    [
      "no primary wallet",
      () => repo.hasPrimaryWallet.mockResolvedValue(false),
      WALLET_ERROR.NO_PRIMARY,
    ],
    [
      "the cap reached",
      () => repo.countOrgActiveWallets.mockResolvedValue(3),
      WALLET_ERROR.AT_CAP,
    ],
  ])("refuses %s", async (_name, arrange, code) => {
    arrange();
    expect(await checkWalletCreationAllowed("org")).toMatchObject({
      ok: false,
      code,
    });
  });
});

describe("cleanWalletLabel", () => {
  it("trims and accepts 1 to 40 characters", async () => {
    expect(await cleanWalletLabel("org", "  Ops  ")).toEqual({
      ok: true,
      value: "Ops",
    });
    expect(await cleanWalletLabel("org", "x".repeat(40))).toMatchObject({
      ok: true,
    });
  });

  it.each([
    ["empty", "   "],
    ["too long", "x".repeat(41)],
    ["not text", 42],
    ["hidden characters", `Ops${String.fromCharCode(0x20_2e)}`],
    ["a line break", "Ops\nNonce"],
  ])("refuses a label that is %s", async (_name, raw) => {
    expect(await cleanWalletLabel("org", raw)).toMatchObject({
      ok: false,
      code: WALLET_ERROR.LABEL_INVALID,
    });
  });

  it("refuses a label another wallet has, but not the wallet's own", async () => {
    repo.findWalletByLabel.mockResolvedValue("w1");
    expect(await cleanWalletLabel("org", "Ops")).toMatchObject({
      code: WALLET_ERROR.LABEL_TAKEN,
    });
    expect(
      await cleanWalletLabel("org", "Ops", { exceptWalletId: "w1" })
    ).toMatchObject({ ok: true });
  });

  it("keeps Primary, in any case, for the primary wallet", async () => {
    expect(await cleanWalletLabel("org", " primary ")).toMatchObject({
      code: WALLET_ERROR.LABEL_INVALID,
    });
    expect(
      await cleanWalletLabel("org", "Primary", { isPrimary: true })
    ).toMatchObject({ ok: true, value: "Primary" });
  });
});

describe("cleanWalletEmail", () => {
  it("lower-cases a real inbox", async () => {
    expect(await cleanWalletEmail("org", " Ops@Example.com ")).toEqual({
      ok: true,
      value: "ops@example.com",
    });
  });

  it.each([
    ["not an email", "nope"],
    ["over 254 characters", `${"a".repeat(250)}@x.co`],
    ["the wallet sign-in domain", "0xabc@wallet.keeperhub.com"],
    ["a disposable domain", "a@mailinator.com"],
  ])("refuses %s", async (_name, raw) => {
    expect(await cleanWalletEmail("org", raw)).toMatchObject({
      ok: false,
      code: WALLET_ERROR.EMAIL_INVALID,
    });
  });

  it("refuses an inbox another wallet of the org uses", async () => {
    repo.walletEmailInUse.mockResolvedValue(true);
    expect(await cleanWalletEmail("org", "ops@example.com")).toMatchObject({
      code: WALLET_ERROR.EMAIL_TAKEN,
    });
  });
});
