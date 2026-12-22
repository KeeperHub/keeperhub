import { getPlanDisplayName, type PlanName } from "@/lib/billing/plans";
import { isFeatureEnabled } from "@/lib/features/check";
import { MULTI_WALLET_FEATURE } from "@/lib/org-wallets/constants";

function hasMultiWallet(plan: PlanName): boolean {
  return isFeatureEnabled(MULTI_WALLET_FEATURE, plan);
}

/** After a downgrade: what happens to the wallets, on the named plan or the current one. */
export function evmWalletsDowngradeRule(plan?: PlanName): string {
  const where = plan ? `the ${getPlanDisplayName(plan)} plan` : "your plan";
  return `They stay, but you cannot add more on ${where}.`;
}

/** MAX_ORG_EVM_WALLETS and the org's active EVM wallets, primary included. */
export type EvmWalletAllowance = {
  cap: number;
  count: number;
};

export const EVM_WALLETS_LABEL = "EVM wallets";

export const EVM_WALLETS_HINT =
  "Separate EVM wallets, each with its own key and recovery email.";

/** The row and card show only when the installation offers more than one. */
export function offersMoreEvmWallets(
  allowance: EvmWalletAllowance | undefined
): allowance is EvmWalletAllowance {
  return allowance !== undefined && allowance.cap > 1;
}

export function evmWalletsValue(plan: PlanName, cap: number): string {
  return hasMultiWallet(plan) ? `Up to ${cap}` : "1";
}

/** Shown in the plan-change dialog when Enterprise ends with extra wallets. */
export function evmWalletDowngradeWarning(
  currentPlan: PlanName,
  newPlan: PlanName,
  allowance: EvmWalletAllowance | undefined
): string | null {
  if (
    !hasMultiWallet(currentPlan) ||
    hasMultiWallet(newPlan) ||
    allowance === undefined ||
    allowance.count <= 1
  ) {
    return null;
  }
  return `You have ${allowance.count} EVM wallets. ${evmWalletsDowngradeRule(newPlan)}`;
}
