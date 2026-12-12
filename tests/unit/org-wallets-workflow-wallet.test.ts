import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const mocks = vi.hoisted(() => ({
  findPrimaryWallet: vi.fn(),
  findActiveWalletsById: vi.fn(),
  findActiveWalletRow: vi.fn(),
  findWorkflowWalletSetting: vi.fn(),
  findRunWallets: vi.fn(),
  fixRunWallets: vi.fn(),
  hasSenderSafe: vi.fn(),
  checkMultiWalletPlan: vi.fn(),
  resolveSignerForNode: vi.fn(),
  runWorkflowId: vi.fn((): { workflowId: string }[] => [{ workflowId: "wf" }]),
  logSystemWarn: vi.fn(),
}));

vi.mock("@/lib/logging", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/logging")>()),
  logSystemWarn: mocks.logSystemWarn,
}));

vi.mock("@/lib/org-wallets/repository", () => ({
  findPrimaryWallet: mocks.findPrimaryWallet,
  findActiveWalletsById: mocks.findActiveWalletsById,
  findActiveWalletRow: mocks.findActiveWalletRow,
  findWorkflowWalletSetting: mocks.findWorkflowWalletSetting,
  findRunWallets: mocks.findRunWallets,
  fixRunWallets: mocks.fixRunWallets,
  hasSenderSafe: mocks.hasSenderSafe,
}));

vi.mock("@/lib/org-wallets/policy", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/org-wallets/policy")>()),
  checkMultiWalletPlan: mocks.checkMultiWalletPlan,
}));

vi.mock("@/lib/safe/signer-resolver", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/safe/signer-resolver")>()),
  resolveSignerForNode: mocks.resolveSignerForNode,
}));

vi.mock("@/lib/metrics/instrumentation/safe", () => ({
  recordSignerMode: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({ limit: () => Promise.resolve(mocks.runWorkflowId()) }),
      }),
    }),
  },
}));

import { toChecksumAddress } from "@/lib/address-utils";
import { WALLET_ERROR, WALLET_SOURCE } from "@/lib/org-wallets/constants";
import {
  noteReplayedWallet,
  resolveStepSigner,
  stepOwnSigningWallet,
  stepSigningWallet,
  workflowSigningWallets,
} from "@/lib/org-wallets/run-wallet";
import { takeStepWallet } from "@/lib/org-wallets/step-wallet-record";
import { checkWorkflowWalletChange } from "@/lib/org-wallets/workflow-wallet";
import { SIGNER_MODE } from "@/lib/safe/signer-resolver";

const ORG = "org-1";
const row = (id: string, isPrimary = false) => ({
  id,
  walletAddress: `0x${id.padStart(40, "0")}`,
  turnkeySubOrgId: `sub-${id}`,
  isPrimary,
});
const PRIMARY = row("a1", true);
const SECOND = row("b2");
const THIRD = row("c3");
const ROWS = new Map([PRIMARY, SECOND, THIRD].map((r) => [r.id, r]));
const SAFE_STEP = {
  id: "n1",
  data: {
    label: "Pay vendor",
    config: {
      actionType: "web3/transfer-funds",
      network: "1",
      web3Connection: "safe:s1",
    },
  },
};

const ENTERPRISE = { ok: true };
const NOT_ENTERPRISE = { ok: false, code: WALLET_ERROR.NOT_ENTERPRISE };

