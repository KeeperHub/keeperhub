import "server-only";
import { ethers } from "ethers";

/**
 * What a payload handed to a signer actually asks for.
 *
 * The signing check judges a transaction by its target, its selector and its
 * value. A caller that hands over an encoded blob instead of those fields is
 * asking for the same signature, so the blob has to be opened before the
 * question can be answered. Anything this cannot read stays absent, and an
 * absent fact satisfies a deny and never an allow, so an encoding nothing here
 * recognises is refused by a rule rather than waved through by one.
 */
export type SigningIntent = {
  /** The account the transaction spends from, when the payload names one. */
  from: string | null;
  to: string | null;
  value: bigint | null;
  data: string | null;
  chainId: number | null;
};

/** A payload shape and how to read an intent out of it. */
type IntentDecoder = {
  readonly name: string;
  decode(payload: unknown): SigningIntent | null;
};

const EMPTY: SigningIntent = {
  from: null,
  to: null,
  value: null,
  data: null,
  chainId: null,
};

function asString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function asBigInt(value: unknown): bigint | null {
  if (typeof value === "bigint") {
    return value;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return BigInt(Math.trunc(value));
  }
  if (typeof value === "string" && value.trim() !== "") {
    try {
      return BigInt(value);
    } catch {
      return null;
    }
  }
  return null;
}

function asChainId(value: unknown): number | null {
  const parsed = asBigInt(value);
  if (parsed === null) {
    return null;
  }
  const narrowed = Number(parsed);
  return Number.isSafeInteger(narrowed) ? narrowed : null;
}

const HEX_RE = /^0x[0-9a-fA-F]*$/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

function isHex(value: string): boolean {
  return HEX_RE.test(value);
}

/**
 * A transaction already in wire form.
 *
 * ethers parses the legacy and typed envelopes and recovers the sender from the
 * signature when there is one, which is the only way to learn whose account a
 * pre-signed blob spends from.
 */
const serializedTransaction: IntentDecoder = {
  name: "serialized-transaction",
  decode(payload) {
    const raw = asString(payload);
    if (!(raw && isHex(raw)) || raw.length <= 4) {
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
      // Not an envelope ethers knows, which includes Tempo's 0x76. Left to the
      // caller's own decoder rather than guessed at here.
      return null;
    }
  },
};

/** The same wire form, carried as base64 rather than hex. */
const base64Transaction: IntentDecoder = {
  name: "base64-transaction",
  decode(payload) {
    const raw = asString(payload);
    if (!raw || isHex(raw) || !BASE64_RE.test(raw) || raw.length < 8) {
      return null;
    }
    try {
      const bytes = Buffer.from(raw, "base64");
      if (bytes.length === 0) {
        return null;
      }
      return serializedTransaction.decode(`0x${bytes.toString("hex")}`);
    } catch {
      return null;
    }
  },
};

/**
 * EIP-712 typed data.
 *
 * A signature over typed data moves no value by itself, but what it authorises
 * does: an EIP-3009 authorization or an ERC-2612 permit names the holder, the
 * recipient and the amount in its message, and the contract that will honour it
 * is the domain's verifying contract. Those are the same facts a rule about a
 * transfer is written against, so they are read out rather than left absent.
 */
const typedData: IntentDecoder = {
  name: "eip712-typed-data",
  decode(payload) {
    if (!payload || typeof payload !== "object") {
      return null;
    }
    const record = payload as Record<string, unknown>;
    const domain = record.domain as Record<string, unknown> | undefined;
    const message = record.message as Record<string, unknown> | undefined;
    if (!(domain || message) || record.primaryType === undefined) {
      return null;
    }
    return {
      // EIP-3009 names it `from`, ERC-2612 names it `owner`.
      from: asString(message?.from) ?? asString(message?.owner),
      // The transfer's recipient, or the address a permit empowers.
      to:
        asString(message?.to) ??
        asString(message?.spender) ??
        asString(domain?.verifyingContract),
      value: asBigInt(message?.value),
      data: null,
      chainId: asChainId(domain?.chainId),
    };
  },
};

/** A transaction request already in field form. */
const transactionRequest: IntentDecoder = {
  name: "transaction-request",
  decode(payload) {
    if (!payload || typeof payload !== "object") {
      return null;
    }
    const record = payload as Record<string, unknown>;
    const to = asString(record.to);
    const data = asString(record.data) ?? asString(record.input);
    const from = asString(record.from);
    if (!(to || data || from)) {
      return null;
    }
    return {
      from,
      to,
      value: asBigInt(record.value),
      data,
      chainId: asChainId(record.chainId),
    };
  },
};

/**
 * Tried in order, most specific first. A field-form request is last because its
 * shape is the loosest and would otherwise claim payloads that carry a real
 * encoding.
 */
const DECODERS: readonly IntentDecoder[] = [
  serializedTransaction,
  base64Transaction,
  typedData,
  transactionRequest,
];

/**
 * Read a signing intent out of whatever the caller handed over.
 *
 * Returns null when no decoder recognises the payload. A caller that gets null
 * knows only that it cannot say what is being signed, which is the one answer
 * it must not treat as permission.
 */
export function decodeSigningIntent(payload: unknown): SigningIntent | null {
  for (const decoder of DECODERS) {
    const intent = decoder.decode(payload);
    if (intent && (intent.to || intent.data || intent.from)) {
      return intent;
    }
  }
  return null;
}

/** Which decoder claims a payload, for logs and for tests. */
export function decoderNameFor(payload: unknown): string | null {
  for (const decoder of DECODERS) {
    const intent = decoder.decode(payload);
    if (intent && (intent.to || intent.data || intent.from)) {
      return decoder.name;
    }
  }
  return null;
}

export const SIGNING_INTENT_UNKNOWN = EMPTY;
