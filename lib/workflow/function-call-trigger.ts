import { ethers } from "ethers";
import {
  type AbiItem,
  describeAmbiguousKey,
  resolveAbiFunction,
} from "@/lib/abi/utils";
import { parseFunctionArgsFilter } from "@/lib/web3/function-args-filter";

/**
 * The Function Call trigger: runs a workflow for each mined transaction whose
 * `to` is the configured contract and whose calldata calls the configured
 * function, optionally filtered by argument values.
 *
 * Config keys: network, contractAddress, contractABI, functionName,
 * functionArgs (positional filters, same semantics as the Query Transactions
 * step) and scope. Only direct calls are watched, so scope is "direct".
 */

export const FUNCTION_CALL_SCOPES = ["direct"] as const;

type FunctionCallField =
  | "network"
  | "contractAddress"
  | "contractABI"
  | "functionName"
  | "functionArgs"
  | "scope";

export type FunctionCallIssue = {
  field: FunctionCallField;
  message: string;
  // True when the field is empty: a draft may save without it.
  missing: boolean;
};

/** What the transaction dispatcher matches on, resolved from the config. */
export type FunctionCallSpec = {
  network: string;
  contractAddress: string;
  selector: string;
  functionAbi: AbiItem;
  argFilters: string[] | null;
};

type Resolution =
  | { spec: FunctionCallSpec; issues: [] }
  | { spec: null; issues: FunctionCallIssue[] };

function readString(config: Record<string, unknown>, key: string): string {
  const value = config[key];
  return typeof value === "string" ? value.trim() : "";
}

function missing(field: FunctionCallField, label: string): FunctionCallIssue {
  return {
    field,
    missing: true,
    message: `Function Call trigger has no ${label}.`,
  };
}

function invalid(field: FunctionCallField, message: string): FunctionCallIssue {
  return { field, missing: false, message };
}

function parseAbi(raw: string): AbiItem[] | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as AbiItem[]) : null;
  } catch {
    return null;
  }
}

function resolveFunction(
  abiRaw: string,
  functionName: string
): { entry: AbiItem; fragment: ethers.FunctionFragment } | FunctionCallIssue {
  const abi = parseAbi(abiRaw);
  if (!abi) {
    return invalid("contractABI", "contractABI must be a JSON array.");
  }
  const resolution = resolveAbiFunction(abi, functionName);
  if (resolution.status === "ambiguous") {
    return invalid(
      "functionName",
      describeAmbiguousKey(functionName, resolution.candidates)
    );
  }
  if (resolution.status !== "found") {
    return invalid(
      "functionName",
      `contractABI has no function "${functionName}".`
    );
  }
  try {
    return {
      entry: resolution.entry,
      fragment: ethers.FunctionFragment.from(resolution.entry),
    };
  } catch (error) {
    return invalid(
      "functionName",
      `Function "${functionName}" has no valid ABI fragment: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

function argFilterIssue(
  raw: unknown,
  inputCount: number
): FunctionCallIssue | null {
  if (raw === undefined || raw === null || raw === "") {
    return null;
  }
  let values: unknown = raw;
  if (typeof raw === "string") {
    try {
      values = JSON.parse(raw);
    } catch {
      values = null;
    }
  }
  if (!Array.isArray(values)) {
    return invalid(
      "functionArgs",
      "functionArgs must be a JSON array of values, one per function argument."
    );
  }
  if (values.length > inputCount) {
    return invalid(
      "functionArgs",
      `functionArgs has ${values.length} values but the function takes ${inputCount} argument(s).`
    );
  }
  return null;
}

/**
 * Resolves a Function Call trigger config to what the dispatcher matches on,
 * or every issue that prevents it. Templates are not resolved: a trigger runs
 * before any node, so each value must be literal.
 */
export function resolveFunctionCallTrigger(
  config: Record<string, unknown>
): Resolution {
  const issues: FunctionCallIssue[] = [];
  const network = readString(config, "network");
  const contractAddress = readString(config, "contractAddress");
  const contractABI = readString(config, "contractABI");
  const functionName = readString(config, "functionName");
  const scope = readString(config, "scope");

  if (network === "") {
    issues.push(missing("network", "network"));
  } else if (!Number.isSafeInteger(Number(network))) {
    issues.push(invalid("network", "network must be a chain id."));
  }

  if (contractAddress === "") {
    issues.push(missing("contractAddress", "contractAddress"));
  } else if (!ethers.isAddress(contractAddress)) {
    issues.push(
      invalid(
        "contractAddress",
        "contractAddress must be a literal 0x contract address."
      )
    );
  }

  if (
    scope !== "" &&
    !(FUNCTION_CALL_SCOPES as readonly string[]).includes(scope)
  ) {
    issues.push(
      invalid(
        "scope",
        `scope must be one of: ${FUNCTION_CALL_SCOPES.join(", ")}.`
      )
    );
  }

  let resolved: { entry: AbiItem; fragment: ethers.FunctionFragment } | null =
    null;
  if (contractABI === "") {
    issues.push(missing("contractABI", "contractABI"));
  } else if (functionName === "") {
    issues.push(missing("functionName", "functionName"));
  } else {
    const result = resolveFunction(contractABI, functionName);
    if ("fragment" in result) {
      resolved = result;
    } else {
      issues.push(result);
    }
  }

  const argIssue = resolved
    ? argFilterIssue(config.functionArgs, resolved.fragment.inputs.length)
    : null;
  if (argIssue) {
    issues.push(argIssue);
  }

  if (issues.length > 0 || !resolved) {
    return { spec: null, issues };
  }
  return {
    spec: {
      network,
      contractAddress: contractAddress.toLowerCase(),
      selector: resolved.fragment.selector,
      functionAbi: resolved.entry,
      argFilters: parseFunctionArgsFilter(
        config.functionArgs as string | unknown[] | undefined
      ),
    },
    issues: [],
  };
}
