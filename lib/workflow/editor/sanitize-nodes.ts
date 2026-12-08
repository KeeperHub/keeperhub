/**
 * Normalizes workflow nodes and edges before saving: operator aliases, condition
 * shapes, ignored web3 connections and missing layout. The result is deterministic
 * and idempotent, so the same client definition always hashes to the same content hash.
 */

import type { Edge, Node } from "@xyflow/react";
import { computeAutoLayout } from "@/lib/workflow/editor/auto-layout";
import type { ConditionOperator } from "@/lib/workflow/nodes/condition/builder-types";
import { isSavedNodeStatus } from "@/lib/workflow/saved-node-status";
import { withoutIgnoredWeb3Connection } from "@/lib/workflow/web3-connection";

/** Map common MCP/AI operator aliases to canonical ConditionOperator values */
const OPERATOR_ALIASES: Record<string, ConditionOperator> = {
  equals: "===",
  equal: "===",
  eq: "===",
  not_equals: "!==",
  not_equal: "!==",
  neq: "!==",
  greater_than: ">",
  gt: ">",
  greater_than_or_equal: ">=",
  gte: ">=",
  less_than: "<",
  lt: "<",
  less_than_or_equal: "<=",
  lte: "<=",
  starts_with: "startsWith",
  ends_with: "endsWith",
  is_empty: "isEmpty",
  is_not_empty: "isNotEmpty",
  does_not_exist: "doesNotExist",
  is_null: "isNull",
  is_not_null: "isNotNull",
  is_undefined: "isUndefined",
  is_not_undefined: "isNotUndefined",
  matches_regex: "matchesRegex",
  does_not_match_regex: "notMatchesRegex",
  not_matches_regex: "notMatchesRegex",
  // Spellings agents use; an unknown one would become "equals" and never match.
  regex: "matchesRegex",
  matchRegex: "matchesRegex",
  doesNotMatchRegex: "notMatchesRegex",
  notMatchRegex: "notMatchesRegex",
  not_match_regex: "notMatchesRegex",
};

const KNOWN_DATA_FIELDS = new Set([
  "label",
  "description",
  "type",
  "config",
  "status",
  "enabled",
]);

// ---------------------------------------------------------------------------
// Condition config normalization
// ---------------------------------------------------------------------------

/** The set of valid canonical operators for fast lookup */
const VALID_OPERATORS = new Set<string>([
  "==",
  "===",
  "!=",
  "!==",
  ">",
  ">=",
  "<",
  "<=",
  "contains",
  "startsWith",
  "endsWith",
  "isEmpty",
  "isNotEmpty",
  "exists",
  "doesNotExist",
  "isNull",
  "isNotNull",
  "isUndefined",
  "isNotUndefined",
  "matchesRegex",
  "notMatchesRegex",
  "isTrue",
  "isFalse",
  "arrayIsEmpty",
  "arrayIsNotEmpty",
  "arrayContains",
  "arrayLength",
  "objectIsEmpty",
  "objectHasKey",
]);

/** True when the sanitizer maps this operator to a real one rather than coercing it to "===" */
export function isKnownConditionOperator(op: unknown): boolean {
  if (typeof op === "string") {
    return VALID_OPERATORS.has(op) || Object.hasOwn(OPERATOR_ALIASES, op);
  }
  if (typeof op === "object" && op !== null && "key" in op) {
    const key = (op as Record<string, unknown>).key;
    return typeof key === "string" && Object.hasOwn(OPERATOR_ALIASES, key);
  }
  return false;
}

/** Normalize a condition operator string to a canonical ConditionOperator value */
function normalizeOperator(op: unknown): ConditionOperator {
  if (typeof op === "string") {
    if (VALID_OPERATORS.has(op)) {
      return op as ConditionOperator;
    }
    return OPERATOR_ALIASES[op] ?? "===";
  }
  // Handle object-shaped operators (e.g. { key: "equals", label: "Equals" })
  if (typeof op === "object" && op !== null && "key" in op) {
    const key = (op as Record<string, unknown>).key;
    return typeof key === "string" ? (OPERATOR_ALIASES[key] ?? "===") : "===";
  }
  return "===";
}

