import { NextResponse } from "next/server";
import { ErrorCategory, logUserError, logWarn } from "@/lib/logging";
import { normalizeWorkflowDefinition } from "@/lib/workflow/content-hash";
import {
  findUnknownConditionOperators,
  type UnknownOperator,
} from "@/lib/workflow/editor/sanitize-nodes";

/** Opt-in header: reject any definition the sanitizer would rewrite. */
export const STRICT_HEADER = "KeeperHub-Strict";

export type DefinitionIssue = {
  path: string;
  code: string;
  message: string;
  expected?: unknown;
};

type Definition = { nodes?: unknown; edges?: unknown };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function describeRewrite(stored: unknown, path: string): DefinitionIssue {
  return {
    path,
    code: "NON_CANONICAL_VALUE",
    message: "The sanitizer rewrites this value; send the canonical form.",
    expected: stored,
  };
}

function diffArray(
  sent: unknown[],
  stored: unknown[],
  path: string,
  out: DefinitionIssue[]
): void {
  for (let index = 0; index < sent.length; index++) {
    const itemPath = `${path}[${index}]`;
    if (index >= stored.length) {
      out.push({
        path: itemPath,
        code: "NON_CANONICAL_VALUE",
        message: "The sanitizer drops this item.",
      });
    } else {
      diffValue(sent[index], stored[index], itemPath, out);
    }
  }
}

function diffObject(
  sent: Record<string, unknown>,
  stored: Record<string, unknown>,
  path: string,
  out: DefinitionIssue[]
): void {
  for (const key of Object.keys(sent)) {
    const keyPath = `${path}.${key}`;
    if (Object.hasOwn(stored, key)) {
      diffValue(sent[key], stored[key], keyPath, out);
    } else {
      out.push({
        path: keyPath,
        code: "NON_CANONICAL_VALUE",
        message:
          "The sanitizer drops this key; it is not part of the canonical form.",
      });
    }
  }
}

// Keys the sanitizer only adds (derived ids, defaults) are not rewrites of what was sent.
function diffValue(
  sent: unknown,
  stored: unknown,
  path: string,
  out: DefinitionIssue[]
): void {
  if (Array.isArray(sent) && Array.isArray(stored)) {
    diffArray(sent, stored, path, out);
  } else if (isPlainObject(sent) && isPlainObject(stored)) {
    diffObject(sent, stored, path, out);
  } else if (sent !== stored) {
    out.push(describeRewrite(stored, path));
  }
}

export const TOO_DEEP_CODE = "DEFINITION_TOO_DEEP";

export function tooDeepIssue(): DefinitionIssue {
  return {
    path: "",
    code: TOO_DEEP_CODE,
    message: "The definition is nested too deeply to check. Flatten it.",
  };
}

const STACK_OVERFLOW_MESSAGE = "Maximum call stack size exceeded";

/** A call stack overflow, not any other RangeError (a bad array length, say). */
export function isStackOverflow(error: unknown): error is RangeError {
  return (
    error instanceof RangeError && error.message === STACK_OVERFLOW_MESSAGE
  );
}

// A call stack overflow means the definition nests too deeply to walk.
function guardDepth(walk: () => DefinitionIssue[]): DefinitionIssue[] {
  try {
    return walk();
  } catch (error) {
    if (isStackOverflow(error)) {
      return [tooDeepIssue()];
    }
    throw error;
  }
}

/** Every value in `sent` that the sanitizer changed or dropped, compared on the equality rule. */
export function findSanitizerRewrites(
  sent: Definition,
  stored: Definition
): DefinitionIssue[] {
  return guardDepth(() => diffDefinitions(sent, stored));
}

// The equality rule ignores a node's root keys, but `config` there is dropped, not cosmetic.
function findRootConfigs(nodes: unknown[], out: DefinitionIssue[]): void {
  for (const [index, node] of nodes.entries()) {
    if (isPlainObject(node) && Object.hasOwn(node, "config")) {
      out.push({
        path: `nodes[${index}].config`,
        code: "NON_CANONICAL_VALUE",
        message:
          "The sanitizer drops a node's root `config`; put the config under `data.config`.",
      });
    }
  }
}

function diffDefinitions(
  sent: Definition,
  stored: Definition
): DefinitionIssue[] {
  const sentDef = normalizeWorkflowDefinition(sent.nodes, sent.edges);
  const storedDef = normalizeWorkflowDefinition(stored.nodes, stored.edges);
  const out: DefinitionIssue[] = [];
  if (Array.isArray(sent.nodes)) {
    findRootConfigs(sent.nodes, out);
    diffValue(sentDef.nodes, storedDef.nodes, "nodes", out);
  }
  if (Array.isArray(sent.edges)) {
    diffValue(sentDef.edges, storedDef.edges, "edges", out);
  }
  return out;
}

// From 1e21 on JSON.stringify prints exponent form, which reads as a float, not a lossy integer.
const EXPONENT_FORM_FROM = 1e21;

function isUnsafeInteger(value: number): boolean {
  return (
    Number.isInteger(value) &&
    !Number.isSafeInteger(value) &&
    Math.abs(value) < EXPONENT_FORM_FROM
  );
}

