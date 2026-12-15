import "server-only";

import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { organization, workflows } from "@/lib/db/schema";
import { safeSenderStepLabels } from "@/lib/workflow/copy-safe-connections";
import { WALLET_ERROR } from "./constants";
import { walletNamed } from "./detail-line";
import { checkMultiWalletPlan, refuse } from "./policy";
import {
  findActiveWalletsById,
  findPrimaryWallet,
  findWorkflowWalletSetting,
  hasSenderSafe,
  listOrgWallets,
} from "./repository";
import type {
  OrgWalletSummary,
  WalletPolicyCheck,
  WorkflowWalletSetting,
} from "./types";

const STEP_NAMES_SHOWN = 3;

type WorkflowWalletChange = {
  organizationId: string;
  workflowId: string;
  nodes: readonly Record<string, unknown>[];
  next: WorkflowWalletSetting;
};

type ChangeChecked = {
  ok: true;
  primaryWalletId: string;
  current: WorkflowWalletSetting;
  /** False when nothing would change. */
  changed: boolean;
  /** Said with a saved change the caller should know about. */
  notice?: string;
};

// Default-connection steps and the org's Safe, by where the workflow signs.
const SAFE_NOTICE = {
  OFF_PRIMARY:
    "Steps on the default Web3 Connection will send from this workflow's wallet, not from your organization's Safe, since only the primary wallet signs for a Safe.",
  ON_PRIMARY:
    "On chains where your organization's Safe sends, steps on the default Web3 Connection keep sending from the Safe and never use the fallback wallet.",
} as const;

export type WorkflowWalletChangeCheck =
  | ChangeChecked
  | Exclude<WalletPolicyCheck, { ok: true }>;

/** The workflow's setting, read as the primary with no fallback when unset. */
export async function currentWorkflowWallets(
  workflowId: string,
  organizationId: string,
  primaryWalletId: string
): Promise<WorkflowWalletSetting> {
  return (
    (await findWorkflowWalletSetting(workflowId, organizationId)) ?? {
      walletId: primaryWalletId,
      fallbackWalletId: null,
    }
  );
}

function namesOf(labels: string[]): string {
  const shown = labels.slice(0, STEP_NAMES_SHOWN).map((label) => `"${label}"`);
  const more = labels.length - shown.length;
  return more > 0 ? `${shown.join(", ")} and ${more} more` : shown.join(", ");
}

// Off Enterprise, a slot may keep its wallet, move to the primary, or (the
// fallback) be cleared; it never takes on another added wallet.
function lockedSlotAllowed(
  next: string | null,
  current: string | null,
  primaryWalletId: string
): boolean {
  return next === null || next === primaryWalletId || next === current;
}

/** What a saved change means for default steps when the org sends from a Safe. */
async function safeNotice(
  organizationId: string,
  next: WorkflowWalletSetting,
  primaryId: string
): Promise<string | undefined> {
  const offPrimary = next.walletId !== primaryId;
  if (
    !(
      (offPrimary || next.fallbackWalletId) &&
      (await hasSenderSafe(organizationId))
    )
  ) {
    return;
  }
  return offPrimary ? SAFE_NOTICE.OFF_PRIMARY : SAFE_NOTICE.ON_PRIMARY;
}

/** Every rule for a change, before any factor is asked for. */
export async function checkWorkflowWalletChange(
  change: WorkflowWalletChange
): Promise<WorkflowWalletChangeCheck> {
  const { organizationId, next } = change;
  const primary = await findPrimaryWallet(organizationId);
  if (!primary) {
    return refuse(
      WALLET_ERROR.NO_PRIMARY,
      "This organization has no wallet yet."
    );
  }
  if (next.fallbackWalletId === next.walletId) {
    return refuse(
      WALLET_ERROR.FALLBACK_SAME,
      "Choose a fallback wallet other than the workflow's wallet."
    );
  }
  const wanted = [next.walletId, next.fallbackWalletId].filter(
    (id): id is string => id !== null
  );
  const found = await findActiveWalletsById(organizationId, wanted);
  if (found.length !== wanted.length) {
    return refuse(WALLET_ERROR.WALLET_NOT_FOUND, "Wallet not found.");
  }
  const current = await currentWorkflowWallets(
    change.workflowId,
    organizationId,
    primary.id
  );
  const changed =
    current.walletId !== next.walletId ||
    current.fallbackWalletId !== next.fallbackWalletId;
  if (!changed) {
    return { ok: true, primaryWalletId: primary.id, current, changed };
  }
  if (next.walletId !== primary.id) {
    const safeSteps = safeSenderStepLabels(change.nodes);
    if (safeSteps.length > 0) {
      const onPrimary = current.walletId === primary.id;
      return refuse(
        WALLET_ERROR.SAFE_SENDER,
        `${namesOf(safeSteps)} ${safeSteps.length === 1 ? "sends" : "send"} from a Safe, which only the primary wallet signs for. Change ${safeSteps.length === 1 ? "that step's" : "those steps'"} Web3 Connection first, or ${onPrimary ? "keep" : "move the workflow to"} the primary wallet.`
      );
    }
  }
  const plan = await checkMultiWalletPlan(organizationId);
  if (!plan.ok) {
    if (plan.code === WALLET_ERROR.PLAN_UNKNOWN) {
      return plan;
    }
    const allowed =
      lockedSlotAllowed(next.walletId, current.walletId, primary.id) &&
      lockedSlotAllowed(
        next.fallbackWalletId,
        current.fallbackWalletId,
        primary.id
      );
    if (!allowed) {
      const why =
        plan.code === WALLET_ERROR.FEATURE_OFF
          ? "More than one wallet is not available on this installation"
          : "Your organization is not on the Enterprise plan";
      return refuse(
        WALLET_ERROR.WALLET_LOCKED,
        `${why}, so a workflow can keep its wallets, move to the primary wallet or drop its fallback.`
      );
    }
  }
  const notice = await safeNotice(organizationId, next, primary.id);
  return {
    ok: true,
    primaryWalletId: primary.id,
    current,
    changed,
    ...(notice && { notice }),
  };
}

