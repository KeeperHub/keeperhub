/**
 * Resolves which step-up factors a given action requires for a given user.
 *
 * Rules:
 *  - Email/TOTP users always use dual-factor (TOTP + email) on every gated
 *    action.
 *  - Wallet (SIWE) users require a wallet signature plus every extra factor
 *    they have enrolled (authenticator and/or step-up email). Enrollment is
 *    the only switch: once a wallet user turns a factor on it applies to every
 *    sensitive action. A factor is only enforced when actually enrolled, so a
 *    wallet user with no extra factors is never blocked beyond the signature.
 *  - Authenticator-only actions (wallet creation and workflow wallet changes)
 *    ask for the authenticator alone, plus the signature on wallet accounts.
 */

export type StepUpFactor = "wallet" | "totp" | "email";

/** The step-up factors a request body can carry. */
export type StepUpFactors = {
  code?: string;
  emailOtp?: string;
  signature?: string;
};

const SIX_DIGITS = /^\d{6}$/;

/** Whether the body carries a well-formed value for every factor the user needs. */
export function sentEveryFactor(
  required: StepUpFactor[],
  factors: StepUpFactors
): boolean {
  const signed =
    typeof factors.signature === "string" && factors.signature.trim() !== "";
  return (
    SIX_DIGITS.test(factors.code?.trim() ?? "") &&
    (!required.includes("wallet") || signed)
  );
}

/** Codes the step-up refusals carry; clients compare against these. */
export const STEP_UP_CODE = {
  MFA_NOT_ENROLLED: "mfa_not_enrolled",
  MFA_CODE_INVALID: "mfa_code_invalid",
  SIGNATURE_REQUIRED: "signature_required",
  FACTORS_REQUIRED: "factors_required",
  WALLET_SIGNATURE_INVALID: "wallet_signature_invalid",
  RATE_LIMITED: "rate_limited",
} as const;

/** Sensitive actions gated by step-up. Values match the `action` strings
 *  passed to requireStepUp / requireDualFactor across the route handlers. */
export const STEP_UP_ACTIONS = {
  walletWithdraw: "wallet_withdraw",
  walletExportKey: "wallet_export_key",
  // Create and revoke share one challenge: managing an API key is a single
  // sensitive capability from the user's perspective.
  apiKeyManage: "user_api_key_manage",
  orgApiKeyManage: "org_api_key_manage",
  emailChange: "email_change",
  passwordChange: "password_change",
  accountDeactivate: "account_deactivate",
  auditExport: "audit_export",
  agenticWalletApprove: "agentic_wallet_approve",
  agenticWalletReject: "agentic_wallet_reject",
  // Releasing a held Tempo payment moves funds on-chain, so it is step-up gated.
  tempoHeldPaymentBroadcast: "tempo_held_payment_broadcast",
  sessionRevoke: "session_revoke",
  orgOwnershipTransfer: "org_ownership_transfer",
  orgOwnershipAccept: "org_ownership_accept",
  // Internal — step-up gated but not user-facing.
  stepUpEmailEnroll: "step_up_email_enroll",
  stepUpEmailRemove: "step_up_email_remove",
  totpDisable: "totp_disable",
  walletCreate: "wallet_create",
  workflowWalletSet: "workflow_wallet_set",
} as const;

/**
 * Actions confirmed with the authenticator alone, plus the wallet signature on
 * wallet accounts, where the authenticator is required even if not enrolled.
 */
const AUTHENTICATOR_ONLY_ACTIONS: ReadonlySet<string> = new Set([
  STEP_UP_ACTIONS.walletCreate,
  STEP_UP_ACTIONS.workflowWalletSet,
]);

export function isAuthenticatorOnlyAction(action: string): boolean {
  return AUTHENTICATOR_ONLY_ACTIONS.has(action);
}

export type EnrolledFactors = {
  /** Wallet address linked (SIWE). */
  wallet: boolean;
  /** TOTP authenticator enrolled. */
  totp: boolean;
  /** A verified, deliverable email on file. */
  email: boolean;
};

export function resolveRequiredFactors(params: {
  isWalletUser: boolean;
  enrolled: EnrolledFactors;
  action?: string;
}): StepUpFactor[] {
  const { isWalletUser, enrolled } = params;
  if (params.action !== undefined && isAuthenticatorOnlyAction(params.action)) {
    return isWalletUser ? ["wallet", "totp"] : ["totp"];
  }

  // Email/TOTP accounts: mandatory dual-factor.
  if (!isWalletUser) {
    return ["totp", "email"];
  }

  // Wallet accounts: base signature plus every enrolled extra factor. Only
  // enrolled factors are enforced, so a wallet user with none is never blocked.
  const required: StepUpFactor[] = ["wallet"];
  if (enrolled.totp) {
    required.push("totp");
  }
  if (enrolled.email) {
    required.push("email");
  }
  return required;
}
