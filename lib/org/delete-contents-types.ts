/** What the check before a delete finds; shared by the server and the window. */

export type MoneyItem = {
  /**
   * blocks: must go first. confirm: no known price. unreadable: ask later.
   * accepted: too little to be worth moving.
   */
  verdict: "blocks" | "confirm" | "unreadable" | "accepted";
  chainId: number;
  network: string;
  /** KeeperHub cannot withdraw there: its network is switched off. */
  switchedOff?: boolean;
  place: "wallet" | "inactive-wallet" | "safe";
  address: string;
  /** A Safe that must be deployed first. */
  undeployed?: boolean;
  /** Absent for the network's own coin. */
  tokenAddress?: string;
  symbol: string;
  amount: string;
  /** The same amount in the smallest unit. */
  raw: string;
  usd?: number;
};

export type DeleteContents = {
  /** In the order to empty it: Safes, tokens, then the coin for the fees. */
  money: MoneyItem[];
  /** Small rests that may stay behind. */
  leftovers: MoneyItem[];
  /** Networks where something could not be read. */
  unreadableNetworks: string[];
  /** Switched-off networks without a sign of use. Shown only, never block. */
  switchedOffNetworks: string[];
  /** Networks where the organization added more tokens than are read. */
  tooManyTokens: string[];
  /**
   * The main wallet needs this much more to pay for the withdrawals; null when
   * the fee could not be read.
   */
  feesNeeded: { network: string; symbol: string; amount: string | null }[];
  payments: {
    kind: "transaction" | "held" | "payg";
    network: string;
    hash?: string;
    sentAt?: string;
  }[];
  plan: {
    state: "none" | "live" | "unpaid" | "ending";
    periodEnd: string | null;
    chargesUsageLater: boolean;
    unreadable: boolean;
  };
  invoices: {
    id: string;
    amountDue: number;
    currency: string;
    url: string | null;
  }[];
  debtForSupport: boolean;
  /** What KeeperHub owes, in USDC; null when nothing. Does not block. */
  owedUsdc: string | null;
};
