import { clsx, type ClassValue } from 'clsx';
import { extendTailwindMerge } from 'tailwind-merge';
import { scrubSignedTransactions } from './rpc/scrub-signed-transactions';

// hub-focus-ring (app/globals.css) sets the ring and outline, so it replaces
// a primitive's own ring classes such as Button's ring-[3px] ring-ring/50.
const twMerge = extendTailwindMerge<'hub-focus-ring'>({
  extend: {
    classGroups: { 'hub-focus-ring': ['hub-focus-ring'] },
    conflictingClassGroups: {
      'hub-focus-ring': [
        'ring-w',
        'ring-color',
        'ring-offset-w',
        'outline-style',
        'outline-w',
        'outline-color',
      ],
    },
  },
});

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

// Node reports a failed multi-address connect as an AggregateError with an
// empty message and one error per address tried.
function describeCause(cause: Error): string {
  if (cause.message === "" && cause instanceof AggregateError) {
    return cause.errors.map((inner) => getErrorMessage(inner)).join("; ");
  }
  return cause.message;
}

/**
 * Extract a meaningful error message from various error types.
 * Handles Error instances, objects with message/error properties, strings,
 * and nested error structures common in AI SDKs.
 * Note: This is synchronous - use getErrorMessageAsync for Promise errors.
 * Signed raw transactions (copied into send errors by ethers/viem) are removed.
 */
export function getErrorMessage(error: unknown): string {
  return scrubSignedTransactions(readErrorMessage(error));
}

function readErrorMessage(error: unknown): string {
  // Handle null/undefined
  if (error === null || error === undefined) {
    return "Unknown error";
  }

  // Handle Error instances (and their subclasses)
  if (error instanceof Error) {
    // Some errors have a cause property with more details
    if (error.cause && error.cause instanceof Error) {
      return `${error.message}: ${describeCause(error.cause)}`;
    }
    return error.message;
  }

  // Handle strings
  if (typeof error === "string") {
    return error;
  }

  // Handle objects
  if (typeof error === "object") {
    const obj = error as Record<string, unknown>;

    // Check for common error message properties
    if (typeof obj.message === "string" && obj.message) {
      return obj.message;
    }

    // AI SDK often wraps errors in responseBody or data
    if (obj.responseBody && typeof obj.responseBody === "object") {
      const body = obj.responseBody as Record<string, unknown>;
      if (typeof body.error === "string") {
        return body.error;
      }
      if (
        body.error &&
        typeof body.error === "object" &&
        typeof (body.error as Record<string, unknown>).message === "string"
      ) {
        return (body.error as Record<string, unknown>).message as string;
      }
    }

    // Check for nested error property
    if (typeof obj.error === "string" && obj.error) {
      return obj.error;
    }
    if (obj.error && typeof obj.error === "object") {
      const nestedError = obj.error as Record<string, unknown>;
      if (typeof nestedError.message === "string") {
        return nestedError.message;
      }
    }

    // Check for data.error pattern (common in API responses)
    if (obj.data && typeof obj.data === "object") {
      const data = obj.data as Record<string, unknown>;
      if (typeof data.error === "string") {
        return data.error;
      }
      if (typeof data.message === "string") {
        return data.message;
      }
    }

    // Check for reason property (common in some error types)
    if (typeof obj.reason === "string" && obj.reason) {
      return obj.reason;
    }

    // Check for statusText (HTTP errors)
    if (typeof obj.statusText === "string" && obj.statusText) {
      const status = typeof obj.status === "number" ? ` (${obj.status})` : "";
      return `${obj.statusText}${status}`;
    }

    // Try to stringify the error object (but avoid [object Object])
    try {
      const stringified = JSON.stringify(error, null, 0);
      if (stringified && stringified !== "{}" && stringified.length < 500) {
        return stringified;
      }
    } catch {
      // Ignore stringify errors
    }

    // Last resort: use Object.prototype.toString
    const toString = Object.prototype.toString.call(error);
    if (toString !== "[object Object]") {
      return toString;
    }
  }

  return "Unknown error";
}

