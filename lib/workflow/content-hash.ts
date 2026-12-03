import { createHash } from "node:crypto";

/**
 * Content hash of a definition: equality rule in tests/fixtures/workflow-canonical/RULE.md.
 * The save path stores this hash and the history diff compares the same normalized
 * form, so a save is a no-op exactly when its hash is unchanged.
 */

// Meaningful keys kept per node/edge. Everything else (position, selected,
// dragging, width/height, measured, style, animated, markers, zIndex, ...) is
// rendering state and excluded from the hash/diff.
const NODE_KEYS = ["id", "type", "data"] as const;
const EDGE_KEYS = [
  "id",
  "source",
  "target",
  "sourceHandle",
  "targetHandle",
  "data",
] as const;

function pick(value: unknown, keys: readonly string[]): unknown {
  if (!value || typeof value !== "object") {
    return value;
  }
  const source = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    if (source[key] !== undefined) {
      out[key] = source[key];
    }
  }
  return out;
}

function pickAll(items: unknown, keys: readonly string[]): unknown[] {
  return Array.isArray(items) ? items.map((item) => pick(item, keys)) : [];
}

/** Editor run state (idle/running/success/error) is not part of the definition */
function withoutRunStatus(node: unknown): unknown {
  const data = (node as { data?: unknown } | null)?.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return node;
  }
  const { status: _status, ...rest } = data as Record<string, unknown>;
  return { ...(node as Record<string, unknown>), data: rest };
}

/**
 * Reduce a workflow definition to the fields that affect behavior, dropping
 * cosmetic state. Used for both the content hash and the history diff so the
 * two never disagree.
 */
export function normalizeWorkflowDefinition(
  nodes: unknown,
  edges: unknown
): { nodes: unknown[]; edges: unknown[] } {
  return {
    nodes: pickAll(nodes, NODE_KEYS).map(withoutRunStatus),
    edges: pickAll(edges, EDGE_KEYS),
  };
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value && typeof value === "object") {
    const source = value as Record<string, unknown>;
    // fromEntries defines own properties, so a "__proto__" key survives
    return Object.fromEntries(
      Object.keys(source)
        .sort()
        .map((key) => [key, canonicalize(source[key])])
    );
  }
  return value;
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** The canonical JSON string of a definition; its sha256 is the content hash */
export function canonicalWorkflowJson(nodes: unknown, edges: unknown): string {
  return JSON.stringify(
    canonicalize(normalizeWorkflowDefinition(nodes, edges))
  );
}

export function hashWorkflowDefinition(nodes: unknown, edges: unknown): string {
  return sha256(canonicalWorkflowJson(nodes, edges));
}

/** The hash as computed before data.status was dropped, frozen as it was (it loses "__proto__" keys). */
export function legacyHashWorkflowDefinition(
  nodes: unknown,
  edges: unknown
): string {
  const sortKeys = (value: unknown): unknown => {
    if (Array.isArray(value)) {
      return value.map(sortKeys);
    }
    if (value && typeof value === "object") {
      const source = value as Record<string, unknown>;
      const sorted: Record<string, unknown> = {};
      for (const key of Object.keys(source).sort()) {
        sorted[key] = sortKeys(source[key]);
      }
      return sorted;
    }
    return value;
  };
  return sha256(
    JSON.stringify(
      sortKeys({
        nodes: pickAll(nodes, NODE_KEYS),
        edges: pickAll(edges, EDGE_KEYS),
      })
    )
  );
}
