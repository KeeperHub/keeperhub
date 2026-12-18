export type SigningContext = {
  organizationId: string;
  chainId: number;
};

/** The fields a signing request carries that a rule can be written about. */
export type SignableTransaction = {
  to?: string | null;
  data?: string | null;
  value?: bigint | null;
  /** The spending account, when the request names one. */
  from?: string | null;
};

/** One call, whether it is the transaction itself or one it forwards. */
export type SignableCall = {
  to: string;
  selector: string;
  valueWei: string;
};

export type SolanaSigner = {
  signTransaction(unsignedBytes: Uint8Array): Promise<Uint8Array>;
};