/**
 * Resolve a default-on boolean config flag. Only an explicit `false` - the
 * boolean, or the "false" string the visual editor may persist - turns it
 * off; anything else, an absent value included, reads as on. Every toggle
 * that ships default-on resolves through here so they all read a stored
 * value the same way.
 */
export function resolveDefaultOnFlag(value: unknown): boolean {
  return value !== false && value !== "false";
}

export function isBoolLiteral(value: unknown): boolean {
  return (
    value === true || value === false || value === "true" || value === "false"
  );
}

/** A toggle left unset, which takes its default: undefined, null or "". */
function isUnsetToggle(value: unknown): boolean {
  return value === undefined || value === null || value === "";
}

/** What an on/off toggle may hold: a boolean literal, or unset for its default. */
export function isToggleValue(value: unknown): boolean {
  return isUnsetToggle(value) || isBoolLiteral(value);
}

/**
 * Read a plain on/off switch: unset takes its declared default, which is off
 * when none is declared. The editor, the step and the MCP pin schema read a
 * switch through this; save accepts what isToggleValue accepts, built on the
 * same checks. Undefined for any other value.
 */
export function resolveSwitch(
  value: unknown,
  defaultValue: unknown
): boolean | undefined {
  const raw = isUnsetToggle(value) ? (defaultValue ?? false) : value;
  return isBoolLiteral(raw) ? raw === true || raw === "true" : undefined;
}

/**
 * Why a switch refuses a value resolveSwitch cannot read, worded the same at
 * save and at run. "True" or " true" is also told what to change.
 */
export function switchRefusal(name: string, value: unknown): string {
  const text = typeof value === "string" ? value : "";
  const trimmed = text.trim();
  const word = trimmed.toLowerCase();
  if (word !== "true" && word !== "false") {
    return `${name} must be true or false.`;
  }
  const hints: string[] = [];
  if (text !== trimmed) {
    hints.push("with no spaces around it");
  }
  if (trimmed !== word) {
    hints.push("in lowercase");
  }
  return hints.length > 0
    ? `${name} must be true or false, ${hints.join(" and ")}.`
    : `${name} must be true or false.`;
}

/**
 * Resolve a "fail workflow on error" config flag. Defaults to true (a failure
 * fails the step); only an explicit `false` (boolean or the "false" string
 * the visual editor may persist) opts into soft-fail. Shared by any step that
 * offers this toggle (HTTP Request, Write Contract) so the default-on
 * semantics stay identical everywhere it appears.
 */
export function resolveFailOnError(failOnError: unknown): boolean {
  return resolveDefaultOnFlag(failOnError);
}

/**
 * Async version that handles Promise errors by awaiting them first.
 * Use this in catch blocks where the error might be a Promise.
 */
export async function getErrorMessageAsync(error: unknown): Promise<string> {
  // If error is a Promise, await it to get the actual error
  if (error instanceof Promise) {
    try {
      const resolvedValue = await error;
      // The promise resolved - check if it contains error info
      return getErrorMessage(resolvedValue);
    } catch (rejectedError) {
      return getErrorMessage(rejectedError);
    }
  }

  // Check if it's a thenable (Promise-like)
  if (
    error &&
    typeof error === "object" &&
    "then" in error &&
    typeof (error as { then: unknown }).then === "function"
  ) {
    try {
      const resolvedValue = await (error as Promise<unknown>);
      // The promise resolved - check if it contains error info
      return getErrorMessage(resolvedValue);
    } catch (rejectedError) {
      return getErrorMessage(rejectedError);
    }
  }

  return getErrorMessage(error);
}
/**
 * Deserialize a value from { value: string, type: string } format back to appropriate type
 * - uint* and int* types → BigInt
 * - bool → boolean
 * - string/address/bytes → string
 * - arrays → recursively deserialize each element
 * - tuples → recursively deserialize each field
 */
