import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import type { Interface } from "ethers";
import type { NewOrganizationWallet } from "@/lib/db/schema";
import type { RevertKind } from "@/lib/web3/decode-revert-error";
import type { SPEND_ASSET, SPEND_REFUSAL } from "./constants";

type SpendAsset = (typeof SPEND_ASSET)[keyof typeof SPEND_ASSET];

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

/** A token amount a send moves out of the wallet, in raw units. */
export type TokenSpend = {
  address: string;
  amount: bigint;
};

/** One sponsored EVM send from an org wallet, as it would be signed. */
export type SponsoredSpend = {
  chainId: number;
  from: string;
  to: string;
  data: string;
  valueWei: bigint;
  token: TokenSpend | null;
};

type SpendCheckPassed = {
  ok: true;
};

/** The node says the call reverts; `error` is its answer, for decoding. */
type SpendReverted = {
  ok: false;
  code: typeof SPEND_REFUSAL.SIMULATION_REVERTED;
  error: unknown;
};

type SpendShort = {
  ok: false;
  code: typeof SPEND_REFUSAL.INSUFFICIENT_BALANCE;
  asset: SpendAsset;
  balance: bigint;
  required: bigint;
};

export type SpendCheck = SpendCheckPassed | SpendReverted | SpendShort;

/** How a step words a refused send, as its own direct path would. */
export type SpendRefusalContext = {
  /** The step, for the refusal's log line. */
  actionName: string;
  revertPrefix: string;
  /** The contract's own ABI: decodes the revert and decides `rejection`. */
  contractInterface: Interface | undefined;
  /** Adds caller-supplied errors for the wording only, as the direct path does. */
  wordingInterface?: Interface;
  token: TokenDisplay | null;
};

type TokenDisplay = {
  symbol: string;
  /** Formats a raw amount in the token's display units. */
  format: (raw: bigint) => string;
  /** The amount as the author typed it. */
  typedAmount: string;
};

export type SpendRefusalReport = {
  error: string;
  rejection: RevertKind | undefined;
};

/** A refused sponsored send, as the step returns it: nothing was sent. */
export type SponsoredRefusal = {
  success: false;
  error: string;
  rejection?: RevertKind;
  broadcastAttempted: false;
};