function findUnsafeIntegers(
  value: unknown,
  path: string,
  out: DefinitionIssue[]
): void {
  if (typeof value === "number") {
    if (isUnsafeInteger(value)) {
      out.push({
        path,
        code: "UNSAFE_INTEGER",
        message:
          "This integer is outside the safe range and loses precision in JSON. Send it as a string.",
      });
    }
  } else if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      findUnsafeIntegers(item, `${path}[${index}]`, out);
    }
  } else if (isPlainObject(value)) {
    for (const [key, child] of Object.entries(value)) {
      findUnsafeIntegers(child, `${path}.${key}`, out);
    }
  }
}

function operatorIssue(unknown: UnknownOperator): DefinitionIssue {
  return {
    path: unknown.path,
    code: "UNKNOWN_OPERATOR",
    message: `Unknown condition operator ${JSON.stringify(unknown.operator)}. Saving without strict mode would silently turn it into "===". Use one of the operators listed in the condition schema.`,
    expected: "===",
  };
}

// An unknown operator is also a rewrite; its own issue replaces the generic one at the same path.
function withOperatorIssues(
  issues: DefinitionIssue[],
  unknownOperators: UnknownOperator[]
): DefinitionIssue[] {
  const byPath = new Map(unknownOperators.map((entry) => [entry.path, entry]));
  const merged = issues.map((issue) => {
    const entry = byPath.get(issue.path);
    byPath.delete(issue.path);
    return entry ? operatorIssue(entry) : issue;
  });
  return [...merged, ...[...byPath.values()].map(operatorIssue)];
}

/** The strict-mode issues for a definition: sanitizer rewrites plus unsafe integers. */
export function findStrictIssues(
  sent: Definition,
  stored: Definition
): DefinitionIssue[] {
  const issues = findSanitizerRewrites(sent, stored);
  if (issues.some((issue) => issue.code === TOO_DEEP_CODE)) {
    return issues;
  }
  return guardDepth(() => {
    const out: DefinitionIssue[] = [];
    if (Array.isArray(sent.nodes)) {
      findUnsafeIntegers(sent.nodes, "nodes", out);
    }
    if (Array.isArray(sent.edges)) {
      findUnsafeIntegers(sent.edges, "edges", out);
    }
    return [
      ...withOperatorIssues(issues, findUnknownConditionOperators(sent.nodes)),
      ...out,
    ];
  });
}

/**
 * Issues for a definition with no nodes that create stores as the default
 * trigger and action: any edge sent with it is replaced.
 */
export function findDefaultedDefinitionIssues(
  sent: Definition
): DefinitionIssue[] {
  if (Array.isArray(sent.edges) && sent.edges.length > 0) {
    return [
      {
        path: "edges",
        code: "NON_CANONICAL_VALUE",
        message:
          "With no nodes, the default trigger and action are saved and these edges are replaced. Send nodes with the edges, or no edges.",
      },
    ];
  }
  return [];
}

export function isStrictRequest(request: Request): boolean {
  return request.headers.get(STRICT_HEADER) === "1";
}

export function nonCanonicalResponse(
  issues: readonly DefinitionIssue[]
): NextResponse {
  return NextResponse.json(
    {
      error: "NON_CANONICAL_DEFINITION",
      message: `The definition is not in canonical form (${issues.length} issue${issues.length === 1 ? "" : "s"}). Send the canonical form returned by POST /api/workflows/canonicalize.`,
      issues,
    },
    { status: 422 }
  );
}

// The depth limits differ on purpose: lenient saves are bounded by the sanitizer's recursion, strict ones by the walker's.
/** Run a sanitizer pass, reporting a definition nested too deep for the call stack instead of throwing. */
export function guardTooDeep<T>(
  run: () => T
): { ok: true; value: T } | { ok: false; error: RangeError } {
  try {
    return { ok: true, value: run() };
  } catch (error) {
    if (isStackOverflow(error)) {
      return { ok: false, error };
    }
    throw error;
  }
}

export const TOO_DEEP_SAVE_MESSAGE =
  "The definition is nested too deeply to save. Flatten it.";

export function logTooDeep(endpoint: string, error: unknown): void {
  logUserError(
    ErrorCategory.VALIDATION,
    "[Sanitizer] Definition nested too deeply",
    error,
    { endpoint }
  );
}

/** The answer to a save whose definition overflowed the sanitizer: 422 in strict mode, else 400. */
export function tooDeepResponse(
  request: Request,
  endpoint: string,
  error: unknown
): NextResponse {
  logTooDeep(endpoint, error);
  if (isStrictRequest(request)) {
    return nonCanonicalResponse([tooDeepIssue()]);
  }
  return NextResponse.json({ error: TOO_DEEP_SAVE_MESSAGE }, { status: 400 });
}

/**
 * Strict requests get a 422 listing every rewrite; lenient ones are unchanged
 * apart from a log line when an unknown operator is coerced. `defaulted` is for
 * a create whose empty nodes were replaced by the default trigger and action.
 */
export function enforceStrictDefinition(args: {
  request: Request;
  sent: Definition;
  stored: Definition;
  endpoint: string;
  defaulted?: boolean;
}): NextResponse | null {
  if (isStrictRequest(args.request)) {
    const issues = args.defaulted
      ? findDefaultedDefinitionIssues(args.sent)
      : findStrictIssues(args.sent, args.stored);
    return issues.length > 0 ? nonCanonicalResponse(issues) : null;
  }
  const scan = guardTooDeep(() =>
    findUnknownConditionOperators(args.sent.nodes)
  );
  for (const entry of scan.ok ? scan.value : []) {
    logWarn("[Sanitizer] Unknown condition operator coerced to ===", {
      endpoint: args.endpoint,
      path: entry.path,
    });
  }
  return null;
}
