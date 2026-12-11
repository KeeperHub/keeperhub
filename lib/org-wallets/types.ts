import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import type { NewOrganizationWallet } from "@/lib/db/schema";

/** Any drizzle Postgres client: the app db, a transaction, or the executor's own db. */
export type WalletDb = Pick<
  PgDatabase<PgQueryResultHKT, Record<string, unknown>>,
  "select"
>;

type PrimaryWalletKeys = Pick<
  NewOrganizationWallet,
  | "email"
  | "walletAddress"
  | "solanaAddress"
  | "turnkeySubOrgId"
  | "turnkeyWalletId"
  | "turnkeyPrivateKeyId"
>;

type PrimaryWalletOwner = {
  organizationId: string;
  createdByUserId: string;
};

export type PrimaryWalletInsert = PrimaryWalletKeys & PrimaryWalletOwner;

type PrimaryWalletInserted = {
  inserted: true;
};

/** The org already had an active primary (a concurrent provision won). */
type PrimaryWalletExists = {
  inserted: false;
};

export type PrimaryWalletInsertResult =
  | PrimaryWalletInserted
  | PrimaryWalletExists;

export type WalletKeyHolderReassignment = {
  hadWallets: boolean;
  /** Distinct earlier key holders; a deleted one is null and left out. */
  previousKeyHolderIds: string[];
};
