/**
 * What a payload handed to a signer actually asks for.
 *
 * A field nothing could establish stays null. An absent fact satisfies a deny
 * and never an allow, so an unreadable field refuses rather than passes.
 */
export type SigningIntent = {
  /** The account the transaction spends from, when the payload names one. */
  from: string | null;
  to: string | null;
  value: bigint | null;
  data: string | null;
  chainId: number | null;
};
