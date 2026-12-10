/**
 * Function Call matching: an in-memory index of the watched contracts and
 * selectors, and the decode and argument-filter step for one transaction.
 * Pure, so it is tested without a node.
 */

import { ethers } from "ethers";
import type { CallWorkflow, DecodedCall, SerializedArg } from "../lib/types.js";

type IndexedCall = {
  workflow: CallWorkflow;
  iface: ethers.Interface;
  fragment: ethers.FunctionFragment;
};

/** contract address -> selector -> the workflows watching that function. */
export type CallIndex = Map<string, Map<string, IndexedCall[]>>;

/** The fields of a full-transaction block entry that matching reads. */
export type RpcTransaction = {
  hash: string;
  from: string;
  to: string | null;
  input: string;
  value: string;
  transactionIndex: string;
};

export type CallMatch = {
  workflow: CallWorkflow;
  call: DecodedCall;
};

export function buildCallIndex(workflows: readonly CallWorkflow[]): CallIndex {
  const index: CallIndex = new Map();
  for (const workflow of workflows) {
    let fragment: ethers.FunctionFragment;
    try {
      fragment = ethers.FunctionFragment.from(workflow.functionAbi);
    } catch (error) {
      console.warn(
        `[CallIndex] Workflow ${workflow.id}: SKIPPED, function ABI does not parse: ${error instanceof Error ? error.message : String(error)}`,
      );
      continue;
    }
    if (fragment.selector !== workflow.selector) {
      console.warn(
        `[CallIndex] Workflow ${workflow.id}: SKIPPED, selector ${workflow.selector} does not match ${fragment.format("sighash")} (${fragment.selector})`,
      );
      continue;
    }
    const address = workflow.contractAddress.toLowerCase();
    let bySelector = index.get(address);
    if (!bySelector) {
      bySelector = new Map();
      index.set(address, bySelector);
    }
    const entries = bySelector.get(fragment.selector) ?? [];
    entries.push({
      workflow,
      iface: new ethers.Interface([fragment]),
      fragment,
    });
    bySelector.set(fragment.selector, entries);
  }
  return index;
}

/** The workflows whose watched function this transaction calls directly, decoded and filtered. */
export function matchTransaction(
  index: CallIndex,
  tx: RpcTransaction,
): CallMatch[] {
  const bySelector = tx.to ? index.get(tx.to.toLowerCase()) : undefined;
  if (!bySelector || tx.input.length < 10) {
    return [];
  }
  const candidates = bySelector.get(tx.input.slice(0, 10).toLowerCase());
  if (!candidates) {
    return [];
  }
  const matches: CallMatch[] = [];
  for (const candidate of candidates) {
    const decoded = decodeCall(candidate, tx.input);
    if (
      decoded &&
      matchesArgFilters(decoded.flatArgs, candidate.workflow.argFilters)
    ) {
      matches.push({ workflow: candidate.workflow, call: decoded.call });
    }
  }
  return matches;
}

function decodeCall(
  candidate: IndexedCall,
  input: string,
): { call: DecodedCall; flatArgs: string[] } | null {
  let values: ethers.Result;
  try {
    values = candidate.iface.decodeFunctionData(candidate.fragment, input);
  } catch {
    // Calldata that does not decode against the ABI is not this function.
    return null;
  }
  const args: Record<string, SerializedArg> = {};
  const flatArgs: string[] = [];
  for (const [index, param] of candidate.fragment.inputs.entries()) {
    args[param.name || `arg${index}`] = serializeArg(values[index], param);
    flatArgs.push(flattenArg(values[index]));
  }
  return {
    call: {
      functionName: candidate.fragment.name,
      functionSignature: candidate.fragment.format("sighash"),
      selector: candidate.fragment.selector,
      args,
    },
    flatArgs,
  };
}

/**
 * Positional filters with the Query Transactions step's semantics: an empty
 * filter matches anything, otherwise the argument's string form must equal it,
 * ignoring case.
 */
function matchesArgFilters(
  flatArgs: readonly string[],
  filters: readonly string[] | null,
): boolean {
  if (!filters) {
    return true;
  }
  for (const [index, filter] of filters.entries()) {
    if (
      filter !== "" &&
      filter.toLowerCase() !== (flatArgs[index] ?? "").toLowerCase()
    ) {
      return false;
    }
  }
  return true;
}

// The string form the app's Query Transactions step compares filters against.
function flattenArg(value: unknown): string {
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (value === null || value === undefined) {
    return "";
  }
  return JSON.stringify(value, (_key, v: unknown) =>
    typeof v === "bigint" ? v.toString() : v,
  );
}

// The { value, type } form Event trigger args use, which the app deserializes.
function serializeArg(value: unknown, param: ethers.ParamType): SerializedArg {
  if (param.isArray() && Array.isArray(value)) {
    const child = param.arrayChildren;
    return {
      value: value.map((item) =>
        child.isTuple()
          ? serializeArg(item, child)
          : serializeArg(item, child).value,
      ),
      type: param.type,
    };
  }
  if (param.isTuple() && Array.isArray(value)) {
    const fields: Record<string, SerializedArg> = {};
    for (const [index, component] of param.components.entries()) {
      fields[component.name || `field${index}`] = serializeArg(
        value[index],
        component,
      );
    }
    return { value: fields, type: "tuple" };
  }
  return { value: flattenArg(value), type: param.type };
}