function change(
  walletId: string,
  fallbackWalletId: string | null,
  nodes: Record<string, unknown>[] = []
) {
  return checkWorkflowWalletChange({
    organizationId: ORG,
    workflowId: "wf",
    nodes,
    next: { walletId, fallbackWalletId },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.findPrimaryWallet.mockResolvedValue(PRIMARY);
  mocks.findActiveWalletsById.mockImplementation(
    (_org: string, ids: string[]) =>
      Promise.resolve(ids.flatMap((id) => (ROWS.has(id) ? [ROWS.get(id)] : [])))
  );
  mocks.findActiveWalletRow.mockImplementation((_org: string, id: string) =>
    Promise.resolve(ROWS.get(id) ?? null)
  );
  mocks.findWorkflowWalletSetting.mockResolvedValue(null);
  mocks.checkMultiWalletPlan.mockResolvedValue(ENTERPRISE);
  mocks.hasSenderSafe.mockResolvedValue(false);
  mocks.findRunWallets.mockResolvedValue(null);
  mocks.fixRunWallets.mockImplementation((_run: string, chosen: unknown) =>
    Promise.resolve(chosen)
  );
  mocks.resolveSignerForNode.mockResolvedValue({ kind: SIGNER_MODE.EOA });
});

describe("checkWorkflowWalletChange", () => {
  it("allows any active wallet and fallback on Enterprise", async () => {
    expect(await change("b2", "c3")).toMatchObject({ ok: true, changed: true });
  });

  it("refuses a fallback equal to the wallet, and wallets not in the org", async () => {
    expect(await change("b2", "b2")).toMatchObject({
      code: WALLET_ERROR.FALLBACK_SAME,
    });
    expect(await change("zz", null)).toMatchObject({
      code: WALLET_ERROR.WALLET_NOT_FOUND,
    });
  });

  it("reports no change without checking the plan", async () => {
    mocks.findWorkflowWalletSetting.mockResolvedValue({
      walletId: "b2",
      fallbackWalletId: null,
    });
    mocks.checkMultiWalletPlan.mockResolvedValue(NOT_ENTERPRISE);
    expect(await change("b2", null)).toMatchObject({
      ok: true,
      changed: false,
    });
    // Saving the same setting is not refused for a step added since.
    expect(await change("b2", null, [SAFE_STEP])).toMatchObject({
      ok: true,
      changed: false,
    });
  });

  it("refuses a wallet other than the primary while a step sends from a Safe", async () => {
    const refused = await change("b2", null, [SAFE_STEP]);
    expect(refused).toMatchObject({ code: WALLET_ERROR.SAFE_SENDER });
    expect((refused as { message: string }).message).toContain('"Pay vendor"');
    expect(await change("a1", "b2", [SAFE_STEP])).toMatchObject({ ok: true });
  });

  it("says move to the primary when the workflow is already off it", async () => {
    mocks.findWorkflowWalletSetting.mockResolvedValue({
      walletId: "b2",
      fallbackWalletId: null,
    });
    const refused = await change("b2", "c3", [SAFE_STEP]);
    expect((refused as { message: string }).message).toContain(
      "or move the workflow to the primary wallet."
    );
  });

  it("notes that default steps stop sending from the org's Safe", async () => {
    mocks.hasSenderSafe.mockResolvedValue(true);
    expect(await change("b2", null)).toMatchObject({
      ok: true,
      notice: expect.stringContaining("not from your organization's Safe"),
    });
    // On the primary with a fallback: default steps keep the Safe, no fallback.
    expect(await change("a1", "b2")).toMatchObject({
      notice: expect.stringContaining("keep sending from the Safe"),
    });
    // Back on the primary with no fallback: the Safe applies again.
    mocks.findWorkflowWalletSetting.mockResolvedValue({
      walletId: "b2",
      fallbackWalletId: null,
    });
    expect(await change("a1", null)).not.toHaveProperty("notice");
  });

  it("off Enterprise, lets each slot keep its wallet, move to the primary, or drop the fallback", async () => {
    mocks.checkMultiWalletPlan.mockResolvedValue(NOT_ENTERPRISE);
    mocks.findWorkflowWalletSetting.mockResolvedValue({
      walletId: "b2",
      fallbackWalletId: "c3",
    });
    expect(await change("a1", "c3")).toMatchObject({ ok: true });
    expect(await change("b2", null)).toMatchObject({ ok: true });
    expect(await change("b2", "a1")).toMatchObject({ ok: true });
    expect(await change("c3", null)).toMatchObject({
      code: WALLET_ERROR.WALLET_LOCKED,
    });
    expect(await change("b2", "b2")).toMatchObject({
      code: WALLET_ERROR.FALLBACK_SAME,
    });
  });

  it("off Enterprise, a workflow on the primary cannot take an added wallet", async () => {
    mocks.checkMultiWalletPlan.mockResolvedValue(NOT_ENTERPRISE);
    expect(await change("a1", "b2")).toMatchObject({
      code: WALLET_ERROR.WALLET_LOCKED,
    });
  });
});

describe("resolveStepSigner", () => {
  const signer = (web3Connection: string | null, chainId = 1) =>
    resolveStepSigner({
      // The shape the workflow executor gives every step.
      context: { executionId: "run-1", organizationId: ORG, workflowId: "wf1" },
      organizationId: ORG,
      chainId,
      web3Connection,
    });

  it("signs with the workflow's wallet and carries its fallback", async () => {
    mocks.findWorkflowWalletSetting.mockResolvedValue({
      walletId: "b2",
      fallbackWalletId: "c3",
    });
    const found = await signer(null);
    expect(found).toMatchObject({
      ok: true,
      wallet: {
        id: "b2",
        source: WALLET_SOURCE.WORKFLOW,
        fallbackWalletId: "c3",
      },
      signerMode: { kind: SIGNER_MODE.EOA },
    });
    // The org's default Safe policy is only read for the primary wallet.
    expect(mocks.resolveSignerForNode).not.toHaveBeenCalled();
  });

  it("notes the wallet on the step, for the step's log", async () => {
    const context = { executionId: "run-1", workflowId: "wf", nodeId: "n1" };
    mocks.findWorkflowWalletSetting.mockResolvedValue({
      walletId: "b2",
      fallbackWalletId: null,
    });
    await resolveStepSigner({
      context,
      organizationId: ORG,
      chainId: 1,
      web3Connection: null,
    });
    expect(takeStepWallet(context)).toEqual({
      walletId: "b2",
      address: SECOND.walletAddress,
      source: "workflow",
    });
  });

  it("keeps the fallback for the rest of the run on a chain it moved on", async () => {
    mocks.findRunWallets.mockResolvedValue({
      walletId: "b2",
      walletAddress: SECOND.walletAddress,
      fallbackWalletId: "c3",
      fallbackWalletAddress: THIRD.walletAddress,
      fallbackChainIds: [1],
    });
    expect(await signer(null, 1)).toMatchObject({
      wallet: { id: "c3", source: WALLET_SOURCE.FALLBACK },
    });
    expect(await signer(null, 10)).toMatchObject({
      wallet: { id: "b2", source: WALLET_SOURCE.WORKFLOW },
    });
  });

  it("signs a Safe step with the primary, whatever the workflow's wallet", async () => {
    mocks.findWorkflowWalletSetting.mockResolvedValue({
      walletId: "b2",
      fallbackWalletId: null,
    });
    mocks.resolveSignerForNode.mockResolvedValue({
      kind: SIGNER_MODE.SAFE,
      safeAddress: "0xsafe",
    });
    expect(await signer("safe:s1")).toMatchObject({
      wallet: { id: "a1", source: WALLET_SOURCE.PRIMARY },
      signerMode: { kind: SIGNER_MODE.SAFE },
    });
  });

  it("applies the org's default Safe only on the primary wallet", async () => {
    mocks.resolveSignerForNode.mockResolvedValue({
      kind: SIGNER_MODE.SAFE,
      safeAddress: "0xsafe",
    });
    expect(await signer(null)).toMatchObject({
      wallet: { id: "a1", source: WALLET_SOURCE.PRIMARY },
      signerMode: { kind: SIGNER_MODE.SAFE },
    });
  });

  it("keeps the org's default Safe on the primary after the run moved to its fallback", async () => {
    mocks.findRunWallets.mockResolvedValue({
      walletId: "a1",
      walletAddress: PRIMARY.walletAddress,
      fallbackWalletId: "c3",
      fallbackWalletAddress: THIRD.walletAddress,
      fallbackChainIds: [1],
    });
    mocks.resolveSignerForNode.mockResolvedValue({
      kind: SIGNER_MODE.SAFE,
      safeAddress: "0xsafe",
    });
    expect(await signer(null, 1)).toMatchObject({
      wallet: { id: "a1", source: WALLET_SOURCE.PRIMARY },
      signerMode: { kind: SIGNER_MODE.SAFE },
    });
    // No Safe on the chain: the default step signs from the fallback itself.
    mocks.resolveSignerForNode.mockResolvedValue({ kind: SIGNER_MODE.EOA });
    expect(await signer(null, 1)).toMatchObject({
      wallet: { id: "c3", source: WALLET_SOURCE.FALLBACK },
    });
  });

  it("refuses when the run's wallet is no longer active", async () => {
    mocks.findWorkflowWalletSetting.mockResolvedValue({
      walletId: "gone",
      fallbackWalletId: null,
    });
    expect(await signer(null)).toMatchObject({
      ok: false,
      code: WALLET_ERROR.RUN_WALLET_GONE,
    });
  });

  it("uses the primary for direct execution", async () => {
    mocks.findWorkflowWalletSetting.mockResolvedValue({
      walletId: "b2",
      fallbackWalletId: null,
    });
    const found = await resolveStepSigner({
      // Direct execution: an execution id and the org, but no workflow.
      context: { executionId: "direct-1", organizationId: ORG },
      organizationId: ORG,
      chainId: 1,
      web3Connection: "eoa",
    });
    expect(found).toMatchObject({ wallet: { id: "a1" } });
  });
});

describe("workflowSigningWallets", () => {
  it("is the workflow's own wallet and its fallback, marked when the wallet is the primary", async () => {
    expect(await workflowSigningWallets(ORG, "wf")).toEqual({
      ok: true,
      address: toChecksumAddress(PRIMARY.walletAddress),
      isPrimary: true,
      fallbackAddress: null,
    });
    mocks.findWorkflowWalletSetting.mockResolvedValue({
      walletId: "b2",
      fallbackWalletId: "c3",
    });
    expect(await workflowSigningWallets(ORG, "wf")).toEqual({
      ok: true,
      address: toChecksumAddress(SECOND.walletAddress),
      isPrimary: false,
      fallbackAddress: toChecksumAddress(THIRD.walletAddress),
    });
  });

  it("leaves out a fallback that is no longer active, as a run does", async () => {
    mocks.findWorkflowWalletSetting.mockResolvedValue({
      walletId: "b2",
      fallbackWalletId: "gone",
    });
    expect(await workflowSigningWallets(ORG, "wf")).toMatchObject({
      ok: true,
      fallbackAddress: null,
    });
    // Only a run logs the fallback it goes without, not the editor's preflight.
    expect(mocks.logSystemWarn).not.toHaveBeenCalled();
    await resolveStepSigner({
      context: { executionId: "run-1", workflowId: "wf" },
      organizationId: ORG,
      chainId: 1,
      web3Connection: "eoa",
    });
    expect(mocks.logSystemWarn).toHaveBeenCalledTimes(1);
  });

  it("refuses when the workflow's wallet is gone, and is null with no wallet yet", async () => {
    mocks.findWorkflowWalletSetting.mockResolvedValue({
      walletId: "gone",
      fallbackWalletId: null,
    });
    expect(await workflowSigningWallets(ORG, "wf")).toMatchObject({
      ok: false,
      message: expect.stringContaining("no longer active"),
    });
    mocks.findPrimaryWallet.mockResolvedValue(null);
    expect(await workflowSigningWallets(ORG, "wf")).toBeNull();
  });
});

describe("stepSigningWallet and stepOwnSigningWallet", () => {
  const context = () => ({ executionId: "run-1", workflowId: "wf" });

  it("a replayed send records the run wallet that sent it, and nothing for an unknown sender", async () => {
    mocks.findRunWallets.mockResolvedValue({
      walletId: "b2",
      walletAddress: SECOND.walletAddress,
      fallbackWalletId: "c3",
      fallbackWalletAddress: THIRD.walletAddress,
      fallbackChainIds: [],
    });
    const fromFallback = context();
    await noteReplayedWallet(
      fromFallback,
      toChecksumAddress(THIRD.walletAddress)
    );
    expect(takeStepWallet(fromFallback)).toEqual({
      walletId: "c3",
      address: THIRD.walletAddress,
      source: "fallback",
    });
    const fromOwn = context();
    await noteReplayedWallet(fromOwn, SECOND.walletAddress);
    expect(takeStepWallet(fromOwn)).toMatchObject({
      walletId: "b2",
      source: "workflow",
    });
    const unknown = context();
    await noteReplayedWallet(unknown, PRIMARY.walletAddress);
    expect(takeStepWallet(unknown)).toBeNull();
  });

  it("note the wallet a Tempo or typed-data step signs with", async () => {
    mocks.findRunWallets.mockResolvedValue({
      walletId: "b2",
      walletAddress: SECOND.walletAddress,
      fallbackWalletId: "c3",
      fallbackWalletAddress: THIRD.walletAddress,
      fallbackChainIds: [4217],
    });
    const tempo = context();
    await stepSigningWallet(tempo, ORG, 4217);
    expect(takeStepWallet(tempo)).toEqual({
      walletId: "c3",
      address: THIRD.walletAddress,
      source: "fallback",
    });
    const typed = context();
    await stepOwnSigningWallet(typed, ORG);
    expect(takeStepWallet(typed)).toEqual({
      walletId: "b2",
      address: SECOND.walletAddress,
      source: "workflow",
    });
  });
});
