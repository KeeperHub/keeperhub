import { SigningIntentDecoderName } from "../constants";
import { SigningIntentDecoder } from "../decoder";
import type { SigningIntent } from "../types";
import type { SerializedTransactionDecoder } from "./serialized-transaction.decoder";

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** The same wire form, carried as base64 rather than hex. */
export class Base64TransactionDecoder extends SigningIntentDecoder {
  readonly name = SigningIntentDecoderName.BASE64_TRANSACTION;

  private readonly serialized: SerializedTransactionDecoder;

  constructor(serialized: SerializedTransactionDecoder) {
    super();
    this.serialized = serialized;
  }

  protected read(payload: unknown): SigningIntent | null {
    const raw = this.text(payload);
    if (!raw || raw.length < 8 || raw.length % 4 !== 0 || !BASE64.test(raw)) {
      return null;
    }

    const bytes = Buffer.from(raw, "base64");
    // Buffer.from drops anything it cannot read, so only a clean round trip
    // proves the input was base64 rather than something that merely looked it.
    if (bytes.length === 0 || bytes.toString("base64") !== raw) {
      return null;
    }

    return this.serialized.decode(`0x${bytes.toString("hex")}`);
  }
}
