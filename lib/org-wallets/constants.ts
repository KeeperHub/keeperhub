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
