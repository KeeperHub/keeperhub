import { ethers } from "ethers";
import { SigningIntentDecoderName } from "../constants";
import { SigningIntentDecoder } from "../decoder";
import type { SigningIntent } from "../types";

/**
 * A transaction already in wire form.
 *
 * ethers recovers the sender from the signature, which is the only way to learn
 * whose account a pre-signed blob spends from.
 */
export class SerializedTransactionDecoder extends SigningIntentDecoder {
  readonly name = SigningIntentDecoderName.SERIALIZED_TRANSACTION;

  protected read(payload: unknown): SigningIntent | null {
    const raw = this.text(payload);
    if (!(raw && this.isHex(raw)) || raw.length <= 4) {
      return null;
    }

    try {
      const parsed = ethers.Transaction.from(raw);
      return {
        from: parsed.from ?? null,
        to: parsed.to ?? null,
        value: parsed.value,
        data: parsed.data ?? null,
        chainId: parsed.chainId === null ? null : Number(parsed.chainId),
      };
    } catch {
      // Not an envelope ethers knows, Tempo's 0x76 among them.
      return null;
    }
  }
}
