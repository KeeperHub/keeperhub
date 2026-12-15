import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db", () => ({ db: {} }));

const m = vi.hoisted(() => ({
  checkMultiWalletPlan: vi.fn(),
  listOrgWallets: vi.fn(),
  findWorkflowWalletSetting: vi.fn(),
  hasSenderSafe: vi.fn(),
}));

vi.mock("@/lib/org-wallets/policy", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/org-wallets/policy")>()),
  checkMultiWalletPlan: m.checkMultiWalletPlan,
}));
vi.mock("@/lib/org-wallets/repository", () => ({
  findActiveWalletsById: vi.fn(),
  findPrimaryWallet: vi.fn(),
  findWorkflowWalletSetting: m.findWorkflowWalletSetting,
  hasSenderSafe: m.hasSenderSafe,
  listOrgWallets: m.listOrgWallets,
}));

import { WALLET_ERROR } from "@/lib/org-wallets/constants";
import { workflowWalletView } from "@/lib/org-wallets/workflow-wallet";

const WORKFLOW = {
  id: "wf1",
  name: "Payroll",
  organizationId: "org1",
  nodes: [],
};
const wallet = (id: string, isPrimary = false) => ({
  id,
  label: id,
  address: `0x${id.padEnd(40, "0")}`,
  isPrimary,
});

beforeEach(() => {
  m.listOrgWallets.mockResolvedValue([
    wallet("p", true),
    wallet("k"),
    wallet("t"),
    wallet("x"),
  ]);
  m.findWorkflowWalletSetting.mockResolvedValue({
    walletId: "k",
    fallbackWalletId: "t",
  });
  m.hasSenderSafe.mockResolvedValue(false);
});

describe("workflowWalletView choices", () => {
  it("offers every wallet on the plan", async () => {
    m.checkMultiWalletPlan.mockResolvedValue({ ok: true });
    const view = await workflowWalletView(WORKFLOW, true);
    expect(view?.walletChoices).toEqual(["p", "k", "t", "x"]);
    expect(view?.fallbackChoices).toEqual(["p", "k", "t", "x"]);
    expect(view?.planState).toBe("open");
  });

  it("off the plan offers each slot only the primary and its own wallet", async () => {
    m.checkMultiWalletPlan.mockResolvedValue({
      ok: false,
      code: WALLET_ERROR.NOT_ENTERPRISE,
      message: "Enterprise only.",
    });
    const view = await workflowWalletView(WORKFLOW, true);
    expect(view?.walletChoices).toEqual(["p", "k"]);
    expect(view?.fallbackChoices).toEqual(["p", "t"]);
    expect(view?.planState).toBe("locked");
  });
});
