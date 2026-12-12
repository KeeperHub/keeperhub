import "server-only";

import { eq } from "drizzle-orm";
import { normalizeAddressForStorage } from "@/lib/address-utils";
import { db } from "@/lib/db";
import { workflowExecutions } from "@/lib/db/schema";
import { ErrorCategory, logSystemWarn } from "@/lib/logging";
import { recordSignerMode } from "@/lib/metrics/instrumentation/safe";
import {
  parseWeb3Connection,
  resolveSignerForNode,
  SIGNER_MODE,
  type SignerMode,
} from "@/lib/safe/signer-resolver";
import { WALLET_ERROR, WALLET_SOURCE } from "./constants";
import { refuse } from "./policy";
import {
  findActiveWalletRow,
  findPrimaryWallet,
  findRunWallets,
  findWorkflowWalletSetting,
  fixRunWallets,
} from "./repository";
import type {
  RunWallets,
  RunWalletsResult,
  SigningWallet,
  SigningWalletResult,
  WalletRefused,
  WalletSource,
} from "./types";

/** What a step knows about where it runs. */
export type StepWalletContext = {
  executionId?: string;
  organizationId?: string;
  /** Set by the workflow executor only; direct execution has none. */
  workflowId?: string;
};

const RUN_WALLET_GONE_MESSAGE =
  "This run's wallet is no longer active in the organization, so the step was not signed.";

function primaryRefused(): WalletRefused {
  return refuse(
    WALLET_ERROR.NO_PRIMARY,
    "This organization has no wallet yet."
  );
}

async function chooseRunWallets(
  organizationId: string,
  workflowId: string
): Promise<RunWalletsResult> {
  const primary = await findPrimaryWallet(organizationId);
  if (!primary) {
    return primaryRefused();
  }
  const setting = await findWorkflowWalletSetting(workflowId, organizationId);
  if (!setting) {
    return {
      ok: true,
      wallets: {
        walletId: primary.id,
        walletAddress: primary.walletAddress,
        fallbackWalletId: null,
        fallbackWalletAddress: null,
        fallbackChainIds: [],
      },
    };
  }
  const wallet =
    setting.walletId === primary.id
      ? primary
      : await findActiveWalletRow(organizationId, setting.walletId);
  if (!wallet) {
    return refuse(WALLET_ERROR.RUN_WALLET_GONE, RUN_WALLET_GONE_MESSAGE);
  }
  const fallback =
    setting.fallbackWalletId === null
      ? null
      : await findActiveWalletRow(organizationId, setting.fallbackWalletId);
  if (setting.fallbackWalletId !== null && !fallback) {
    logSystemWarn(
      ErrorCategory.WORKFLOW_ENGINE,
      "[OrgWallets] A workflow's fallback wallet is not active; running without it",
      null,
      { workflow_id: workflowId, wallet_id: setting.fallbackWalletId }
    );
  }
  return {
    ok: true,
    wallets: {
      walletId: wallet.id,
      walletAddress: wallet.walletAddress,
      fallbackWalletId: fallback?.id ?? null,
      fallbackWalletAddress: fallback?.walletAddress ?? null,
      fallbackChainIds: [],
    },
  };
}

/** The run's wallets, fixed by its first signing step and kept for the rest. */
export async function runWalletsFor(
  executionId: string,
  organizationId: string
): Promise<RunWalletsResult> {
  const fixed = await findRunWallets(executionId);
  if (fixed) {
    return { ok: true, wallets: fixed };
  }
  const [run] = await db
    .select({ workflowId: workflowExecutions.workflowId })
    .from(workflowExecutions)
    .where(eq(workflowExecutions.id, executionId))
    .limit(1);
  if (!run) {
    return refuse(WALLET_ERROR.WORKFLOW_NOT_FOUND, "Run not found.");
  }
  const chosen = await chooseRunWallets(organizationId, run.workflowId);
  if (!chosen.ok) {
    return chosen;
  }
  const stored = await fixRunWallets(executionId, chosen.wallets);
  return { ok: true, wallets: stored ?? chosen.wallets };
}

async function signingRow(
  organizationId: string,
  walletId: string,
  source: WalletSource,
  fallbackWalletId: string | null = null
): Promise<SigningWalletResult> {
  const row = await findActiveWalletRow(organizationId, walletId);
  if (!row) {
    return refuse(WALLET_ERROR.RUN_WALLET_GONE, RUN_WALLET_GONE_MESSAGE);
  }
  return {
    ok: true,
    wallet: {
      id: row.id,
      address: row.walletAddress,
      turnkeySubOrgId: row.turnkeySubOrgId,
      isPrimary: row.isPrimary,
      source,
      ...(source === WALLET_SOURCE.WORKFLOW ? { fallbackWalletId } : {}),
    },
  };
}

/** An active wallet of the org that an owner picked, as a signer (withdraw). */
export async function chosenSigningWallet(
  organizationId: string,
  walletId: string
): Promise<SigningWalletResult> {
  const row = await findActiveWalletRow(organizationId, walletId);
  if (!row) {
    return refuse(WALLET_ERROR.WALLET_NOT_FOUND, "Wallet not found.");
  }
  return {
    ok: true,
    wallet: {
      id: row.id,
      address: row.walletAddress,
      turnkeySubOrgId: row.turnkeySubOrgId,
      isPrimary: row.isPrimary,
      source: WALLET_SOURCE.MANUAL,
    },
  };
}