/** Normalize a single condition rule to the canonical format */
function normalizeConditionRule(
  raw: Record<string, unknown>,
  derived: string
): Record<string, unknown> {
  return {
    id: (raw.id as string) || derived,
    leftOperand: String(raw.leftOperand ?? raw.field ?? ""),
    operator: normalizeOperator(raw.operator),
    rightOperand: String(raw.rightOperand ?? raw.value ?? ""),
  };
}

/** Read a group's logic without regard to case; anything unrecognised stays the stricter AND */
function normalizeLogic(raw: unknown): "AND" | "OR" {
  return typeof raw === "string" && raw.trim().toUpperCase() === "OR"
    ? "OR"
    : "AND";
}

function isGroupItem(item: Record<string, unknown>): boolean {
  return "rules" in item || "logic" in item;
}

/** Every id already present in a group tree, so a derived id never collides with one */
function collectIds(
  raw: Record<string, unknown>,
  taken: Set<string> = new Set()
): Set<string> {
  if (raw.id) {
    taken.add(String(raw.id));
  }
  const rules = Array.isArray(raw.rules) ? raw.rules : [];
  for (const item of rules as Record<string, unknown>[]) {
    if (isGroupItem(item)) {
      collectIds(item, taken);
    } else if (item.id) {
      taken.add(String(item.id));
    }
  }
  return taken;
}

/** The first free id for a tree position: the path itself, then the path with "-x" appended */
function deriveId(path: string, taken: Set<string>): string {
  let id = path;
  while (taken.has(id)) {
    id = `${id}-x`;
  }
  taken.add(id);
  return id;
}

/** Normalize a group recursively; a missing id becomes its path, e.g. `<nodeId>-g0-g1-r0` */
function normalizeConditionGroup(
  raw: Record<string, unknown>,
  path: string,
  taken: Set<string>
): Record<string, unknown> {
  const rules = Array.isArray(raw.rules) ? raw.rules : [];
  return {
    id: (raw.id as string) || deriveId(path, taken),
    logic: normalizeLogic(raw.logic),
    rules: rules.map((item: Record<string, unknown>, index: number) => {
      if (isGroupItem(item)) {
        return normalizeConditionGroup(item, `${path}-g${index}`, taken);
      }
      return normalizeConditionRule(item, deriveId(`${path}-r${index}`, taken));
    }),
  };
}

/** Normalize a node's root condition group; the root is always group 0 of the node */
function normalizeRootGroup(
  group: Record<string, unknown>,
  nodeId: string
): Record<string, unknown> {
  return normalizeConditionGroup(group, `${nodeId}-g0`, collectIds(group));
}

/** The resolver reads `condition` only when it is a non-blank string */
function hasConditionExpression(config: Record<string, unknown>): boolean {
  return typeof config.condition === "string" && config.condition.trim() !== "";
}

/** Fold an array-shaped group (broken format from some MCP outputs) into a single group */
function toGroupObject(
  raw: unknown,
  logicalOperator: unknown
): Record<string, unknown> | undefined {
  if (Array.isArray(raw)) {
    return {
      logic: normalizeLogic(logicalOperator),
      rules: raw.flatMap((entry: Record<string, unknown>) =>
        Array.isArray(entry.rules) ? entry.rules : [entry]
      ),
    };
  }
  return typeof raw === "object" && raw !== null
    ? (raw as Record<string, unknown>)
    : undefined;
}

/**
 * Normalize conditionConfig inside a Condition node's config.
 * Fixes: missing ids, wrong operator formats, field name aliases, array-shaped groups.
 *
 * Some producers (certain MCP/import/AI-generated paths) emit `group` at the config root,
 * matching the `ConditionConfig` type's own literal `{ group }` shape, instead of nested
 * under `conditionConfig`, which is what resolveConditionExpression actually reads, so
 * those rules never run. Fold a root-level group in under the same rule as migration 0158:
 * only where there is no expression for it to outrank.
 *
 * Nothing here removes a key it has not copied. This runs on every autosave, including
 * mid-edit, so a rule group is only ever moved, never dropped, and the node the resolver
 * would rather read always wins over one it has never read.
 */
