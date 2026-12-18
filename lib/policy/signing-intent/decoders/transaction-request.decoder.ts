import { SigningIntentDecoderName } from "../constants";
import { SigningIntentDecoder } from "../decoder";
import type { SigningIntent } from "../types";

/** A transaction request already in field form. */
export class TransactionRequestDecoder extends SigningIntentDecoder {
  readonly name = SigningIntentDecoderName.TRANSACTION_REQUEST;

  protected read(payload: unknown): SigningIntent | null {
    const record = this.record(payload);
    if (!record) {
      return null;
    }

    const data = this.text(record.data) ?? this.text(record.input);
    return {
      from: this.address(record.from),
      to: this.address(record.to),
      value: this.integer(record.value),
      data: data && this.isHex(data) ? data : null,
      chainId: this.chainId(record.chainId),
    };
  }
}
