// Workflow wallet rules the screens and the server share; no server imports.
import { WALLET_ERROR } from "./constants";
import type { WalletPolicyCheck } from "./types";

// Default-connection steps and the org's Safe, by where the workflow signs.
export const SAFE_NOTICE = {
  OFF_PRIMARY:
    "Steps on the default Web3 Connection will send from this workflow's wallet, not from your organization's Safe, since only the primary wallet signs for a Safe.",
  ON_PRIMARY:
    "On chains where your organization's Safe sends, steps on the default Web3 Connection keep sending from the Safe and never use the fallback wallet.",
} as const;

/** What a wallet setting means for default steps when the org sends from a Safe. */
export function safeNoticeFor(
  next: { walletId: string; fallbackWalletId: string | null },
  primaryWalletId: string,
  safeSender: boolean
): string | undefined {
  const offPrimary = next.walletId !== primaryWalletId;
  if (!(safeSender && (offPrimary || next.fallbackWalletId))) {
    return;
  }
  return offPrimary ? SAFE_NOTICE.OFF_PRIMARY : SAFE_NOTICE.ON_PRIMARY;
}

/** Whether a workflow may take any wallet now, only its own and the primary, or the plan could not be read. */
export type WalletPlanState = "open" | "locked" | "unknown";

/** The plan check as the wallet screens read it. */
export function planStateOf(plan: WalletPolicyCheck): WalletPlanState {
  if (plan.ok) {
    return "open";
  }
  return plan.code === WALLET_ERROR.PLAN_UNKNOWN ? "unknown" : "locked";
}

/** The wallets one slot may take: every wallet, or off the plan the primary and the current one. */
export function slotChoices<T extends { id: string; isPrimary: boolean }>(
  wallets: T[],
  current: string | null,
  open: boolean
): T[] {
  return open
    ? wallets
    : wallets.filter((wallet) => wallet.isPrimary || wallet.id === current);
}
