import type { SigningIntentDecoderName } from "./constants";
import type { SigningIntent } from "./types";

const HEX = /^0x[0-9a-fA-F]*$/;
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/**
 * One payload shape and how to read an intent out of it.
 *
 * Subclasses implement `read`. `decode` is the template around it: a decoder
 * claims a payload only when it found something to judge, which keeps that rule
 * in one place rather than at each call site that asks a decoder anything.
 */
export abstract class SigningIntentDecoder {
  abstract readonly name: SigningIntentDecoderName;

  protected abstract read(payload: unknown): SigningIntent | null;

  decode(payload: unknown): SigningIntent | null {
    const intent = this.read(payload);
    if (!intent) {
      return null;
    }
    return (intent.to ?? intent.data ?? intent.from) ? intent : null;
  }

  protected text(value: unknown): string | null {
    return typeof value === "string" && value.length > 0 ? value : null;
  }

  /** An EVM address, or null. Junk is left absent rather than passed on. */
  protected address(value: unknown): string | null {
    const text = this.text(value);
    return text && EVM_ADDRESS.test(text) ? text : null;
  }

  protected integer(value: unknown): bigint | null {
    if (typeof value === "bigint") {
      return value;
    }
    if (typeof value === "number" && Number.isFinite(value)) {
      return BigInt(Math.trunc(value));
    }
    const text = this.text(value);
    if (!text) {
      return null;
    }
    try {
      return BigInt(text.trim());
    } catch {
      return null;
    }
  }

  protected chainId(value: unknown): number | null {
    const parsed = this.integer(value);
    if (parsed === null) {
      return null;
    }
    const narrowed = Number(parsed);
    return Number.isSafeInteger(narrowed) && narrowed > 0 ? narrowed : null;
  }

  /** Hex carrying whole bytes. An odd digit count is not a byte string. */
  protected isHex(value: string): boolean {
    return HEX.test(value) && value.length % 2 === 0;
  }

  protected record(payload: unknown): Record<string, unknown> | null {
    return payload && typeof payload === "object" && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : null;
  }
}