export function deserializeArg(
  serialized: { value: unknown; type: string } | unknown
): unknown {
  // If not a serialized object, return as-is
  if (
    !serialized ||
    typeof serialized !== "object" ||
    !("value" in serialized) ||
    !("type" in serialized)
  ) {
    return serialized;
  }

  const { value, type } = serialized as { value: unknown; type: string };

  // Handle arrays (e.g., uint256[], address[], tuple[])
  if (type.endsWith("[]")) {
    if (Array.isArray(value)) {
      const baseType = type.slice(0, -2);
      return value.map((item) => {
        // If item is already deserialized, return as-is
        // Otherwise, treat as serialized object
        if (
          item &&
          typeof item === "object" &&
          "value" in item &&
          "type" in item
        ) {
          return deserializeArg(item);
        }
        // For array of primitives, deserialize based on base type
        return deserializePrimitive(item as string, baseType);
      });
    }
    return value;
  }

  // Handle fixed-size arrays (e.g., uint256[5])
  const fixedArrayMatch = type.match(/^(.+)\[(\d+)\]$/);
  if (fixedArrayMatch) {
    if (Array.isArray(value)) {
      const baseType = fixedArrayMatch[1];
      return value.map((item) => {
        if (
          item &&
          typeof item === "object" &&
          "value" in item &&
          "type" in item
        ) {
          return deserializeArg(item);
        }
        return deserializePrimitive(item as string, baseType);
      });
    }
    return value;
  }

  // Handle tuples/structs
  if (type === "tuple" && value && typeof value === "object") {
    const deserialized: Record<string, unknown> = {};
    for (const [key, fieldValue] of Object.entries(value)) {
      deserialized[key] = deserializeArg(fieldValue);
    }
    return deserialized;
  }

  // Handle nested tuples in arrays (e.g., tuple[])
  if (type.startsWith("tuple") && value && typeof value === "object") {
    return deserializeArg({ value, type: "tuple" });
  }

  // Handle primitive types
  return deserializePrimitive(value as string, type);
}

/**
 * Deserialize a primitive value based on its type
 */
export function deserializePrimitive(value: unknown, type: string): unknown {
  // Upstream event workers sometimes send the literal strings "undefined" /
  // "null" / "" when a log field is missing (e.g. logIndex on pending blocks).
  // Returning null here instead of letting the bad string fall through prevents
  // a poisoned non-numeric value from reaching condition expressions and
  // templates downstream, where it surfaces as an opaque BigInt error or a
  // silent comparison miss. Applies to every type branch because a missing
  // address/bool/etc. is still missing, not the literal word.
  if (value === undefined || value === null) {
    return null;
  }
  if (value === "undefined" || value === "null" || value === "") {
    return null;
  }

  // uint* and int* types → BigInt
  if (type.includes("uint") || type.includes("int")) {
    try {
      return BigInt(value as string | number | bigint | boolean);
    } catch {
      // Unparseable numeric (e.g. "NaN", "not-a-number") -- return null rather
      // than the original string so downstream comparisons fail loudly instead
      // of silently mis-matching against a non-numeric.
      return null;
    }
  }

  // bool → boolean
  if (type === "bool") {
    return value === "true";
  }

  // string, address, bytes* → string (keep as-is)
  if (type === "string" || type === "address" || type.startsWith("bytes")) {
    return value;
  }

  // Unknown type, return as string
  return value;
}

/**
 * Recursively deserialize event trigger data
 * Converts { value: string, type: string } objects back to appropriate types
 */
