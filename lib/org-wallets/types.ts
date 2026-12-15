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
  WALLET_ALERT_KIND,
  WALLET_ERROR,
  WALLET_SOURCE,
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

export type WalletSource = (typeof WALLET_SOURCE)[keyof typeof WALLET_SOURCE];

/** A workflow's wallet choice; no stored row reads as the primary, no fallback. */
export type WorkflowWalletSetting = {
  walletId: string;
  fallbackWalletId: string | null;
};

export type WorkflowWalletSave = WorkflowWalletSetting & {
  workflowId: string;
  organizationId: string;
  primaryWalletId: string;
  setByUserId: string;
};

/** The wallets a run signs with, fixed the first time one of its steps signs. */
export type RunWallets = {
  walletId: string;
  walletAddress: string;
  fallbackWalletId: string | null;
  fallbackWalletAddress: string | null;
  /** Chains on which the run moved to its fallback. */
  fallbackChainIds: number[];
};

type RunWalletsFound = {
  ok: true;
  wallets: RunWallets;
};

export type RunWalletsResult = RunWalletsFound | WalletRefused;

/** The wallet a step signs with, and why it was chosen. */
export type SigningWallet = {
  id: string;
  address: string;
  turnkeySubOrgId: string | null;
  isPrimary: boolean;
  source: WalletSource;
  /** The run's fallback, set on the workflow's own wallet only. */
  fallbackWalletId?: string | null;
};

type SigningWalletFound = {
  ok: true;
  wallet: SigningWallet;
};

export type SigningWalletResult = SigningWalletFound | WalletRefused;

/** One workflow on the assignments overview. */
export type WorkflowWalletAssignment = {
  workflowId: string;
  name: string;
  projectId: string | null;
  enabled: boolean;
  /** When ops deactivated it through the admin API (ISO), or null. */
  deactivatedAt: string | null;
  /** The trigger node's saved type, e.g. "Schedule"; null when it has none. */
  triggerType: string | null;
  walletId: string;
  fallbackWalletId: string | null;
  /** The wallet its latest signing run started on, if any. */
  lastRunWalletId: string | null;
  /** Whether that run moved to its fallback on any chain. */
  lastRunUsedFallback: boolean;
  /** The chains where that run moved to its fallback. */
  lastRunFallbackChainIds: number[];
};

/** The gas settings a step sends with, so the check asks what the send will. */
export type SpendGasSettings = {
  multiplierOverride?: number;
  gasLimitOverride?: bigint;
  priorityFeeOverride?: bigint;
  maxFeeOverride?: bigint;
  /** Send as Bundle: tips rise over these blocks, raising the fee cap; Send
   * ahead can put them up to `aheadBlocks` further out. */
  bundle?: { blocks: number; tipIncreasePercent: number; aheadBlocks?: number };
};

/** What one send needs from the wallet that signs it. */
export type SpendNeed = {
  to: string;
  data: string;
  /** Call data as sent from `holder`, when an argument names the sender. */
  dataFor?: (holder: string) => string;
  valueWei: bigint;
  /** Also paid from the native balance, but not sent as value (Arc's USDC). */
  mirroredWei?: bigint;
  /** The token the step sends; `shown` turns raw units into the step's units. */
  token:
    | (TokenSpend & {
        symbol: string;
        decimals: number;
        shown?: (raw: bigint) => bigint;
      })
    | null;
  /** False when a sponsor pays gas, so only the value counts. */
  gasPaidByWallet: boolean;
  gas?: SpendGasSettings;
};

/** An amount of one asset the wallet was seen to hold. */
export type CoveredAmount = {
  assetKey: string;
  amount: bigint;
};

type CoverKnown = {
  state: "covered";
  covered: CoveredAmount[];
};

type CoverUnknown = {
  state: "unknown";
};

export type ShortfallFound = {
  state: "short";
  asset: SpendAsset;
  assetKey: string;
  neededWei: bigint;
  balanceWei: bigint;
};

export type SpendCover = CoverKnown | CoverUnknown | ShortfallFound;

/** A move to the fallback, for the shortfall record and its alert. */
export type ShortfallRecord = {
  organizationId: string;
  walletId: string;
  fallbackWalletId: string;
  chainId: number;
  workflowId: string | null;
  shortfall: ShortfallFound;
  symbol: string;
  decimals: number;
};

export type WalletAlertKind =
  (typeof WALLET_ALERT_KIND)[keyof typeof WALLET_ALERT_KIND];