function normalizeConditionConfig(
  config: Record<string, unknown>,
  nodeId: string
): Record<string, unknown> {
  if (config.actionType !== "Condition") {
    return config;
  }

  const nestedConditionConfig = config.conditionConfig as
    | Record<string, unknown>
    | undefined;

  // Check the nested config's own `group`, not just the wrapper: a `conditionConfig` of
  // `{}` is truthy but has nothing to normalize, so a root-level group still gets its turn.
  const nestedGroup = nestedConditionConfig?.group;
  const rootGroup = config.group;

  if (nestedGroup === undefined && rootGroup === undefined) {
    return config;
  }

  if (nestedGroup !== undefined) {
    const nested = toGroupObject(
      nestedGroup,
      nestedConditionConfig?.logicalOperator
    );
    // A root-level `group` beside it is left where it is: the resolver never reads it, and
    // it may be the only copy of those rules.
    return nested
      ? {
          ...config,
          conditionConfig: { group: normalizeRootGroup(nested, nodeId) },
        }
      : config;
  }

  // An expression already decides this node, so the root-level group is stale rather than a
  // fold candidate, and promoting it would start evaluating rules the author replaced.
  // Migration 0158 deleted the stale key at that point; a save path cannot, because it
  // cannot tell a stale group from the only copy, so both keys are left untouched.
  if (hasConditionExpression(config)) {
    return config;
  }

  const group = toGroupObject(
    rootGroup,
    nestedConditionConfig?.logicalOperator ?? config.logicalOperator
  );
  if (!group) {
    return config;
  }

  // Drop the stray root-level copies now that they have been folded in, so they cannot
  // drift out of sync with the copy the resolver reads.
  const {
    group: _rootGroup,
    logicalOperator: _rootLogicalOperator,
    ...rest
  } = config;

  return {
    ...rest,
    conditionConfig: {
      group: normalizeRootGroup(group, nodeId),
    },
  };
}

export type UnknownOperator = { path: string; operator: unknown };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function scanRule(
  item: Record<string, unknown>,
  path: string,
  out: UnknownOperator[]
): void {
  if (isGroupItem(item)) {
    scanRules(item.rules, `${path}.rules`, out);
  } else if (
    Object.hasOwn(item, "operator") &&
    !isKnownConditionOperator(item.operator)
  ) {
    out.push({ path: `${path}.operator`, operator: item.operator });
  }
}

function scanRules(rules: unknown, path: string, out: UnknownOperator[]): void {
  if (!Array.isArray(rules)) {
    return;
  }
  for (const [index, item] of rules.entries()) {
    if (isRecord(item)) {
      scanRule(item, `${path}[${index}]`, out);
    }
  }
}

// A group is an object with rules, or the array shape toGroupObject folds into one.
function scanGroup(raw: unknown, path: string, out: UnknownOperator[]): void {
  if (!Array.isArray(raw)) {
    if (isRecord(raw)) {
      scanRules(raw.rules, `${path}.rules`, out);
    }
    return;
  }
  for (const [index, entry] of raw.entries()) {
    if (!isRecord(entry)) {
      continue;
    }
    const entryPath = `${path}[${index}]`;
    if (Array.isArray(entry.rules)) {
      scanRules(entry.rules, `${entryPath}.rules`, out);
    } else {
      scanRule(entry, entryPath, out);
    }
  }
}

/**
 * Every condition operator in `nodes` that the sanitizer would coerce to "===",
 * with the path of the value as it was sent. Reads the same places
 * normalizeConditionConfig does: the nested group, array-shaped groups and a
 * group at the config root.
 */
