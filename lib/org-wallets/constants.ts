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
