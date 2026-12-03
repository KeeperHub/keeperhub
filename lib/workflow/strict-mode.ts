import { NextResponse } from "next/server";
import { logWarn } from "@/lib/logging";
import { normalizeWorkflowDefinition } from "@/lib/workflow/content-hash";
import { isKnownConditionOperator } from "@/lib/workflow/editor/sanitize-nodes";

/** Opt-in header: reject any definition the sanitizer would rewrite. */
export const STRICT_HEADER = "KeeperHub-Strict";

export type DefinitionIssue = {
  path: string;
  code: string;
  message: string;
  expected?: unknown;
};

type Definition = { nodes?: unknown; edges?: unknown };

const RULE_OPERATOR_PATH = /\.rules\[\d+\]\.operator$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function describeRewrite(
  sent: unknown,
  stored: unknown,
  path: string
): DefinitionIssue {
  if (RULE_OPERATOR_PATH.test(path) && !isKnownConditionOperator(sent)) {
    return {
      path,
      code: "UNKNOWN_OPERATOR",
      message: `Unknown condition operator ${JSON.stringify(sent)}. Saving without strict mode would silently turn it into "===". Use one of the operators listed in the condition schema.`,
      expected: stored,
    };
  }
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
    out.push(describeRewrite(sent, stored, path));
  }
}

export const TOO_DEEP_CODE = "DEFINITION_TOO_DEEP";

function tooDeepIssue(): DefinitionIssue {
  return {
    path: "",
    code: TOO_DEEP_CODE,
    message: "The definition is nested too deeply to check. Flatten it.",
  };
}

// A call stack overflow means the definition nests too deeply to walk.
function guardDepth(walk: () => DefinitionIssue[]): DefinitionIssue[] {
  try {
    return walk();
  } catch (error) {
    if (error instanceof RangeError) {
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

function diffDefinitions(
  sent: Definition,
  stored: Definition
): DefinitionIssue[] {
  const sentDef = normalizeWorkflowDefinition(sent.nodes, sent.edges);
  const storedDef = normalizeWorkflowDefinition(stored.nodes, stored.edges);
  const out: DefinitionIssue[] = [];
  if (Array.isArray(sent.nodes)) {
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

/** The strict-mode issues for a definition: sanitizer rewrites plus unsafe integers. */
export function findStrictIssues(
  sent: Definition,
  stored: Definition
): DefinitionIssue[] {
  const issues = findSanitizerRewrites(sent, stored);
  if (issues.some((issue) => issue.code === TOO_DEEP_CODE)) {
    return issues;
  }
  return [
    ...issues,
    ...guardDepth(() => {
      const out: DefinitionIssue[] = [];
      if (Array.isArray(sent.nodes)) {
        findUnsafeIntegers(sent.nodes, "nodes", out);
      }
      if (Array.isArray(sent.edges)) {
        findUnsafeIntegers(sent.edges, "edges", out);
      }
      return out;
    }),
  ];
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

/**
 * Strict requests get a 422 listing every rewrite; lenient ones are unchanged
 * apart from a log line when an unknown operator is coerced.
 */
export function enforceStrictDefinition(args: {
  request: Request;
  sent: Definition;
  stored: Definition;
  endpoint: string;
}): NextResponse | null {
  if (isStrictRequest(args.request)) {
    const issues = findStrictIssues(args.sent, args.stored);
    return issues.length > 0 ? nonCanonicalResponse(issues) : null;
  }
  for (const issue of findSanitizerRewrites(args.sent, args.stored)) {
    if (issue.code === "UNKNOWN_OPERATOR") {
      logWarn("[Sanitizer] Unknown condition operator coerced to ===", {
        endpoint: args.endpoint,
        path: issue.path,
      });
    }
  }
  return null;
}
