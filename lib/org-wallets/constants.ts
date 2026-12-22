import type { FeatureId } from "@/lib/features/types";
import {
  AUDIT_ACTIONS,
  AUDIT_RESOURCE_TYPES,
} from "@/lib/security/audit-actions";

// Wallet engine constants. Compare and build with these, never bare strings.

export const PRIMARY_WALLET_LABEL = "Primary";
export const WALLET_LABEL_MAX_LENGTH = 40;

export const WALLET_INDEX = {
  ORG_PRIMARY: "organization_wallets_org_primary_unique",
  ORG_EMAIL: "organization_wallets_org_email_unique",
  ORG_LABEL: "organization_wallets_org_label_unique",
} as const;

export const WALLET_CHECK = {
  LABEL_LENGTH: "organization_wallets_label_length",
} as const;

export const WALLET_REQUEST_INDEX = {
  ORG_PENDING: "wallet_creation_requests_org_pending_unique",
  ORG_CREATED: "wallet_creation_requests_org_created_idx",
} as const;

export const WORKFLOW_WALLET_INDEX = {
  WALLET: "workflow_wallets_wallet_idx",
  FALLBACK: "workflow_wallets_fallback_idx",
} as const;

export const WORKFLOW_WALLET_CHECK = {
  FALLBACK_DIFFERS: "workflow_wallets_fallback_differs",
} as const;

export const WALLET_SHORTFALL_INDEX = {
  OPEN: "wallet_shortfalls_open_unique",
  ORG: "wallet_shortfalls_org_idx",
} as const;

/** The multi-wallet feature in lib/features/registry.ts. */
export const MULTI_WALLET_FEATURE = "wallets.multi-wallet" satisfies FeatureId;

/** Where an org stands on adding wallets; the UI words each one. */
export const ADD_WALLET_STATE = {
  /** Billing off, or the cap is 1: no Add wallet button at all. */
  HIDDEN: "hidden",
  AVAILABLE: "available",
  NOT_ENTERPRISE: "not_enterprise",
  AT_CAP: "at_cap",
  /** Halted, plan unknown or no primary yet: the status carries the reason. */
  UNAVAILABLE: "unavailable",
} as const;

/** Why adding or renaming a wallet was refused. */
export const WALLET_ERROR = {
  FEATURE_OFF: "feature_off",
  NOT_ENTERPRISE: "not_enterprise",
  PLAN_UNKNOWN: "plan_unknown",
  ORG_HALTED: "org_halted",
  AT_CAP: "at_cap",
  NO_PRIMARY: "no_primary",
  LABEL_INVALID: "label_invalid",
  LABEL_TAKEN: "label_taken",
  EMAIL_INVALID: "email_invalid",
  EMAIL_TAKEN: "email_taken",
  REQUEST_LIMIT: "request_limit",
  REQUEST_NOT_FOUND: "request_not_found",
  /** The request already added its wallet; the body carries walletId. */
  REQUEST_USED: "request_used",
  REQUEST_EXPIRED: "request_expired",
  // Named after walletEmailCode, apart from the authenticator's mfa_code_invalid.
  CODE_INVALID: "wallet_email_code_invalid",
  CODE_EXPIRED: "wallet_email_code_expired",
  CODE_TRIES_USED: "wallet_email_code_tries_used",
  RESEND_LIMIT: "resend_limit",
  EMAIL_SEND_FAILED: "email_send_failed",
  WALLET_NOT_FOUND: "wallet_not_found",
  CREATE_FAILED: "create_failed",
  REQUEST_CONFLICT: "request_conflict",
  /** Turnkey did not answer in time; the wallet may still be finishing. */
  CREATE_PENDING: "create_pending",
  NOT_OWNER: "not_owner",
  FORBIDDEN: "forbidden",
  /** Setting a workflow's wallet: owners and admins only. */
  NOT_MANAGER: "not_manager",
  WORKFLOW_NOT_FOUND: "workflow_not_found",
  FALLBACK_SAME: "fallback_same_wallet",
  /** A step sends from a Safe, which only the primary wallet signs for. */
  SAFE_SENDER: "safe_sender",
  /** Off the Enterprise plan: only a move to the primary, or no fallback. */
  WALLET_LOCKED: "wallet_locked",
  /** The run's wallet is no longer active; the step does not switch wallets. */
  RUN_WALLET_GONE: "run_wallet_gone",
} as const;

/** Alert messages about wallets, sent through the failure-alert outbox. */
export const WALLET_ALERT_KIND = {
  FALLBACK_USED: "wallet_fallback",
  FUNDED_AGAIN: "wallet_funded",
} as const;

/** Which of a workflow's wallets signed a step. */
export const WALLET_SOURCE = {
  WORKFLOW: "workflow",
  FALLBACK: "fallback",
  /** Sends that always use the primary: Safe owner, direct execution, Solana. */
  PRIMARY: "primary",
  /** A wallet an owner picked in Settings: withdraw. */
  MANUAL: "manual",
} as const;

/** Audit log actions for org wallets (lib/security/audit-actions.ts). */
export const WALLET_AUDIT_ACTION = {
  /** The primary wallet, made at provisioning. */
  CREATED: AUDIT_ACTIONS.orgWalletCreated,
  REQUESTED: AUDIT_ACTIONS.orgWalletAddRequested,
  ADDED: AUDIT_ACTIONS.orgWalletAdded,
  RENAMED: AUDIT_ACTIONS.orgWalletRenamed,
  WORKFLOW_WALLET_CHANGED: AUDIT_ACTIONS.orgWalletWorkflowWalletChanged,
} as const;

export const WALLET_AUDIT_RESOURCE = AUDIT_RESOURCE_TYPES.orgWallet;

/** Limits of the add-wallet email code and request. */
export const WALLET_REQUEST_LIMITS = {
  CODE_TTL_MS: 10 * 60 * 1000,
  REQUEST_TTL_MS: 24 * 60 * 60 * 1000,
  MAX_CODE_TRIES: 5,
  MAX_RESENDS: 2,
  MAX_REQUESTS_PER_DAY: 5,
  REQUEST_WINDOW_MS: 24 * 60 * 60 * 1000,
  /** After a failed Turnkey call, how long a late sub-org may still appear. */
  CREATE_PENDING_MS: 3 * 60 * 1000,
} as const;

/** The same limits in whole minutes, for messages. */
export const CODE_TTL_MINUTES = Math.round(
  WALLET_REQUEST_LIMITS.CODE_TTL_MS / 60_000
);
export const CREATE_PENDING_MINUTES = Math.round(
  WALLET_REQUEST_LIMITS.CREATE_PENDING_MS / 60_000
);

/** How starting a request ended under the org lock. */
export const REQUEST_START = {
  STARTED: "started",
  LIMIT: "limit",
  PENDING: "pending",
} as const;

/** Why a pre-sign check refused a send. */
export const SPEND_REFUSAL = {
  INSUFFICIENT_BALANCE: "INSUFFICIENT_BALANCE",
  SIMULATION_REVERTED: "SIMULATION_REVERTED",
} as const;

/** Which balance a send is short of. */
export const SPEND_ASSET = {
  NATIVE: "native",
  TOKEN: "token",
} as const;