/** The parts of a workflow the wallet setting needs. */
export type WalletWorkflow = {
  id: string;
  name: string;
  organizationId: string;
  nodes: Record<string, unknown>[];
};

/** A live workflow; deleted and org-less workflows read as missing. */
export async function loadWalletWorkflow(
  workflowId: string
): Promise<WalletWorkflow | null> {
  const [row] = await db
    .select({
      id: workflows.id,
      name: workflows.name,
      organizationId: workflows.organizationId,
      nodes: workflows.nodes,
      deletedAt: workflows.deletedAt,
    })
    .from(workflows)
    .where(eq(workflows.id, workflowId))
    .limit(1);
  if (!row?.organizationId || row.deletedAt !== null) {
    return null;
  }
  return {
    id: row.id,
    name: row.name,
    organizationId: row.organizationId,
    nodes: Array.isArray(row.nodes) ? row.nodes : [],
  };
}

/** Wallet id to a "Label (0xabc...)" line for confirmations and audit alerts. */
function walletLine(
  wallets: readonly OrgWalletSummary[],
  walletId: string | null
): string {
  if (walletId === null) {
    return "none";
  }
  const wallet = wallets.find((item) => item.id === walletId);
  return wallet ? walletNamed(wallet.label, wallet.address) : walletId;
}

/** Lines a wallet account signs, naming the workflow and both wallets. */
export function workflowWalletDetails(
  workflow: WalletWorkflow & { organizationName: string },
  wallets: readonly OrgWalletSummary[],
  next: WorkflowWalletSetting
): string[] {
  return [
    "Confirms: changing the wallets a workflow signs with",
    `Organization: ${workflow.organizationName}`,
    `Organization ID: ${workflow.organizationId}`,
    `Workflow: ${workflow.name} (${workflow.id})`,
    `Wallet: ${walletLine(wallets, next.walletId)}`,
    `Fallback wallet: ${walletLine(wallets, next.fallbackWalletId)}`,
  ];
}

/** What the wallet setting of one workflow looks like to a member. */
export type WorkflowWalletView = WorkflowWalletSetting & {
  workflowId: string;
  /** Owners and admins in the browser may change it. */
  canChange: boolean;
  /** Wallets each slot may take now; off Enterprise only the current ones and the primary. */
  walletChoices: string[];
  fallbackChoices: string[];
  wallets: OrgWalletSummary[];
};

/** The org's name, for the lines a wallet account signs. */
export async function loadOrganizationName(
  organizationId: string
): Promise<string> {
  const [row] = await db
    .select({ name: organization.name })
    .from(organization)
    .where(eq(organization.id, organizationId))
    .limit(1);
  return row?.name ?? "your organization";
}

/** The setting, the org's wallets and which of them each slot may take. */
export async function workflowWalletView(
  workflow: WalletWorkflow,
  canManage: boolean
): Promise<WorkflowWalletView | null> {
  const wallets = await listOrgWallets(workflow.organizationId);
  const primary = wallets.find((wallet) => wallet.isPrimary);
  if (!primary) {
    return null;
  }
  const current = await currentWorkflowWallets(
    workflow.id,
    workflow.organizationId,
    primary.id
  );
  const plan = await checkMultiWalletPlan(workflow.organizationId);
  const ids = wallets.map((wallet) => wallet.id);
  const lockedTo = (currentId: string | null): string[] =>
    ids.filter((id) => id === primary.id || id === currentId);
  return {
    workflowId: workflow.id,
    ...current,
    canChange: canManage,
    walletChoices: plan.ok ? ids : lockedTo(current.walletId),
    fallbackChoices: plan.ok ? ids : lockedTo(current.fallbackWalletId),
    wallets,
  };
}
