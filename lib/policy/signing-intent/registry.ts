import type { SigningIntentDecoderName } from "./constants";
import type { SigningIntentDecoder } from "./decoder";
import { Base64TransactionDecoder } from "./decoders/base64-transaction.decoder";
import { SerializedTransactionDecoder } from "./decoders/serialized-transaction.decoder";
import { TransactionRequestDecoder } from "./decoders/transaction-request.decoder";
import { TypedDataDecoder } from "./decoders/typed-data.decoder";
import type { SigningIntent } from "./types";

const serialized = new SerializedTransactionDecoder();

/**
 * Tried in order, most specific first. The field-form request is last because
 * its shape is the loosest and would otherwise claim payloads that carry a real
 * encoding.
 */
const DECODERS: readonly SigningIntentDecoder[] = [
  serialized,
  new Base64TransactionDecoder(serialized),
  new TypedDataDecoder(),
  new TransactionRequestDecoder(),
];

type Claim = {
  decoder: SigningIntentDecoder;
  intent: SigningIntent;
};

function claim(payload: unknown): Claim | null {
  for (const decoder of DECODERS) {
    const intent = decoder.decode(payload);
    if (intent) {
      return { decoder, intent };
    }
  }
  return null;
}

/**
 * Read a signing intent out of whatever the caller handed over.
 *
 * Null means no decoder recognised the payload, which is the one answer a
 * caller must not treat as permission.
 */
export function decodeSigningIntent(payload: unknown): SigningIntent | null {
  return claim(payload)?.intent ?? null;
}

/** Which decoder claims a payload, for logs and for tests. */
export function decoderNameFor(
  payload: unknown
): SigningIntentDecoderName | null {
  return claim(payload)?.decoder.name ?? null;
}
