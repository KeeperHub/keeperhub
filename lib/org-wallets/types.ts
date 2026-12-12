import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import type { Interface } from "ethers";
import type {
  NewOrganizationWallet,
  WalletCreationRequest,
  walletCreationRequests,
} from "@/lib/db/schema";
import type { RevertKind } from "@/lib/web3/decode-revert-error";
import type {
  ADD_WALLET_STATE,
  REQUEST_START,
  SPEND_ASSET,
  SPEND_REFUSAL,
  WALLET_ERROR,
} from "./constants";

type SpendAsset = (typeof SPEND_ASSET)[keyof typeof SPEND_ASSET];
export type AddWalletState =
  (typeof ADD_WALLET_STATE)[keyof typeof ADD_WALLET_STATE];
export type WalletErrorCode = (typeof WALLET_ERROR)[keyof typeof WALLET_ERROR];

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

/** What the Wallets page shows about adding a wallet. */
export type AddWalletStatus = {
  state: AddWalletState;
  /** MAX_ORG_EVM_WALLETS, the primary included. */
  cap: number;
  /** Active EVM wallets, the primary included. */
  count: number;
  /** Why adding is not offered, to show; null for hidden and available. */
  reason: string | null;
};

type WalletAllowed = {
  ok: true;
};

export type WalletRefused = {
  ok: false;
  code: WalletErrorCode;
  message: string;
  /** Set when the request was saved but its code email did not go out. */
  requestId?: string;
  /** Set when the request already added this wallet. */
  walletId?: string;
};

export type WalletPolicyCheck = WalletAllowed | WalletRefused;

type CleanValue = {
  ok: true;
  value: string;
};

export type CleanedInput = CleanValue | WalletRefused;

/** One active EVM wallet as members see it. */
export type OrgWalletSummary = {
  id: string;
  label: string;
  address: string;
  isPrimary: boolean;
  emailMasked: string;
  /** The full recovery email, for owners only; null for other members. */
  email: string | null;
  /** Only the primary signs and withdraws for now. */
  canSend: boolean;
  createdAt: Date;
};

type WalletLabel = {
  label: string;
};

export type SecondaryWalletInsert = PrimaryWalletKeys &
  PrimaryWalletOwner &
  WalletLabel;

type CreationRequestStarted = {
  ok: true;
  requestId: string;
  codeExpiresAt: Date;
  resendsLeft: number;
};

/** Options of a label check. */
export type LabelCheckOptions = {
  /** The wallet being renamed, whose own label does not clash. */
  exceptWalletId?: string;
  /** Only the primary wallet may be labelled "Primary". */
  isPrimary?: boolean;
  client?: WalletDb;
};

export type CreationRequestResult = CreationRequestStarted | WalletRefused;

type WalletAdded = {
  ok: true;
  wallet: OrgWalletSummary;
  /** Kept in the audit log, so the key can be found if the org is deleted. */
  subOrgId: string;
};

export type WalletAddResult = WalletAdded | WalletRefused;

type CodeResent = {
  ok: true;
  codeExpiresAt: Date;
  resendsLeft: number;
};

export type ResendResult = CodeResent | WalletRefused;

/** A renamed wallet's label before the rename. */
/** A creation request still open for its owner. */
export type OpenRequest = { ok: true; request: WalletCreationRequest };

/** What an email code is bound to, so it works for one request only. */
export type CodeBinding = {
  organizationId: string;
  ownerUserId: string;
  email: string;
  requestId: string;
};

export type NewCreationRequest = Pick<
  typeof walletCreationRequests.$inferInsert,
  | "id"
  | "organizationId"
  | "ownerUserId"
  | "label"
  | "email"
  | "emailCodeHash"
  | "codeExpiresAt"
  | "expiresAt"
>;

export type RequestStartResult =
  | {
      outcome: typeof REQUEST_START.STARTED;
      abandonedAfterFailure: string[];
    }
  | { outcome: typeof REQUEST_START.LIMIT }
  | { outcome: typeof REQUEST_START.PENDING };

/** Active wallets across all orgs, for the wallet.total metric. */
export type ActiveWalletCounts = { primary: number; added: number };

export type RenamedWalletRow = {
  previous: string;
};

type WalletRenamed = RenamedWalletRow & {
  ok: true;
  label: string;
};

export type RenameResult = WalletRenamed | WalletRefused;

/** The owner adding a wallet, and how the code email names them. */
export type OwnerContext = {
  organizationId: string;
  organizationName: string;
  ownerUserId: string;
  ownerLabel: string;
};
