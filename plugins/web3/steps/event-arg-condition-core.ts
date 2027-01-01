import { ethers } from "ethers";

/**
 * Conditions on decoded event arguments, checked on each event as it is
 * read, so only matching events are kept and count toward the output limit.
 * Unlike the indexed-argument filter they work on any scalar parameter,
 * indexed or not, because they run on the decoded log rather than at the RPC.
 *
 * Every failure here is a configuration error, raised before any RPC call.
 */

export const MAX_ARG_CONDITIONS = 10;

const NUMERIC_OPS = ["==", "!=", ">", ">=", "<", "<="] as const;
const EQUALITY_OPS = ["==", "!="] as const;

type ConditionOp = (typeof NUMERIC_OPS)[number];

export type EventArgPredicate = (args: Record<string, unknown>) => boolean;

export type ArgConditionResult =
  | { success: true; keep: EventArgPredicate | null; applied: string[] }
  | { success: false; error: string };

type CompiledCondition = (args: Record<string, unknown>) => boolean;

const INTEGER_TYPE = /^u?int(\d+)?$/;
const FIXED_BYTES_TYPE = /^bytes([1-9]|[12]\d|3[012])$/;
const INTEGER_VALUE = /^-?\d+$/;

function fail(message: string): ArgConditionResult {
  return { success: false, error: `Keep Events Where: ${message}` };
}

function readConditions(raw: unknown): unknown[] | null | string {
  if (raw === undefined || raw === null) {
    return null;
  }
  if (Array.isArray(raw)) {
    return raw.length === 0 ? null : raw;
  }
  if (typeof raw !== "string") {
    return "must be a JSON array of conditions.";
  }
  const trimmed = raw.trim();
  if (trimmed === "") {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return "must be valid JSON, for example [{\"arg\": \"value\", \"op\": \">=\", \"value\": \"1000\"}].";
  }
  if (!Array.isArray(parsed)) {
    return "must be a JSON array of conditions.";
  }
  return parsed.length === 0 ? null : parsed;
}

function compare(op: ConditionOp, order: number): boolean {
  switch (op) {
    case "==":
      return order === 0;
    case "!=":
      return order !== 0;
    case ">":
      return order > 0;
    case ">=":
      return order >= 0;
    case "<":
      return order < 0;
    default:
      return order <= 0;
  }
}

function toBigInt(value: unknown): bigint | undefined {
  if (typeof value === "bigint") {
    return value;
  }
  if (typeof value === "string" && INTEGER_VALUE.test(value)) {
    return BigInt(value);
  }
  if (typeof value === "number" && Number.isSafeInteger(value)) {
    return BigInt(value);
  }
  return;
}

function compileInteger(
  name: string,
  op: ConditionOp,
  value: unknown
): CompiledCondition | string {
  const target = toBigInt(value);
  if (target === undefined) {
    return `"${name}" is an integer, so its value must be a whole number such as "1000".`;
  }
  return (args) => {
    const actual = toBigInt(args[name]);
    if (actual === undefined) {
      return false;
    }
    let order = 0;
    if (actual > target) {
      order = 1;
    } else if (actual < target) {
      order = -1;
    }
    return compare(op, order);
  };
}

function compileEquality(
  name: string,
  op: ConditionOp,
  target: string,
  normalize: (value: unknown) => string | undefined
): CompiledCondition {
  return (args) => {
    const actual = normalize(args[name]);
    if (actual === undefined) {
      return false;
    }
    return compare(op, actual === target ? 0 : 1);
  };
}

function lowerString(value: unknown): string | undefined {
  return typeof value === "string" ? value.toLowerCase() : undefined;
}

function exactString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function boolString(value: unknown): string | undefined {
  return typeof value === "boolean" ? String(value) : undefined;
}

function compileForType(
  name: string,
  type: string,
  op: ConditionOp,
  value: unknown
): CompiledCondition | string {
  if (INTEGER_TYPE.test(type)) {
    return compileInteger(name, op, value);
  }
  if (!(EQUALITY_OPS as readonly string[]).includes(op)) {
    return `"${name}" is ${type}, which only supports == and !=.`;
  }
  const text = typeof value === "string" ? value.trim() : String(value);
  if (type === "address") {
    if (!ethers.isAddress(text)) {
      return `"${name}" is an address, so its value must be a 0x address.`;
    }
    return compileEquality(name, op, text.toLowerCase(), lowerString);
  }
  if (type === "bool") {
    if (text !== "true" && text !== "false") {
      return `"${name}" is a bool, so its value must be true or false.`;
    }
    return compileEquality(name, op, text, boolString);
  }
  if (FIXED_BYTES_TYPE.test(type) || type === "bytes") {
    if (!ethers.isHexString(text)) {
      return `"${name}" is ${type}, so its value must be a 0x hex string.`;
    }
    return compileEquality(name, op, text.toLowerCase(), lowerString);
  }
  if (type === "string") {
    return compileEquality(name, op, text, exactString);
  }
  return `"${name}" is ${type}, which cannot be used in a condition.`;
}

function compileCondition(
  raw: unknown,
  fragment: ethers.EventFragment
): CompiledCondition | string {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return "each condition must be an object with arg, op and value.";
  }
  const { arg, op, value } = raw as Record<string, unknown>;
  if (typeof arg !== "string" || arg === "") {
    return "each condition needs an arg naming an event parameter.";
  }
  const index = fragment.inputs.findIndex(
    (param, position) => (param.name || `arg${position}`) === arg
  );
  const input = fragment.inputs[index];
  if (!input) {
    return `event '${fragment.name}' has no parameter named "${arg}".`;
  }
  if (input.indexed && (input.type === "string" || input.type === "bytes" || input.isArray() || input.isTuple())) {
    return `"${arg}" is an indexed ${input.type}, which the log only stores as a hash. Use Filter by Indexed Arguments for it.`;
  }
  if (typeof op !== "string" || !(NUMERIC_OPS as readonly string[]).includes(op)) {
    return `op for "${arg}" must be one of ${NUMERIC_OPS.join(", ")}.`;
  }
  if (value === undefined || value === null || value === "") {
    return `"${arg}" needs a value.`;
  }
  return compileForType(arg, input.type, op as ConditionOp, value);
}

/** Compile the node's conditions into one predicate that every condition must pass. */
export function buildArgConditions(
  raw: unknown,
  fragment: ethers.EventFragment
): ArgConditionResult {
  const conditions = readConditions(raw);
  if (conditions === null) {
    return { success: true, keep: null, applied: [] };
  }
  if (typeof conditions === "string") {
    return fail(conditions);
  }
  if (conditions.length > MAX_ARG_CONDITIONS) {
    return fail(`at most ${MAX_ARG_CONDITIONS} conditions are allowed.`);
  }

  const compiled: CompiledCondition[] = [];
  const applied: string[] = [];
  for (const condition of conditions) {
    const result = compileCondition(condition, fragment);
    if (typeof result === "string") {
      return fail(result);
    }
    compiled.push(result);
    const { arg, op, value } = condition as Record<string, unknown>;
    applied.push(`${String(arg)} ${String(op)} ${String(value)}`);
  }

  return {
    success: true,
    keep: (args) => compiled.every((check) => check(args)),
    applied,
  };
}
