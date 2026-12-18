import { SigningIntentDecoderName } from "../constants";
import { SigningIntentDecoder } from "../decoder";
import type { SigningIntent } from "../types";

/**
 * EIP-712 typed data.
 *
 * A signature over typed data moves no value itself, but what it authorises
 * does: an EIP-3009 authorization or an ERC-2612 permit names the holder, the
 * recipient and the amount, and the contract that will honour it is the
 * domain's verifying contract.
 */
export class TypedDataDecoder extends SigningIntentDecoder {
  readonly name = SigningIntentDecoderName.TYPED_DATA;

  protected read(payload: unknown): SigningIntent | null {
    const record = this.record(payload);
    if (!record || record.primaryType === undefined) {
      return null;
    }

    const domain = this.record(record.domain);
    const message = this.record(record.message);
    if (!(domain || message)) {
      return null;
    }

    return {
      // EIP-3009 names it `from`, ERC-2612 names it `owner`.
      from: this.address(message?.from) ?? this.address(message?.owner),
      // The transfer's recipient, or the address a permit empowers.
      to:
        this.address(message?.to) ??
        this.address(message?.spender) ??
        this.address(domain?.verifyingContract),
      value: this.integer(message?.value),
      data: null,
      chainId: this.chainId(domain?.chainId),
    };
  }
}