export function deserializeEventTriggerData(
  data: Record<string, unknown>
): Record<string, unknown> {
  const deserialized: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(data)) {
    if (key === "args" && value && typeof value === "object") {
      // Deserialize args object recursively
      const argsDeserialized: Record<string, unknown> = {};
      for (const [argKey, argValue] of Object.entries(
        value as Record<string, unknown>
      )) {
        argsDeserialized[argKey] = deserializeArg(argValue);
      }
      deserialized[key] = argsDeserialized;
    } else if (
      ["blockNumber", "logIndex", "transactionIndex"].includes(key) &&
      value &&
      typeof value === "object" &&
      "value" in value &&
      "type" in value
    ) {
      // Deserialize numeric fields
      deserialized[key] = deserializeArg(value);
    } else {
      // Keep other fields as-is (eventName, transactionHash, blockHash, address, etc.)
      deserialized[key] = value;
    }
  }

  console.log(
    "[Deserialize] Input data keys:",
    Object.keys(data),
    "Output keys:",
    Object.keys(deserialized),
    "Has args:",
    "args" in deserialized,
    "Args keys:",
    deserialized.args && typeof deserialized.args === "object"
      ? Object.keys(deserialized.args as Record<string, unknown>)
      : "no args"
  );

  return deserialized;
}

/**
 * Turn a workflow's raw trigger input into trigger data. On-chain triggers
 * (Event, Tempo Transfer and Function Call) arrive with each ABI field as a { value, type }
 * wrapper, so they run through deserializeEventTriggerData to become real scalars
 * (BigInt/boolean/etc.); conditions and downstream templates then compare against
 * the value, not the wrapper object. Every other trigger type (Manual, Schedule,
 * Webhook, Block, ...) has no such wrappers and passes through untouched.
 */
const MEMO_BYTES32 = /^0x[0-9a-fA-F]{64}$/;
const MEMO_TRAILING_ZEROS = /(?:00)+$/;
const MEMO_HEX_PAIRS = /.{2}/g;

/**
 * Decode a bytes32 memo to its UTF-8 text when it holds a printable string (an
 * invoice / pay-run ref right-padded by encodeBytes32String), else null. A raw
 * 32-byte hash memo is not printable text, so it returns null rather than
 * surfacing as garbage. The canonical hex stays on args.memo; this is the
 * human-readable companion.
 */
export function decodeMemoText(memo: unknown): string | null {
  if (typeof memo !== "string" || !MEMO_BYTES32.test(memo)) {
    return null;
  }
  const hex = memo.slice(2).replace(MEMO_TRAILING_ZEROS, "");
  const pairs = hex.match(MEMO_HEX_PAIRS);
  if (!pairs) {
    return null;
  }
  const bytes = Uint8Array.from(pairs.map((b) => Number.parseInt(b, 16)));
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || code > 0x7e) {
      return null;
    }
  }
  return text.length > 0 ? text : null;
}

// The Transfer trigger's bytes32 memo usually encodes an invoice ref, so expose
// the decoded text as args.memoText next to the canonical hex args.memo.
function attachDecodedMemo(data: Record<string, unknown>): void {
  const args = data.args;
  if (args && typeof args === "object" && !Array.isArray(args)) {
    (args as Record<string, unknown>).memoText = decodeMemoText(
      (args as Record<string, unknown>).memo
    );
  }
}

export function deserializeTriggerInput(
  triggerType: string | undefined,
  triggerInput: Record<string, unknown>
): Record<string, unknown> {
  if (triggerType === "Event" || triggerType === "Transfer") {
    const deserialized = deserializeEventTriggerData(triggerInput);
    if (triggerType === "Transfer") {
      attachDecodedMemo(deserialized);
    }
    return deserialized;
  }
  if (triggerType === "Function Call") {
    const deserialized = deserializeEventTriggerData(triggerInput);
    if (Array.isArray(deserialized.matches)) {
      deserialized.matches = deserialized.matches.map((match: unknown) =>
        match && typeof match === "object"
          ? deserializeEventTriggerData(match as Record<string, unknown>)
          : match
      );
    }
    return deserialized;
  }
  return triggerInput;
}

/**
 * A copy of the set with the value added, or taken out if it was there. For
 * multi-pick filters and toggled groups; the set it is given is not changed.
 */
export function toggleInSet<T>(set: ReadonlySet<T>, value: T): Set<T> {
  const next = new Set(set);
  if (next.has(value)) {
    next.delete(value);
  } else {
    next.add(value);
  }
  return next;
}
