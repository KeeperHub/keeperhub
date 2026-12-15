import { dryRunWorkflowDefinition } from "@/lib/workflow/apply-definition";
import { createDefaultNodes } from "@/lib/workflow/default-definition";
import { createGates } from "@/lib/workflow/definition-gates";
import {
  sanitizeNodesKeepingWeb3Connection,
  sanitizeWorkflowData,
} from "@/lib/workflow/editor/sanitize-nodes";
import { safeContentHash } from "@/lib/workflow/representation";
import {
  type DefinitionIssue,
  findDefaultedDefinitionIssues,
  findStrictIssues,
  guardTooDeep,
  logTooDeep,
  TOO_DEEP_CODE,
  tooDeepIssue,
} from "@/lib/workflow/strict-mode";

type Nodes = Record<string, unknown>[];

export type CanonicalizeResult = {
  valid: boolean;
  canonical: { nodes: Nodes; edges: Nodes };
  contentHash: string | null;
  issues: DefinitionIssue[];
  warnings: { path: string; code: string; message: string }[];
};

export type CanonicalizeInput = {
  organizationId: string;
  body: Record<string, unknown> | null;
  editorSession: boolean;
  endpoint: string;
};

function isObjectArray(value: unknown): value is Nodes {
  return (
    Array.isArray(value) &&
    value.every(
      (item) =>
        typeof item === "object" && item !== null && !Array.isArray(item)
    )
  );
}

function isIdOrNull(value: unknown): boolean {
  return value === undefined || value === null || typeof value === "string";
}

// A definition too deep to walk has no canonical form to return.
function unreadable(issues: DefinitionIssue[]): CanonicalizeResult {
  return {
    valid: false,
    canonical: { nodes: [], edges: [] },
    contentHash: null,
    issues,
    warnings: [],
  };
}

/** Dry run of a save: the strict sanitizer plus the gates a PUT by key runs, nothing written. */
export async function canonicalizeDefinition(
  input: CanonicalizeInput
): Promise<CanonicalizeResult | { badRequest: string }> {
  const { body, organizationId } = input;
  if (!(body && isObjectArray(body.nodes) && isObjectArray(body.edges))) {
    return { badRequest: "`nodes` and `edges` must be arrays of objects." };
  }
  if (!(isIdOrNull(body.projectId) && isIdOrNull(body.tagId))) {
    return { badRequest: "`projectId` and `tagId` must be strings or null." };
  }

  // Like create, an empty definition is stored as the default trigger and action.
  const sent = { nodes: body.nodes, edges: body.edges };
  const isEmpty = sent.nodes.length === 0;
  const toSanitize = isEmpty ? createDefaultNodes() : sent;
  const sanitizedResult = guardTooDeep(() => ({
    sanitized: sanitizeWorkflowData(
      toSanitize.nodes as Nodes,
      toSanitize.edges as Nodes
    ),
    sentNodes: sanitizeNodesKeepingWeb3Connection(toSanitize.nodes as Nodes),
  }));
  if (!sanitizedResult.ok) {
    logTooDeep(input.endpoint, sanitizedResult.error);
    return unreadable([tooDeepIssue()]);
  }
  const { sanitized, sentNodes } = sanitizedResult.value;
  const issues = isEmpty
    ? findDefaultedDefinitionIssues(sent)
    : findStrictIssues(sent, sanitized);
  if (issues.some((issue) => issue.code === TOO_DEEP_CODE)) {
    return unreadable(issues);
  }
  issues.push(
    ...(await dryRunWorkflowDefinition([
      ...createGates({
        nodes: sanitized.nodes,
        sentNodes,
        edges: sanitized.edges,
        organizationId,
        enabled: body.enabled,
        projectId: body.projectId,
        tagId: body.tagId,
        editorSession: input.editorSession,
      }),
      // A PUT by key also rejects a template token that does not parse
      { gate: "templateSyntax", nodes: toSanitize.nodes },
    ]))
  );

  return {
    valid: issues.length === 0,
    canonical: sanitized as { nodes: Nodes; edges: Nodes },
    // The default ids are random, so their hash would differ on every call
    contentHash: isEmpty
      ? null
      : safeContentHash(sanitized.nodes, sanitized.edges),
    issues,
    warnings: isEmpty
      ? [
          {
            path: "nodes",
            code: "DEFAULT_NODES",
            message:
              "an empty definition is saved with a default trigger and action",
          },
        ]
      : [],
  };
}
