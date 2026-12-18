/** Which decoder read a payload. Named so a change lands in one place. */
export const SigningIntentDecoderName = {
  SERIALIZED_TRANSACTION: "serialized-transaction",
  BASE64_TRANSACTION: "base64-transaction",
  TYPED_DATA: "eip712-typed-data",
  TRANSACTION_REQUEST: "transaction-request",
} as const;

export type SigningIntentDecoderName =
  (typeof SigningIntentDecoderName)[keyof typeof SigningIntentDecoderName];