/** The org's primary wallet as a signer: Safe owners, direct execution, Solana. */
export async function primarySigningWallet(
  organizationId: string
): Promise<SigningWalletResult> {
  const primary = await findPrimaryWallet(organizationId);
  if (!primary) {
    return primaryRefused();
  }
  return {
    ok: true,
    wallet: {
      id: primary.id,
      address: primary.walletAddress,
      turnkeySubOrgId: primary.turnkeySubOrgId,
      isPrimary: true,
      source: WALLET_SOURCE.PRIMARY,
    },
  };
}

/** A step of a workflow run: the executor sets workflowId, direct execution does not. */
export function isWorkflowRun(context: StepWalletContext): context is {
  executionId: string;
  workflowId: string;
} {
  return Boolean(context.executionId && context.workflowId);
}

/** The wallet this run signs with on this chain: its own, or its fallback there. */
export async function runSigningWallet(
  context: StepWalletContext,
  organizationId: string,
  chainId: number
): Promise<SigningWalletResult> {
  if (!isWorkflowRun(context)) {
    return await primarySigningWallet(organizationId);
  }
  const run = await runWalletsFor(context.executionId, organizationId);
  if (!run.ok) {
    return run;
  }
  return await signingRow(
    organizationId,
    ...walletOnChain(run.wallets, chainId),
    run.wallets.fallbackWalletId
  );
}

/** The workflow's own wallet for this run, never its fallback (Sign Typed Data). */
export async function runOwnSigningWallet(
  context: StepWalletContext,
  organizationId: string
): Promise<SigningWalletResult> {
  if (!isWorkflowRun(context)) {
    return await primarySigningWallet(organizationId);
  }
  const run = await runWalletsFor(context.executionId, organizationId);
  if (!run.ok) {
    return run;
  }
  return await signingRow(
    organizationId,
    run.wallets.walletId,
    WALLET_SOURCE.WORKFLOW
  );
}

function walletOnChain(
  wallets: RunWallets,
  chainId: number
): [string, WalletSource] {
  if (
    wallets.fallbackWalletId !== null &&
    wallets.fallbackChainIds.includes(chainId)
  ) {
    return [wallets.fallbackWalletId, WALLET_SOURCE.FALLBACK];
  }
  return [wallets.walletId, WALLET_SOURCE.WORKFLOW];
}

type StepSignerInput = {
  context: StepWalletContext;
  organizationId: string;
  chainId: number;
  web3Connection?: string | null;
  recordMetrics?: boolean;
};

type StepSignerFound = {
  ok: true;
  wallet: SigningWallet;
  signerMode: SignerMode;
};

export type StepSignerResult = StepSignerFound | WalletRefused;

async function withPrimary(
  organizationId: string,
  signerMode: SignerMode
): Promise<StepSignerResult> {
  const primary = await primarySigningWallet(organizationId);
  return primary.ok
    ? { ok: true, wallet: primary.wallet, signerMode }
    : primary;
}

function eoaOf(wallet: SigningWallet): StepSignerFound {
  return {
    ok: true,
    wallet,
    signerMode: {
      kind: SIGNER_MODE.EOA,
      ownerAddress: normalizeAddressForStorage(wallet.address),
    },
  };
}

/** Whether the run's own wallet is the primary, even once it moved to its fallback. */
async function ownWalletIsPrimary(
  context: StepWalletContext,
  organizationId: string,
  signing: SigningWallet
): Promise<boolean> {
  if (signing.source !== WALLET_SOURCE.FALLBACK) {
    return signing.isPrimary;
  }
  const own = await runOwnSigningWallet(context, organizationId);
  return own.ok && own.wallet.isPrimary;
}

/**
 * The wallet and sender mode of a signing step. A Safe is owned by the primary
 * wallet, so a Safe send signs with the primary and never falls back. The org's
 * default Safe applies whenever the run's own wallet is the primary, moved or
 * not; otherwise the default Web3 Connection sends from the run's wallet itself.
 * Throws what resolveSignerForNode throws for a bad Web3 Connection.
 */
export async function resolveStepSigner(
  input: StepSignerInput
): Promise<StepSignerResult> {
  const { organizationId, chainId, web3Connection } = input;
  const parsed = parseWeb3Connection(web3Connection);
  if (parsed.kind === SIGNER_MODE.SAFE) {
    const signerMode = await resolveSignerForNode({
      organizationId,
      chainId,
      web3Connection,
      recordMetrics: input.recordMetrics,
    });
    return await withPrimary(organizationId, signerMode);
  }
  const own = await runSigningWallet(input.context, organizationId, chainId);
  if (!own.ok) {
    return own;
  }
  const policyApplies =
    parsed.kind === "default" &&
    (await ownWalletIsPrimary(input.context, organizationId, own.wallet));
  if (!policyApplies) {
    if (input.recordMetrics !== false) {
      recordSignerMode({ kind: SIGNER_MODE.EOA, chainId });
    }
    return eoaOf(own.wallet);
  }
  const signerMode = await resolveSignerForNode({
    organizationId,
    chainId,
    web3Connection,
    recordMetrics: input.recordMetrics,
  });
  return signerMode.kind === SIGNER_MODE.EOA
    ? { ok: true, wallet: own.wallet, signerMode }
    : await withPrimary(organizationId, signerMode);
}