export function findUnknownConditionOperators(
  nodes: unknown
): UnknownOperator[] {
  const out: UnknownOperator[] = [];
  if (!Array.isArray(nodes)) {
    return out;
  }
  for (const [index, node] of nodes.entries()) {
    if (!isRecord(node)) {
      continue;
    }
    const data = isRecord(node.data) ? node.data : {};
    const config = buildRawConfig(node, data, isTriggerNode(node));
    if (config.actionType !== "Condition") {
      continue;
    }
    // A key not known to `data` was moved up from the data root into config
    const configPath = (key: string): string =>
      !KNOWN_DATA_FIELDS.has(key) && data[key] !== undefined
        ? `nodes[${index}].data.${key}`
        : `nodes[${index}].data.config.${key}`;
    const nested = isRecord(config.conditionConfig)
      ? config.conditionConfig
      : undefined;
    if (nested?.group !== undefined) {
      scanGroup(nested.group, `${configPath("conditionConfig")}.group`, out);
    } else if (config.group !== undefined && !hasConditionExpression(config)) {
      scanGroup(config.group, configPath("group"), out);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Node format normalization
// ---------------------------------------------------------------------------

/**
 * Detect whether a node.type is a specific step type rather than the generic "trigger"/"action".
 * Step types use slash (e.g. "web3/read-contract") or colon (e.g. "web3:read-contract") separators.
 */
function isSpecificStepType(nodeType: string): boolean {
  return nodeType.includes("/") || nodeType.includes(":");
}

/** Normalize colon-separated step types to slash-separated (web3:read-contract -> web3/read-contract) */
function normalizeStepType(stepType: string): string {
  return stepType.replace(":", "/");
}

/** Determine if a node is a trigger based on various format signals */
function isTriggerNode(node: Record<string, unknown>): boolean {
  if (node.type === "trigger") {
    return true;
  }

  const typeStr = String(node.type ?? "");
  if (
    typeStr === "Schedule" ||
    typeStr.toLowerCase().includes("trigger") ||
    typeStr === "system:schedule" ||
    typeStr === "system/schedule"
  ) {
    return true;
  }

  const data = node.data as Record<string, unknown> | undefined;
  if (data?.type === "trigger") {
    return true;
  }
  const config = data?.config as Record<string, unknown> | undefined;
  if (config?.triggerType !== undefined) {
    return true;
  }

  return false;
}

/**
 * Extract config from a data object where config fields may be at the root level
 * instead of nested inside data.config.
 */
function extractConfig(
  data: Record<string, unknown>,
  existingConfig: Record<string, unknown> | undefined
): Record<string, unknown> {
  const config: Record<string, unknown> = { ...existingConfig };

  // Move any unknown fields from data root into config
  for (const [key, value] of Object.entries(data)) {
    if (!KNOWN_DATA_FIELDS.has(key) && value !== undefined) {
      config[key] = value;
    }
  }

  return config;
}

/** The node's config before normalization: data.config plus the fields misplaced at the data root */
function buildRawConfig(
  raw: Record<string, unknown>,
  rawData: Record<string, unknown>,
  isTrigger: boolean
): Record<string, unknown> {
  const nodeType = String(raw.type ?? "action");

  // Build config: start with existing data.config, then pick up misplaced root-level fields
  let existingConfig = (rawData.config ?? {}) as Record<string, unknown>;

  // If node.type is a specific step type, move it into config.actionType
  if (!isTrigger && isSpecificStepType(nodeType)) {
    const normalized = normalizeStepType(nodeType);
    if (!existingConfig.actionType) {
      existingConfig = { ...existingConfig, actionType: normalized };
    }
  }

  // If the node type is "Schedule" (format 3 trigger), ensure triggerType is set
  if (isTrigger && nodeType === "Schedule" && !existingConfig.triggerType) {
    existingConfig = { ...existingConfig, triggerType: "Schedule" };
  }

  // Extract misplaced config fields from data root level into config
  return extractConfig(rawData, existingConfig);
}

function sanitizeNode(
  raw: Record<string, unknown>,
  keepWeb3Connection = false
): Record<string, unknown> {
  const rawData = (raw.data ?? {}) as Record<string, unknown>;
  const isTrigger = isTriggerNode(raw);
  const canonicalType = isTrigger ? "trigger" : "action";
  const rawConfig = buildRawConfig(raw, rawData, isTrigger);

  // Normalize condition config for Condition nodes (fix ids, operators, field names)
  const normalizedConfig = normalizeConditionConfig(
    rawConfig,
    String(raw.id ?? "")
  );
  const config =
    isTrigger || keepWeb3Connection
      ? normalizedConfig
      : withoutIgnoredWeb3Connection(normalizedConfig);

  // Build clean data object
  const data: Record<string, unknown> = {
    label: rawData.label ?? "",
    type: canonicalType,
    config,
    // A run view's own states (such as "not-included") are never stored.
    status: isSavedNodeStatus(rawData.status) ? rawData.status : "idle",
  };

  if (rawData.description !== undefined) {
    data.description = rawData.description;
  }
  if (rawData.enabled !== undefined) {
    data.enabled = rawData.enabled;
  }

  // Build clean node with only known fields
  const node: Record<string, unknown> = {
    id: raw.id,
    type: canonicalType,
    data,
  };

  // Preserve position if provided (strip to just x/y)
  if (raw.position !== undefined && raw.position !== null) {
    const pos = raw.position as Record<string, unknown>;
    node.position = {
      x: typeof pos.x === "number" ? pos.x : 0,
      y: typeof pos.y === "number" ? pos.y : 0,
    };
  } else {
    node.position = { x: 0, y: 0 };
  }

  return node;
}

function sanitizeEdge(raw: Record<string, unknown>): Record<string, unknown> {
  const edge: Record<string, unknown> = {
    id: raw.id,
    source: raw.source,
    target: raw.target,
  };

  // Preserve optional known fields
  if (raw.type !== undefined) {
    edge.type = raw.type;
  }
  if (raw.sourceHandle !== undefined) {
    edge.sourceHandle = raw.sourceHandle;
  }
  if (raw.targetHandle !== undefined) {
    edge.targetHandle = raw.targetHandle;
  }
  if (raw.label !== undefined) {
    edge.label = raw.label;
  }
  if (raw.data !== undefined) {
    edge.data = raw.data;
  }

  return edge;
}

// ---------------------------------------------------------------------------
// Auto-layout
// ---------------------------------------------------------------------------

/** Check if all nodes are at the same position (e.g. all at origin), meaning no layout was provided */
function needsAutoLayout(sanitizedNodes: Record<string, unknown>[]): boolean {
  if (sanitizedNodes.length <= 1) {
    return false;
  }
  const firstPos = sanitizedNodes[0].position as { x: number; y: number };
  return sanitizedNodes.every((n) => {
    const pos = n.position as { x: number; y: number };
    return pos.x === firstPos.x && pos.y === firstPos.y;
  });
}

/**
 * The nodes in the sanitized shape but with every Web3 Connection kept, so a
 * save can tell a value it sends from one already stored.
 */
export function sanitizeNodesKeepingWeb3Connection(
  nodes: Record<string, unknown>[]
): Record<string, unknown>[] {
  return nodes.map((node) => sanitizeNode(node, true));
}

/**
 * Sanitize workflow nodes and edges, stripping React Flow UI state and normalizing
 * inconsistent MCP/AI-generated node formats to the canonical structure.
 */
export function sanitizeWorkflowData(
  nodes: Record<string, unknown>[],
  edges: Record<string, unknown>[]
): {
  nodes: Record<string, unknown>[];
  edges: Record<string, unknown>[];
} {
  const sanitizedNodes = nodes.map((node) => sanitizeNode(node));
  const sanitizedEdges = edges.map(sanitizeEdge);

  // Apply auto-layout when no meaningful positions were provided
  if (needsAutoLayout(sanitizedNodes)) {
    const positions = computeAutoLayout(
      sanitizedNodes as Node[],
      sanitizedEdges as Edge[]
    );
    for (const node of sanitizedNodes) {
      const pos = positions.get(node.id as string);
      if (pos) {
        node.position = pos;
      }
    }
  }

  return {
    nodes: sanitizedNodes,
    edges: sanitizedEdges,
  };
}
