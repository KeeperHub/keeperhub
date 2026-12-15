import { ADDRESS_BOOK_SELECTION_KEY } from "@/lib/address-book-selection";
import { actionRequiresCredentials } from "@/lib/integration-helpers";
import { systemActionToggleKeys } from "@/lib/mcp/workflow-schema-constants";
import {
  isSolidityArrayType,
  normalizeProtocolArrayValue,
  solidityArrayItemType,
} from "@/lib/protocol-array-value";
import { SENDER_NOT_CHOSEN } from "@/lib/safe/sender-not-chosen";
import { stableStringify } from "@/lib/stable-json";
import { isBoolLiteral, isToggleValue, switchRefusal } from "@/lib/utils";
import { stripControlChars } from "@/lib/utils/control-chars";
import { cutText } from "@/lib/utils/cut-text";
import { EVM_ADDRESS_RE } from "@/lib/web3/address";
import { BUNDLE_SETTING_KEYS } from "@/lib/web3/bundles/settings";
import { SEND_MODE_KEY } from "@/lib/web3/send-mode";
import {
  checkSolidityValue,
  HEX_BYTES_PATTERN,
  INTEGER_PATTERN,
  UNSIGNED_INTEGER_PATTERN,
} from "@/lib/web3/solidity-values";
import {
  RUN_ON_MISSED_SLOT_LABEL,
  SKIP_IF_RUNNING_LABEL,
} from "@/lib/workflow/block-trigger-switches";
import { BUILTIN_NODE_ID } from "@/lib/workflow/editor/builtin-variables";
import {
  evaluateShowWhen,
  type ShowWhen,
} from "@/lib/workflow/editor/show-when";
import {
  SYSTEM_ACTION_TYPES as SYSTEM_ACTION_TYPE_LIST,
  type SystemActionType,
} from "@/lib/workflow/executor/system-action-types";
import {
  workflowConditions,
  workflowRegexIssue,
} from "@/lib/workflow/nodes/condition/validator";
import {
  sanitizeNodeId,
  valueContainsTemplate,
} from "@/lib/workflow/template-ref";
import { strayValueParts } from "@/lib/workflow/validation/stray-toggle-value";
import {
  actionTakesSafeSender,
  actionTakesWeb3Connection,
  fixedSenderNote,
  isUnsetWeb3Connection,
  stepTakesWeb3Connection,
  WEB3_CONNECTION_KEY,
  web3ConnectionProblem,
} from "@/lib/workflow/web3-connection";
import {
  type ActionConfigField,
  type ActionConfigFieldBase,
  findActionById,
  getAllActions,
  getIntegration,
  isDefaultOnToggleField,
  isDisplayOnlyField,
  isToggleField,
} from "@/plugins/registry";

// Built from the shared union so this validator, the executor dispatch table,
// and the egress map cannot drift apart when a system action is added.
const SYSTEM_ACTION_TYPES = new Set<string>(SYSTEM_ACTION_TYPE_LIST);

const RESERVED_CONFIG_KEYS = new Set([
  "actionType",
  "integrationId",
  ADDRESS_BOOK_SELECTION_KEY,
  "usePrivateMempool",
  "strict",
  // UI-only state written by the abi-with-auto-fetch field renderer
  // (components/workflow/config/abi-with-auto-fetch-field.tsx). Persisted on
  // every action that uses that field type so the form remembers the user's
  // manual-vs-fetched ABI toggle across reloads. The step runtime never reads
  // it.
  "useManualAbi",
]);

const DECIMAL_PATTERN = /^\d+(?:\.\d+)?$/;
const FIXED_ARRAY_LENGTH_PATTERN = /\[(\d+)]$/;
// The `nodes[N]` prefix the validator writes into every issue path, used to
// tell two nodes apart when neither carries an id.
const NODE_PATH_PREFIX_PATTERN = /^nodes\[\d+]/;

// Maximum characters for a node label rendered into the top-level message.
// Matches the 500-char cap in export-schema.ts but shorter for readability.
const NODE_LABEL_MAX_CHARS = 100;

// An UNKNOWN_FIELD issue carries a config key the caller chose, so field names
// are sanitised on the same path as labels, with a tighter cap.
const FIELD_NAME_MAX_CHARS = 40;
// How much of an action's cross-field message the summary quotes.
const DETAIL_MAX_CHARS = 200;
const TRAILING_PERIOD = /\.$/;

// Per-node field names rendered into the message before it elides the rest.
const SUMMARY_FIELDS_PER_NODE = 3;

// Which names survive the cap. The validator emits every UNKNOWN_FIELD before
// any MISSING_REQUIRED_FIELD, so in emission order a node with a few stray
// keys elides the very field that blocks the save. Rank the blocking codes
// first; ties keep emission order, since the sort is stable.
const SUMMARY_NAME_PRIORITY: Record<ActionConfigValidationIssueCode, number> = {
  INVALID_NODE_ID: 0,
  INVALID_ACTION_TYPE: 0,
  UNKNOWN_ACTION_TYPE: 0,
  MISSING_REQUIRED_FIELD: 1,
  INVALID_FIELD_TYPE: 1,
  INVALID_FIELD_VALUE: 1,
  UNKNOWN_FIELD: 2,
};

function sanitiseSummaryText(
  text: string,
  maxChars: number,
  { keepParens = false } = {}
): string {
  // The text is interpolated into a single-line summary, so nothing
  // whitespace-like survives, and a removed character leaves a space rather
  // than joining the words either side of it into one.
  let stripped = stripControlChars(text, { replacement: " " });
  // Escape format delimiters to prevent malicious text from rendering a
  // convincing fake entry in the summary. Every entry starts with a double
  // quote, so a reason may keep its parentheses (regex advice needs them).
  stripped = stripped.replace(/"/g, "'");
  if (!keepParens) {
    stripped = stripped.replace(/\(/g, "[").replace(/\)/g, "]");
  }
  stripped = stripped.trim();
  if (stripped.length > maxChars) {
    return `${cutText(stripped, maxChars - 3)}...`;
  }
  return stripped;
}

function fixedArrayLength(
  solidityType: string | undefined
): number | undefined {
  if (!solidityType) {
    return undefined;
  }
  const match = solidityType.match(FIXED_ARRAY_LENGTH_PATTERN);
  return match ? Number(match[1]) : undefined;
}

function arrayValueHasExpectedLength(
  value: unknown,
  solidityType: string | undefined
): boolean {
  const expectedLength = fixedArrayLength(solidityType);
  if (expectedLength === undefined || valueContainsTemplate(value)) {
    return true;
  }
  const parsed = normalizeProtocolArrayValue(value, solidityType);
  return Array.isArray(parsed) && parsed.length === expectedLength;
}

// The scalar item types checkSolidityValue decides. A tuple or any other
// type it has no shape for is left to the encoder.
const CHECKED_ITEM_TYPE_RE = /^(?:address|bool|string|(?:u?int|bytes)\d*)$/;

function arrayItemMatchesType(item: unknown, itemType: string): boolean {
  if (valueContainsTemplate(item)) {
    return true;
  }
  if (!CHECKED_ITEM_TYPE_RE.test(itemType)) {
    return true;
  }
  return checkSolidityValue(itemType, String(item)).valid;
}

// A value stored before array inputs had a structured editor: one scalar for
// the whole array, or a comma-separated list. normalizeProtocolArrayValue
// reads both as an array, so rejecting the shape here would make a config
// that saved yesterday unsaveable today over a field the user never touched.
function isLegacyScalarArrayShape(value: unknown): boolean {
  return (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  );
}

// The shape above is accepted, but the elements are still checked against the
// item type. That is the check these fields had before every type ending in
// `]` was mapped to protocol-array.
function arrayElementsMatchItemType(
  value: unknown,
  solidityType: string | undefined
): boolean {
  if (!isSolidityArrayType(solidityType)) {
    return true;
  }
  const normalised = normalizeProtocolArrayValue(value, solidityType);
  if (!Array.isArray(normalised)) {
    return true;
  }
  const itemType = solidityArrayItemType(solidityType);
  return normalised.every((item) => arrayItemMatchesType(item, itemType));
}

function sanitiseNodeLabel(label: string): string {
  return sanitiseSummaryText(label, NODE_LABEL_MAX_CHARS);
}

// A node label is rendered inside quotes, so escaping `"` is enough to stop it
// forging a neighbouring entry. A field name is rendered bare, separated only
// by commas and elided with `+N more`, so those two characters are its
// delimiters and a caller-supplied config key must not contain either.
function sanitiseFieldName(field: string): string {
  return sanitiseSummaryText(field.replace(/[,+]/g, " "), FIELD_NAME_MAX_CHARS);
}

export type ActionConfigValidationIssueCode =
  | "INVALID_NODE_ID"
  | "INVALID_ACTION_TYPE"
  | "UNKNOWN_ACTION_TYPE"
  | "UNKNOWN_FIELD"
  | "MISSING_REQUIRED_FIELD"
  | "INVALID_FIELD_TYPE"
  | "INVALID_FIELD_VALUE";

export type ActionConfigValidationIssue = {
  code: ActionConfigValidationIssueCode;
  path: string;
  message: string;
  actionType?: string;
  field?: string;
  expected?: string;
  received?: unknown;
  nodeId?: string;
  nodeLabel?: string;
  suggestion?: string;
};

export type ActionConfigValidationResult = {
  valid: boolean;
  issues: ActionConfigValidationIssue[];
};

export type WorkflowNodeForValidation = {
  id?: unknown;
  type?: unknown;
  data?: {
    type?: unknown;
    label?: unknown;
    config?: Record<string, unknown>;
  };
};

// `reason`, when given, is the message shown to the builder.
type FieldCheckResult =
  | { valid: true }
  | { valid: false; expected: string; received: unknown; reason?: string };

function isSystemActionType(value: string): value is SystemActionType {
  return SYSTEM_ACTION_TYPES.has(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isActionNode(node: WorkflowNodeForValidation): boolean {
  return node.type === "action" || node.data?.type === "action";
}

function nodeIdentity(
  node: WorkflowNodeForValidation,
  fallback: string
): { nodeId?: string; nodeLabel?: string } {
  const nodeId =
    typeof node.id === "string" && node.id !== "" ? node.id : undefined;
  const rawLabel = node.data?.label;
  const nodeLabel =
    typeof rawLabel === "string" && rawLabel !== "" ? rawLabel : nodeId;
  return {
    nodeId,
    nodeLabel: nodeLabel ?? fallback,
  };
}

// Best-effort "did you mean" for a mistyped actionType. Matches system action
// types (e.g. "condition" -> "Condition") and plugin action ids
// case-insensitively. Returns undefined when the input is empty.
let _candidateSet: Set<string> | undefined;
function suggestActionType(input: string): string | undefined {
  const normalized = input.trim().toLowerCase();
  if (!normalized) {
    return undefined;
  }
  if (!_candidateSet) {
    _candidateSet = new Set<string>();
    for (const action of getAllActions()) {
      _candidateSet.add(action.id);
    }
    for (const systemActionType of SYSTEM_ACTION_TYPES) {
      _candidateSet.add(systemActionType);
    }
  }
  for (const candidate of _candidateSet) {
    if (candidate.toLowerCase() === normalized) {
      return candidate;
    }
  }
  return undefined;
}

const BUNDLE_SETTING_KEY_SET: ReadonlySet<string> = new Set(
  Object.values(BUNDLE_SETTING_KEYS)
);

function isMissingRequiredValue(value: unknown): boolean {
  return value === undefined || value === null || value === "";
}

// Each list builder entry carries the fields its standalone node requires, so
// an incomplete entry is never silently optional. A call's Network is required
// only where the row renders its own selector (not with hideNetworkColumn).
type ListEntryRequiredField = { key: string; label: string };

const BATCH_CALL_REQUIRED_FIELDS: ListEntryRequiredField[] = [
  { key: "contractAddress", label: "Contract Address" },
  { key: "abi", label: "Contract ABI" },
  { key: "abiFunction", label: "Function" },
];

const EVENT_QUERY_REQUIRED_FIELDS: ListEntryRequiredField[] = [
  { key: "contractAddress", label: "Contract Address" },
  { key: "abi", label: "Contract ABI" },
  { key: "eventName", label: "Event" },
];

function listEntrySpec(
  field: ActionConfigFieldBase
): { entryLabel: string; required: ListEntryRequiredField[] } | undefined {
  if (field.type === "call-list-builder") {
    return {
      entryLabel: "Call",
      required: field.hideNetworkColumn
        ? BATCH_CALL_REQUIRED_FIELDS
        : [...BATCH_CALL_REQUIRED_FIELDS, { key: "network", label: "Network" }],
    };
  }
  if (field.type === "event-list-builder") {
    return { entryLabel: "Event", required: EVENT_QUERY_REQUIRED_FIELDS };
  }
  return;
}

function parseListEntries(value: unknown): Record<string, unknown>[] {
  const parsed = Array.isArray(value) ? value : safeParseJsonArray(value);
  return parsed.filter(isRecord);
}

function safeParseJsonArray(value: unknown): unknown[] {
  if (typeof value !== "string" || value.trim() === "") {
    return [];
  }
  try {
    const result: unknown = JSON.parse(value);
    return Array.isArray(result) ? result : [];
  } catch {
    return [];
  }
}

type ListEntryMissingField = {
  entryIndex: number;
  // "Call" or "Event", as the editor labels each row.
  entryLabel: string;
  fieldKey: string;
  fieldLabel: string;
};

export function getMissingListEntryFields(
  field: ActionConfigFieldBase,
  value: unknown
): ListEntryMissingField[] {
  const spec = listEntrySpec(field);
  if (!spec) {
    return [];
  }
  const missing: ListEntryMissingField[] = [];
  for (const [entryIndex, entry] of parseListEntries(value).entries()) {
    for (const { key, label } of spec.required) {
      if (isMissingRequiredValue(entry[key])) {
        missing.push({
          entryIndex,
          entryLabel: spec.entryLabel,
          fieldKey: key,
          fieldLabel: label,
        });
      }
    }
  }
  return missing;
}

function flattenConfigFields(
  fields: ActionConfigField[]
): ActionConfigFieldBase[] {
  const flattened: ActionConfigFieldBase[] = [];

  for (const field of fields) {
    if (field.type === "group") {
      flattened.push(...flattenConfigFields(field.fields));
      continue;
    }
    flattened.push(field);
  }

  return flattened;
}

function isJsonArrayString(value: unknown): boolean {
  if (typeof value !== "string") {
    return false;
  }
  try {
    return Array.isArray(JSON.parse(value));
  } catch {
    return false;
  }
}

function isJsonObjectString(value: unknown): boolean {
  if (typeof value !== "string") {
    return false;
  }
  const trimmed = value.trim();
  if (trimmed === "") {
    return true;
  }
  try {
    const parsed = JSON.parse(trimmed);
    return (
      typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
    );
  } catch {
    return false;
  }
}

function isJsonArrayOrObjectString(value: unknown): boolean {
  if (typeof value !== "string") {
    return false;
  }
  const trimmed = value.trim();
  if (trimmed === "") {
    return true;
  }
  try {
    const parsed = JSON.parse(trimmed);
    return (
      Array.isArray(parsed) || (typeof parsed === "object" && parsed !== null)
    );
  } catch {
    return false;
  }
}

// Legacy field keys that older workflows persisted before a field rename.
// They are accepted on save (treated as the canonical key for validation) so
// users can re-save existing workflows that contain the legacy shape. The
// runtime is responsible for normalizing aliases when it reads the config.
const LEGACY_FIELD_ALIASES: Record<string, Record<string, string>> = {
  "web3/read-contract": { functionName: "abiFunction", args: "functionArgs" },
  "web3/write-contract": { functionName: "abiFunction", args: "functionArgs" },
};

// Legacy config keys that don't map to a canonical field but should not be
// rejected on save. Typically these are leftovers from a sibling action's
// form state (e.g. an editor session that started as batch-read-contract and
// was switched to query-transactions persisted batch-read's `inputMode` /
// `batchSize`) or fields that were removed during a refactor. The runtime
// ignores them; the validator must too, otherwise legacy / cross-org imports
// can't be saved.
const LEGACY_IGNORED_FIELDS: Record<string, Set<string>> = {
  "web3/query-transactions": new Set(["inputMode", "batchSize"]),
  "web3/query-events": new Set(["inputMode", "batchSize"]),
  // The editor persists the resolved function signature (for overloaded-
  // function disambiguation); the runtime recomputes it and never reads it
  // from config, so it must not block a save.
  "web3/read-contract": new Set(["abiFunctionKey"]),
  "web3/write-contract": new Set(["abiFunctionKey"]),
};

function getLegacyAliasMap(actionType: string): Record<string, string> {
  return LEGACY_FIELD_ALIASES[actionType] ?? {};
}

function isLegacyIgnoredField(actionType: string, key: string): boolean {
  return LEGACY_IGNORED_FIELDS[actionType]?.has(key) ?? false;
}

// UI-only companion metadata carries one of these prefixes (a datetime field's
// display timezone `_tz_<key>`, event/protocol picker state). The step runtime
// never reads them, so they are tolerated by config validation. An `_`-prefixed
// key outside this set still surfaces as UNKNOWN_FIELD so a typo does not pass
// silently.
const METADATA_KEY_PREFIXES = ["_tz_", "_event", "_protocol"] as const;

function isMetadataKey(key: string): boolean {
  return METADATA_KEY_PREFIXES.some((prefix) => key.startsWith(prefix));
}

// A picked Web3 Connection alone does not make a draft step a filled-in one.
function isNonParamKey(actionType: string, key: string): boolean {
  return (
    RESERVED_CONFIG_KEYS.has(key) ||
    isMetadataKey(key) ||
    (key === WEB3_CONNECTION_KEY && actionTakesWeb3Connection(actionType))
  );
}

// Whether a config key is accepted for the given action. Mirrors the
// UNKNOWN_FIELD check in validateWorkflowActionConfigs so the editor can prune
// cross-action leftovers before save with the same allowlist the server uses.
// Unknown action types return true; that case is reported separately.
export function isKnownConfigKeyForAction(
  actionType: string,
  key: string
): boolean {
  if (RESERVED_CONFIG_KEYS.has(key)) {
    return true;
  }
  if (key === WEB3_CONNECTION_KEY) {
    return actionTakesWeb3Connection(actionType);
  }
  const action = findActionById(actionType);
  if (!action) {
    return true;
  }
  const fieldKeys = new Set(
    flattenConfigFields(action.configFields).map((field) => field.key)
  );
  if (fieldKeys.has(key)) {
    return true;
  }
  const aliasMap = getLegacyAliasMap(actionType);
  if (aliasMap[key] && fieldKeys.has(aliasMap[key])) {
    return true;
  }
  return isLegacyIgnoredField(actionType, key);
}

/** A bool field value save accepts; the editor's bool field uses it too. */
export function isSavableBoolValue(value: unknown): boolean {
  return isBoolLiteral(value) || valueContainsTemplate(value);
}

// A field value echoed in `received` is the caller's own input; long text is
// cut and a large list or object is described rather than sent back whole.
const RECEIVED_MAX_CHARS = 200;
// 100 entries already serialise past 200 characters ("[0,0,...]").
const RECEIVED_MAX_ENTRIES = 100;

function capReceived(value: unknown): unknown {
  if (typeof value === "string") {
    return value.length > RECEIVED_MAX_CHARS
      ? `${cutText(value, RECEIVED_MAX_CHARS)}...`
      : value;
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }
  const description = Array.isArray(value)
    ? `[a list of ${value.length}]`
    : "[an object]";
  // Top-level entry count first, so a list with many entries is not
  // serialised just to measure it; a short one is, once.
  const entries = Array.isArray(value)
    ? value.length
    : Object.keys(value).length;
  if (entries >= RECEIVED_MAX_ENTRIES) {
    return description;
  }
  try {
    const size = JSON.stringify(value)?.length ?? 0;
    return size > RECEIVED_MAX_CHARS ? description : value;
  } catch {
    return description;
  }
}

function validateStringLike(value: unknown): boolean {
  return typeof value === "string" || typeof value === "number";
}

// Why a toggle refuses a value, the same words for every toggle.
function toggleRefusal(label: string, value: unknown): string {
  return valueContainsTemplate(value)
    ? `${label} does not take a template, only true or false.`
    : switchRefusal(label, value);
}

// A toggle has no template mode in the editor, and a template could let the
// data it reads switch gas sponsorship or fail-on-error off.
function toggleIssue(
  path: string,
  actionType: string,
  field: { key: string; label?: string },
  value: unknown,
  identity: { nodeId?: string; nodeLabel?: string }
): ActionConfigValidationIssue {
  return {
    code: "INVALID_FIELD_VALUE",
    path,
    actionType,
    field: field.key,
    nodeId: identity.nodeId,
    nodeLabel: identity.nodeLabel,
    expected: "boolean",
    received: capReceived(value),
    message: toggleRefusal(field.label ?? field.key, value),
  };
}

// Block Trigger switches; the network decides whether one is used, not save.
const BLOCK_TRIGGER_TOGGLES = [
  { key: "skipIfRunning", label: SKIP_IF_RUNNING_LABEL },
  { key: "runOnMissedSlot", label: RUN_ON_MISSED_SLOT_LABEL },
] as const;

function blockTriggerToggleIssues(
  node: WorkflowNodeForValidation,
  nodeIndex: number
): ActionConfigValidationIssue[] {
  const config = node.data?.config;
  if (
    !(
      node.data?.type === "trigger" &&
      isRecord(config) &&
      config.triggerType === "Block"
    )
  ) {
    return [];
  }
  return BLOCK_TRIGGER_TOGGLES.filter(
    (toggle) => !isToggleValue(config[toggle.key])
  ).map((toggle) =>
    toggleIssue(
      `nodes[${nodeIndex}].data.config.${toggle.key}`,
      "Block",
      toggle,
      config[toggle.key],
      nodeIdentity(node, `nodes[${nodeIndex}]`)
    )
  );
}

// Node id -> a field read from each node: its config or its label.
function nodesById<T>(
  nodes: readonly unknown[],
  read: (data: Record<string, unknown>) => T | undefined
): Map<string, T> {
  const byId = new Map<string, T>();
  for (const node of nodes) {
    if (isRecord(node) && typeof node.id === "string" && isRecord(node.data)) {
      const value = read(node.data);
      if (value !== undefined) {
        byId.set(node.id, value);
      }
    }
  }
  return byId;
}

// What a node is and runs, e.g. "action:HTTP Request" or "trigger:Webhook".
function nodeKind(data: Record<string, unknown>): string {
  const config = isRecord(data.config) ? data.config : {};
  return data.type === "trigger"
    ? `trigger:${String(config.triggerType)}`
    : `action:${String(config.actionType)}`;
}

type KeptStray = (
  node: { id?: unknown },
  config: Record<string, unknown>,
  field: { key: string; type?: string; showWhen?: ShowWhen }
) => boolean;

type NodeIndex = {
  configs: Map<string, Record<string, unknown>>;
  // Output key -> "id=kind" of every node whose output is stored under it.
  kinds: Map<string, Set<string>>;
};

function indexNodes(nodes: readonly unknown[]): NodeIndex {
  const kinds = new Map<string, Set<string>>();
  // The run stores the built-in variables under their own key before any node.
  const entries: [string, string][] = [
    [BUILTIN_NODE_ID, "system"],
    ...nodesById(nodes, nodeKind),
  ];
  for (const [id, kind] of entries) {
    const key = sanitizeNodeId(id);
    kinds.set(key, (kinds.get(key) ?? new Set()).add(`${id}=${kind}`));
  }
  return {
    configs: nodesById(nodes, (data) =>
      isRecord(data.config) ? data.config : undefined
    ),
    kinds,
  };
}

// The nodes a reference reads (id and kind), as one comparable string.
function kindsRead(index: NodeIndex, key: string): string {
  return [...(index.kinds.get(key) ?? [])].sort().join("|");
}

// Same text and references; each reference now reads the same nodes (id and
// kind) as when saved, or nothing.
function sameStrayText(
  was: string,
  value: string,
  saved: NodeIndex,
  current: NodeIndex
): boolean {
  const parts = strayValueParts(value);
  if (
    !parts ||
    JSON.stringify(strayValueParts(was)) !== JSON.stringify(parts)
  ) {
    return false;
  }
  return parts.every((part) => {
    if (!("reads" in part)) {
      return true;
    }
    const before = kindsRead(saved, part.reads);
    const now = kindsRead(current, part.reads);
    return now === "" || now === before;
  });
}

// Lets a toggle keep the stray value it was saved with, so older workflows
// keep saving; same node and action, text or a number, plain switch shown.
function keptStrayMatcher(
  nodes: readonly unknown[],
  savedNodes: readonly unknown[] | undefined
): KeptStray {
  if (!savedNodes) {
    return () => false;
  }
  const saved = indexNodes(savedNodes);
  const current = indexNodes(nodes);
  const idCounts = new Map<string, number>();
  for (const node of nodes) {
    if (isRecord(node) && typeof node.id === "string") {
      idCounts.set(node.id, (idCounts.get(node.id) ?? 0) + 1);
    }
  }
  return (node, config, field) => {
    const value = config[field.key];
    const before =
      typeof node.id === "string" && idCounts.get(node.id) === 1
        ? saved.configs.get(node.id)
        : undefined;
    if (
      before === undefined ||
      isToggleValue(value) ||
      before.actionType !== config.actionType ||
      !Object.hasOwn(before, field.key) ||
      (field.type === "switch" && !evaluateShowWhen(field.showWhen, before))
    ) {
      return false;
    }
    const was = before[field.key];
    if (typeof was === "string" && typeof value === "string") {
      return sameStrayText(was, value, saved, current);
    }
    return typeof was === "number" && Object.is(was, value);
  };
}

// "refuse" a default-on toggle holding neither on nor off, even when its
// condition fails, as the step still reads it. A plain switch goes through
// the usual "check", shown fields only. A `hidden` field is skipped: the form
// never shows it, so a value there could not be fixed.
function toggleVerdict(
  field: ActionConfigFieldBase,
  value: unknown,
  keptAsSaved: boolean
): "refuse" | "skip" | "check" {
  if (field.hidden || keptAsSaved) {
    return "skip";
  }
  if (isDefaultOnToggleField(field.type)) {
    return isToggleValue(value) ? "skip" : "refuse";
  }
  return "check";
}

function validateFieldValue(
  field: ActionConfigFieldBase,
  value: unknown
): FieldCheckResult {
  if (isMissingRequiredValue(value)) {
    return { valid: true };
  }

  // A literal-only field takes the author's own typed value, never a
  // template: a template would let an earlier step's output (or whoever
  // supplied the workflow this was copied from) set the value at run
  // time. Checked before the per-type rules because several of them
  // accept templates as uncheckable-at-save.
  if (field.literalOnly && valueContainsTemplate(value)) {
    return {
      valid: false,
      expected: "a literal value",
      received: value,
      reason: `${field.label} must be typed as a literal value, not a template: it bounds or directs a payment, so the author of this workflow has to set it themselves.`,
    };
  }

  switch (field.type) {
    case "number":
      return typeof value === "number" || DECIMAL_PATTERN.test(String(value))
        ? { valid: true }
        : { valid: false, expected: "number", received: value };
    case "select":
      if (!validateStringLike(value)) {
        return { valid: false, expected: "select option", received: value };
      }
      // A template resolves at run time, so its text is never one of the
      // options and cannot be checked here. That is only allowed where the
      // field opted in: a select's options are a promise to the step, and
      // waiving it for every select in the product would let a template steer
      // fields like robinhood's buy/sell `side`, which treats anything that
      // is not "buy" as a sell.
      if (
        field.options &&
        field.options.length > 0 &&
        !(field.allowTemplate && valueContainsTemplate(value)) &&
        !field.options.some((option) => option.value === String(value))
      ) {
        return {
          valid: false,
          expected: field.options.map((option) => option.value).join(" | "),
          received: value,
        };
      }
      return { valid: true };
    case "chain-select":
      if (!validateStringLike(value)) {
        return { valid: false, expected: "chain id", received: value };
      }
      if (
        field.allowedChainIds &&
        field.allowedChainIds.length > 0 &&
        !field.allowedChainIds.includes(String(value))
      ) {
        return {
          valid: false,
          expected: field.allowedChainIds.join(" | "),
          received: value,
        };
      }
      return { valid: true };
    case "protocol-address":
      return typeof value === "string" &&
        (valueContainsTemplate(value) || EVM_ADDRESS_RE.test(value))
        ? { valid: true }
        : { valid: false, expected: "address", received: value };
    case "protocol-uint":
      return typeof value === "string" &&
        (valueContainsTemplate(value) || UNSIGNED_INTEGER_PATTERN.test(value))
        ? { valid: true }
        : {
            valid: false,
            expected: field.solidityType ?? "uint",
            received: value,
          };
    case "protocol-int":
      return typeof value === "string" &&
        (valueContainsTemplate(value) || INTEGER_PATTERN.test(value))
        ? { valid: true }
        : {
            valid: false,
            expected: field.solidityType ?? "int",
            received: value,
          };
    // A plain switch has no template mode in the editor, and its step takes
    // only true or false.
    case "switch":
      return isToggleValue(value)
        ? { valid: true }
        : {
            valid: false,
            expected: "boolean",
            received: value,
            reason: toggleRefusal(field.label, value),
          };
    case "protocol-bool":
      return isSavableBoolValue(value)
        ? { valid: true }
        : { valid: false, expected: "boolean", received: value };
    case "protocol-bytes":
      return typeof value === "string" &&
        (valueContainsTemplate(value) || HEX_BYTES_PATTERN.test(value))
        ? { valid: true }
        : {
            valid: false,
            expected: field.solidityType ?? "bytes",
            received: value,
          };
    case "protocol-eth-value":
      return typeof value === "string" &&
        (valueContainsTemplate(value) || DECIMAL_PATTERN.test(value))
        ? { valid: true }
        : { valid: false, expected: "decimal ETH amount", received: value };
    case "protocol-array": {
      const isStructured = Array.isArray(value) || isJsonArrayString(value);
      if (
        !(
          isStructured ||
          valueContainsTemplate(value) ||
          isLegacyScalarArrayShape(value)
        )
      ) {
        return {
          valid: false,
          expected: field.solidityType ?? "array",
          received: value,
        };
      }
      if (!arrayElementsMatchItemType(value, field.solidityType)) {
        return {
          valid: false,
          expected: field.solidityType ?? "array",
          received: value,
        };
      }
      // Enforced on a legacy scalar too: no protocol input declares a
      // fixed-size array, so a scalar in one can only arrive from a new write,
      // and this reads through the same normaliser the steps encode from.
      if (!arrayValueHasExpectedLength(value, field.solidityType)) {
        return {
          valid: false,
          expected: `${field.solidityType} with ${fixedArrayLength(field.solidityType)} items`,
          received: value,
        };
      }
      return { valid: true };
    }
    case "protocol-tuple-array":
      if (
        !(
          Array.isArray(value) ||
          valueContainsTemplate(value) ||
          isJsonArrayString(value)
        )
      ) {
        return {
          valid: false,
          expected: field.solidityType ?? "tuple[]",
          received: value,
        };
      }
      return arrayValueHasExpectedLength(value, field.solidityType)
        ? { valid: true }
        : {
            valid: false,
            expected: `${field.solidityType} with ${fixedArrayLength(field.solidityType)} items`,
            received: value,
          };
    case "json-editor":
    case "schema-builder":
    case "abi-function-args":
    case "call-list-builder":
    case "args-list-builder":
      return isRecord(value) ||
        Array.isArray(value) ||
        valueContainsTemplate(value) ||
        isJsonArrayOrObjectString(value)
        ? { valid: true }
        : { valid: false, expected: "object or array", received: value };
    case "event-list-builder":
      return Array.isArray(value) ||
        valueContainsTemplate(value) ||
        isJsonArrayString(value)
        ? { valid: true }
        : { valid: false, expected: "array", received: value };
    case "abi-event-args":
      // Keyed by indexed parameter name, so the step refuses an array.
      return isRecord(value) ||
        valueContainsTemplate(value) ||
        isJsonObjectString(value)
        ? { valid: true }
        : { valid: false, expected: "object", received: value };
    default:
      if (field.acceptsJsonArray && Array.isArray(value)) {
        return { valid: true };
      }
      if (field.isAddressField) {
        return typeof value === "string" &&
          (valueContainsTemplate(value) || EVM_ADDRESS_RE.test(value))
          ? { valid: true }
          : { valid: false, expected: "address", received: value };
      }
      return validateStringLike(value) || typeof value === "boolean"
        ? { valid: true }
        : { valid: false, expected: "string", received: value };
  }
}

/** The on/off toggle keys of an action, plugin or system. */
function toggleKeysOf(actionType: string): string[] {
  if (isSystemActionType(actionType)) {
    return systemActionToggleKeys(actionType);
  }
  const action = findActionById(actionType);
  return action
    ? flattenConfigFields(action.configFields)
        .filter((field) => isToggleField(field.type))
        .map((field) => field.key)
    : [];
}

/**
 * Unsets every stray toggle, hidden ones too, for a copy into another
 * organization, which must not keep one the way a save of the same workflow does.
 */
export function clearStrayToggles(
  nodes: Record<string, unknown>[]
): Record<string, unknown>[] {
  return nodes.map((node) => {
    const data = node.data;
    if (!(isRecord(data) && isRecord(data.config))) {
      return node;
    }
    const config = data.config;
    const actionType = config.actionType;
    if (typeof actionType !== "string") {
      return node;
    }
    const stray = toggleKeysOf(actionType).filter(
      (key) => !isToggleValue(config[key])
    );
    if (stray.length === 0) {
      return node;
    }
    const cleared = { ...config };
    for (const key of stray) {
      delete cleared[key];
    }
    return { ...node, data: { ...data, config: cleared } };
  });
}

/** The config keys an action marks as not to be carried into another
 * organization (field.clearOnForeignCopy). */
function foreignCopyKeysOf(actionType: string): string[] {
  if (isSystemActionType(actionType)) {
    return [];
  }
  const action = findActionById(actionType);
  return action
    ? flattenConfigFields(action.configFields)
        .filter((field) => field.clearOnForeignCopy)
        .map((field) => field.key)
    : [];
}

/**
 * Unsets every field marked clearOnForeignCopy, for a duplicate into
 * another organization or an import: the value was typed under a
 * different organization's authority (the Paid Request payee is the
 * case in point), so the copying author has to type it themselves
 * before the copy can act on it. Same-org duplicates keep the values;
 * this is only applied where the content crosses organizations.
 */
export function clearForeignCopyFields(
  nodes: Record<string, unknown>[]
): Record<string, unknown>[] {
  return nodes.map((node) => {
    const data = node.data;
    if (!(isRecord(data) && isRecord(data.config))) {
      return node;
    }
    const config = data.config;
    const actionType = config.actionType;
    if (typeof actionType !== "string") {
      return node;
    }
    const keys = foreignCopyKeysOf(actionType).filter((key) =>
      Object.hasOwn(config, key)
    );
    if (keys.length === 0) {
      return node;
    }
    const cleared = { ...config };
    for (const key of keys) {
      delete cleared[key];
    }
    return { ...node, data: { ...data, config: cleared } };
  });
}

/**
 * The keys clearForeignCopyFields unsets, per node index. A caller that
 * validates the cleared nodes passes this to validateWorkflowActionConfigs
 * as `clearedFields`, so a required field it cleared itself is not
 * reported missing on the very nodes it cleared it from.
 */
export function clearedForeignCopyKeys(
  nodes: readonly unknown[]
): Map<number, Set<string>> {
  const cleared = new Map<number, Set<string>>();
  for (const [index, node] of nodes.entries()) {
    if (!isRecord(node)) {
      continue;
    }
    const data = node.data;
    if (!isRecord(data)) {
      continue;
    }
    const config: unknown = data.config;
    if (!isRecord(config)) {
      continue;
    }
    const actionType = config.actionType;
    if (typeof actionType !== "string") {
      continue;
    }
    const keys = foreignCopyKeysOf(actionType).filter((key) =>
      Object.hasOwn(config, key)
    );
    if (keys.length > 0) {
      cleared.set(index, new Set(keys));
    }
  }
  return cleared;
}

export type ActionConfigValidationOptions = {
  // The workflow's nodes as stored, when an existing workflow is saved.
  savedNodes?: readonly unknown[];
  // Required fields the caller itself unset on these nodes before
  // validating, keyed by node index: the fields clearForeignCopyFields
  // cleared on an import. A required field the caller cleared is not
  // reported missing: the import has to save with it unset, because any
  // value in the file was cleared again on the way in, and the step
  // refuses to run until the author supplies it. Only the required check
  // is skipped; a value the author does supply is still checked.
  clearedFields?: ReadonlyMap<number, ReadonlySet<string>>;
  // Checks a Web3 Connection from an API key or OAuth caller.
  web3Connections?: NewWeb3ConnectionCheck;
  // An import, which keeps its file's needs-sender marks and leaves its own.
  fromImport?: boolean;
  // Steps whose id held needs-sender in a saved version of this workflow
  // (stepIdsMarkedInHistory), for the marks unkeptSenderMarkIds names.
  senderMarksInHistory?: ReadonlySet<string>;
};

type NewWeb3ConnectionCheck = {
  // The request's nodes in the sanitized shape with every Web3 Connection
  // kept (sanitizeNodesKeepingWeb3Connection), index for index.
  incomingNodes: readonly unknown[];
  // The stored nodes in the same shape.
  storedNodes?: readonly unknown[];
  // An editor session is not checked; the sanitizer drops ignored values.
  editorSession: boolean;
};

const EOA_NEEDS_EDITOR_MESSAGE =
  "Only someone in the editor can set or change a step that sends from the EOA; API and MCP callers can send a stored EOA step back exactly as stored, or use default or a Safe.";

const BATCH_EOA_NEEDS_EDITOR_MESSAGE =
  "Only someone in the editor can set or change a step that sends from the EOA; API and MCP callers can send a stored EOA step back exactly as stored, or use default.";

const DUPLICATE_NODE_ID_MESSAGE =
  "Another step has the same id; API and MCP callers must give each step its own id when one sets web3Connection.";

function nodeConfig(node: unknown): Record<string, unknown> | undefined {
  if (!isRecord(node)) {
    return;
  }
  const data = node.data;
  const config = isRecord(data) ? data.config : undefined;
  return isRecord(config) ? config : undefined;
}

type StoredStep = { config: Record<string, unknown>; disabled: boolean };

function isDisabledNode(node: Record<string, unknown>): boolean {
  return isRecord(node.data) && node.data.enabled === false;
}

// The first stored step for each node id.
function storedStepsById(
  storedNodes: readonly unknown[] | undefined
): Map<string, StoredStep> {
  const byId = new Map<string, StoredStep>();
  for (const node of storedNodes ?? []) {
    const config = nodeConfig(node);
    if (
      config &&
      isRecord(node) &&
      typeof node.id === "string" &&
      !byId.has(node.id)
    ) {
      byId.set(node.id, { config, disabled: isDisabledNode(node) });
    }
  }
  return byId;
}

const NEW_SENDER_MARK = {
  expected: 'empty, "default", "eoa" or "safe:<safeWalletId>"',
  message: `Needs a sender: pick one under Web3 Connection before saving. Only a copy or an import sets "${SENDER_NOT_CHOSEN}".`,
};

function holdsSenderMark(node: unknown): boolean {
  return nodeConfig(node)?.[WEB3_CONNECTION_KEY] === SENDER_NOT_CHOSEN;
}

/**
 * Ids of the incoming steps holding needs-sender that their stored step does
 * not hold: the ones a saved version of the workflow must vouch for.
 */
export function unkeptSenderMarkIds(
  nodes: readonly unknown[],
  savedNodes: readonly unknown[] | undefined
): string[] {
  const stored = storedStepsById(savedNodes);
  const duplicates = duplicateNodeIds(nodes);
  const ids: string[] = [];
  for (const node of nodes) {
    if (
      isRecord(node) &&
      typeof node.id === "string" &&
      !duplicates.has(node.id) &&
      holdsSenderMark(node) &&
      stored.get(node.id)?.config[WEB3_CONNECTION_KEY] !== SENDER_NOT_CHOSEN
    ) {
      ids.push(node.id);
    }
  }
  return ids;
}

// Only a copy or an import writes needs-sender. A save keeps it where the
// step with that id (sent once) holds it as stored or held it in a saved
// version of this workflow (a restore, or an undo of a delete).
function keptSenderMarkMatcher(
  nodes: readonly unknown[],
  options: ActionConfigValidationOptions
): (node: WorkflowNodeForValidation) => boolean {
  if (options.fromImport) {
    return () => true;
  }
  const stored = storedStepsById(options.savedNodes);
  const duplicates = duplicateNodeIds(nodes);
  return (node) =>
    typeof node.id === "string" &&
    !duplicates.has(node.id) &&
    (stored.get(node.id)?.config[WEB3_CONNECTION_KEY] === SENDER_NOT_CHOSEN ||
      (options.senderMarksInHistory?.has(node.id) ?? false));
}

function duplicateNodeIds(nodes: readonly unknown[]): Set<string> {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const node of nodes) {
    if (isRecord(node) && typeof node.id === "string") {
      if (seen.has(node.id)) {
        duplicates.add(node.id);
      }
      seen.add(node.id);
    }
  }
  return duplicates;
}

function actionDisplayName(actionType: string): string {
  const action = findActionById(actionType);
  if (!action) {
    return `Action "${actionType}"`;
  }
  const plugin = getIntegration(action.integration);
  return plugin ? `${plugin.label}: ${action.label}` : action.label;
}

// Why an action that never reads the field cannot take it, named for the user.
function ignoredWeb3ConnectionMessage(
  actionType: string,
  network: unknown
): string {
  const action = findActionById(actionType);
  const sends =
    (action?.credentialIntegrationType ?? action?.integration) === "web3" &&
    actionRequiresCredentials(actionType);
  const name = actionDisplayName(actionType);
  if (!sends) {
    return `${name} does not use a Web3 Connection; remove web3Connection.`;
  }
  const note = fixedSenderNote(actionType, network) ?? "";
  return `${name} is always ${note.charAt(0).toLowerCase()}${note.slice(1)}; remove web3Connection.`;
}

type Web3ConnectionRefusal = { expected: string; message: string };

type NewWeb3ConnectionContext = {
  stored: Map<string, StoredStep>;
  duplicates: Set<string>;
  // Stored ids an unchanged EOA step already matched.
  matched: Set<string>;
};

// A stored step that sent from the EOA, sent back with its whole config and
// its enabled flag unchanged.
function isUnchangedEoaStep(
  stored: StoredStep | undefined,
  config: Record<string, unknown>,
  disabled: boolean
): boolean {
  return (
    stored !== undefined &&
    stored.disabled === disabled &&
    stepTakesWeb3Connection(stored.config.actionType, stored.config.network) &&
    stableStringify(stored.config) === stableStringify(config)
  );
}

function eoaRefusal(actionType: string): Web3ConnectionRefusal {
  return actionTakesSafeSender(actionType)
    ? {
        expected: 'empty, "default" or "safe:<safeWalletId>"',
        message: EOA_NEEDS_EDITOR_MESSAGE,
      }
    : {
        expected: 'empty or "default"',
        message: BATCH_EOA_NEEDS_EDITOR_MESSAGE,
      };
}

type IncomingStep = {
  config: Record<string, unknown>;
  actionType: string;
  id: string | undefined;
  disabled: boolean;
};

function web3ConnectionRefusal(
  { config, actionType, id, disabled }: IncomingStep,
  context: NewWeb3ConnectionContext
): Web3ConnectionRefusal | null {
  const value = config[WEB3_CONNECTION_KEY];
  if (id !== undefined && context.duplicates.has(id)) {
    return { expected: "a unique node id", message: DUPLICATE_NODE_ID_MESSAGE };
  }
  // The no-sender mark has its own rule (keptSenderMarkMatcher), for every caller.
  if (isUnsetWeb3Connection(value) || value === SENDER_NOT_CHOSEN) {
    return null;
  }
  if (stepTakesWeb3Connection(actionType, config.network)) {
    if (value !== "eoa") {
      return null;
    }
    if (
      id !== undefined &&
      !context.matched.has(id) &&
      isUnchangedEoaStep(context.stored.get(id), config, disabled)
    ) {
      context.matched.add(id);
      return null;
    }
    return eoaRefusal(actionType);
  }
  // The step ignores it, so only a value its stored node holds goes through.
  if (
    id !== undefined &&
    context.stored.get(id)?.config[WEB3_CONNECTION_KEY] === value
  ) {
    return null;
  }
  if (!(findActionById(actionType) || isSystemActionType(actionType))) {
    // An unknown action type is reported on its own.
    return null;
  }
  return {
    expected: "empty",
    message: ignoredWeb3ConnectionMessage(actionType, config.network),
  };
}

/**
 * Checks a Web3 Connection from an API key or OAuth caller. A new value on a
 * step that ignores it is refused, and "eoa" passes only on a stored EOA step
 * sent back unchanged, enabled flag included. Editor sessions are not checked.
 */
function newWeb3ConnectionIssues(
  check: NewWeb3ConnectionCheck
): ActionConfigValidationIssue[] {
  if (check.editorSession) {
    return [];
  }
  const issues: ActionConfigValidationIssue[] = [];
  const context: NewWeb3ConnectionContext = {
    stored: storedStepsById(check.storedNodes),
    duplicates: duplicateNodeIds(check.incomingNodes),
    matched: new Set(),
  };
  for (const [nodeIndex, rawNode] of check.incomingNodes.entries()) {
    if (!isRecord(rawNode)) {
      continue;
    }
    const node = rawNode as WorkflowNodeForValidation;
    const config = node.data?.config;
    if (!(isActionNode(node) && isRecord(config))) {
      continue;
    }
    const actionType = config.actionType;
    const value = config[WEB3_CONNECTION_KEY];
    if (typeof actionType !== "string" || value === undefined) {
      continue;
    }
    const id = typeof node.id === "string" ? node.id : undefined;
    const refusal = web3ConnectionRefusal(
      { config, actionType, id, disabled: isDisabledNode(rawNode) },
      context
    );
    if (!refusal) {
      continue;
    }
    const identity = nodeIdentity(node, `nodes[${nodeIndex}]`);
    issues.push({
      code: "INVALID_FIELD_VALUE",
      path: `nodes[${nodeIndex}].data.config.${WEB3_CONNECTION_KEY}`,
      actionType,
      field: WEB3_CONNECTION_KEY,
      nodeId: identity.nodeId,
      nodeLabel: identity.nodeLabel,
      expected: refusal.expected,
      received: capReceived(value),
      message: refusal.message,
    });
  }
  return issues;
}

export function validateWorkflowActionConfigs(
  nodes: WorkflowNodeForValidation[],
  options: ActionConfigValidationOptions = {}
): ActionConfigValidationResult {
  const issues: ActionConfigValidationIssue[] = [];
  const keptStray = keptStrayMatcher(nodes, options.savedNodes);
  const keptSenderMark = keptSenderMarkMatcher(nodes, options);

  for (const [nodeIndex, node] of nodes.entries()) {
    if (node.id !== undefined && typeof node.id !== "string") {
      issues.push({
        code: "INVALID_NODE_ID",
        path: `nodes[${nodeIndex}].id`,
        expected: "string",
        received: node.id,
        message: "Node id must be a string.",
      });
    }

    issues.push(...blockTriggerToggleIssues(node, nodeIndex));
    // One rule for every node, before any type guard: only a copy or an import
    // leaves the no-sender mark, so a save keeps it only where the stored node
    // or a saved version of this workflow held it on that id.
    if (holdsSenderMark(node) && !keptSenderMark(node)) {
      const markedActionType = nodeConfig(node)?.actionType;
      const identity = nodeIdentity(node, `nodes[${nodeIndex}]`);
      issues.push({
        code: "INVALID_FIELD_VALUE",
        path: `nodes[${nodeIndex}].data.config.${WEB3_CONNECTION_KEY}`,
        ...(typeof markedActionType === "string" && {
          actionType: markedActionType,
        }),
        field: WEB3_CONNECTION_KEY,
        nodeId: identity.nodeId,
        nodeLabel: identity.nodeLabel,
        expected: NEW_SENDER_MARK.expected,
        received: SENDER_NOT_CHOSEN,
        message: NEW_SENDER_MARK.message,
      });
    }

    if (!isActionNode(node)) {
      continue;
    }

    const config = node.data?.config;
    if (!isRecord(config)) {
      continue;
    }

    const actionType = config.actionType;
    if (
      actionType !== undefined &&
      actionType !== null &&
      typeof actionType !== "string"
    ) {
      const identity = nodeIdentity(node, `nodes[${nodeIndex}]`);
      issues.push({
        code: "INVALID_ACTION_TYPE",
        path: `nodes[${nodeIndex}].data.config.actionType`,
        expected: "string",
        received: actionType,
        nodeId: identity.nodeId,
        nodeLabel: identity.nodeLabel,
        message: "Action type must be a string.",
      });
      continue;
    }
    if (typeof actionType !== "string" || actionType.trim() === "") {
      continue;
    }

    if (isSystemActionType(actionType)) {
      for (const key of systemActionToggleKeys(actionType)) {
        if (!(isToggleValue(config[key]) || keptStray(node, config, { key }))) {
          issues.push(
            toggleIssue(
              `nodes[${nodeIndex}].data.config.${key}`,
              actionType,
              { key },
              config[key],
              nodeIdentity(node, `nodes[${nodeIndex}]`)
            )
          );
        }
      }
      continue;
    }

    const action = findActionById(actionType);
    if (!action) {
      const suggestion = suggestActionType(actionType);
      const identity = nodeIdentity(node, `nodes[${nodeIndex}]`);
      issues.push({
        code: "UNKNOWN_ACTION_TYPE",
        path: `nodes[${nodeIndex}].data.config.actionType`,
        actionType,
        nodeId: identity.nodeId,
        nodeLabel: identity.nodeLabel,
        received: actionType,
        suggestion,
        message: suggestion
          ? `Unknown action type "${actionType}". Did you mean "${suggestion}"?`
          : `Unknown action type "${actionType}".`,
      });
      continue;
    }

    const identity = nodeIdentity(node, `nodes[${nodeIndex}]`);
    // A Solana transfer ignores it, so there it is an unknown field.
    const takesWeb3Connection = stepTakesWeb3Connection(
      actionType,
      config.network
    );
    // Checked before the draft skip, so a draft cannot hold a malformed sender.
    // A new no-sender mark is refused above, for every node.
    const web3Problem = takesWeb3Connection
      ? web3ConnectionProblem(actionType, config[WEB3_CONNECTION_KEY])
      : null;
    if (web3Problem) {
      issues.push({
        code: "INVALID_FIELD_VALUE",
        path: `nodes[${nodeIndex}].data.config.${WEB3_CONNECTION_KEY}`,
        actionType,
        field: WEB3_CONNECTION_KEY,
        nodeId: identity.nodeId,
        nodeLabel: identity.nodeLabel,
        expected: web3Problem.expected,
        received: capReceived(config[WEB3_CONNECTION_KEY]),
        message: web3Problem.message,
      });
    }

    // Draft state: the config contains only actionType, reserved keys, and
    // known metadata keys — no user-supplied parameters yet. Skip all validation
    // for this node: required-field, type, and UNKNOWN_FIELD checks are omitted
    // because companion metadata (e.g. `_tz_<key>`) would otherwise be flagged.
    const hasUserParams = Object.keys(config).some(
      (k) => !isNonParamKey(actionType, k)
    );
    if (!hasUserParams) {
      continue;
    }

    const issuesBeforeNode = issues.length;
    const fields = flattenConfigFields(action.configFields);
    const fieldsByKey = new Map(fields.map((field) => [field.key, field]));
    const aliasMap = getLegacyAliasMap(actionType);

    for (const [key, value] of Object.entries(config)) {
      if (RESERVED_CONFIG_KEYS.has(key)) {
        continue;
      }
      // Checked above; on any other action it is an unknown field, except the
      // inert no-sender mark.
      if (
        key === WEB3_CONNECTION_KEY &&
        (takesWeb3Connection || value === SENDER_NOT_CHOSEN)
      ) {
        continue;
      }
      // Known companion metadata (e.g. a datetime field's display timezone
      // `_tz_<key>`) is UI-only; the step runtime never reads it, so it is never
      // an "unknown field". Other `_`-prefixed keys still fall through and report.
      if (isMetadataKey(key)) {
        continue;
      }
      if (fieldsByKey.has(key)) {
        continue;
      }
      if (aliasMap[key] && fieldsByKey.has(aliasMap[key])) {
        continue;
      }
      if (isLegacyIgnoredField(actionType, key)) {
        continue;
      }
      issues.push({
        code: "UNKNOWN_FIELD",
        path: `nodes[${nodeIndex}].data.config.${key}`,
        actionType,
        field: key,
        nodeId: identity.nodeId,
        nodeLabel: identity.nodeLabel,
        received: capReceived(value),
        message: `Unknown field "${key}" for action "${actionType}".`,
      });
    }

    for (const field of fields) {
      // A field that renders rather than collects has no value to validate,
      // and cannot be required. Nothing writes under these keys today, so
      // this is not a live fault - but the AI-prompt and pin-schema paths both
      // had to learn the same exception, and a display panel that ever
      // persisted anything would otherwise start blocking saves.
      if (isDisplayOnlyField(field.type)) {
        continue;
      }
      if (isToggleField(field.type)) {
        const verdict = toggleVerdict(
          field,
          config[field.key],
          keptStray(node, config, field)
        );
        if (verdict === "refuse") {
          issues.push(
            toggleIssue(
              `nodes[${nodeIndex}].data.config.${field.key}`,
              actionType,
              field,
              config[field.key],
              identity
            )
          );
        }
        if (verdict !== "check") {
          continue;
        }
      }
      if (!evaluateShowWhen(field.showWhen, config)) {
        continue;
      }

      const legacyKey = Object.entries(aliasMap).find(
        ([, canonical]) => canonical === field.key
      )?.[0];
      const canonicalValue = config[field.key];
      const value =
        canonicalValue !== undefined ||
        legacyKey === undefined ||
        config[legacyKey] === undefined
          ? canonicalValue
          : config[legacyKey];

      if (
        field.required &&
        isMissingRequiredValue(value) &&
        !options.clearedFields?.get(nodeIndex)?.has(field.key)
      ) {
        issues.push({
          code: "MISSING_REQUIRED_FIELD",
          path: `nodes[${nodeIndex}].data.config.${field.key}`,
          actionType,
          field: field.key,
          nodeId: identity.nodeId,
          nodeLabel: identity.nodeLabel,
          expected: field.label,
          message: `Missing required field "${field.key}" for action "${actionType}".`,
        });
        continue;
      }

      for (const missingEntry of getMissingListEntryFields(field, value)) {
        issues.push({
          code: "MISSING_REQUIRED_FIELD",
          path: `nodes[${nodeIndex}].data.config.${field.key}[${missingEntry.entryIndex}].${missingEntry.fieldKey}`,
          actionType,
          field: `${field.key}[${missingEntry.entryIndex}].${missingEntry.fieldKey}`,
          nodeId: identity.nodeId,
          nodeLabel: identity.nodeLabel,
          expected: missingEntry.fieldLabel,
          message: `Missing required field "${missingEntry.fieldLabel}" for ${missingEntry.entryLabel.toLowerCase()} ${missingEntry.entryIndex + 1} on action "${actionType}".`,
        });
      }

      // Send as and the bundle settings are checked by validateSendModeForSave, with one issue per node.
      const fieldCheck: FieldCheckResult =
        field.key === SEND_MODE_KEY || BUNDLE_SETTING_KEY_SET.has(field.key)
          ? { valid: true }
          : validateFieldValue(field, value);
      if (!fieldCheck.valid) {
        // A check that explains itself is quoted in the summary, as a
        // cross-field issue is.
        issues.push({
          code: fieldCheck.reason
            ? "INVALID_FIELD_VALUE"
            : "INVALID_FIELD_TYPE",
          path: `nodes[${nodeIndex}].data.config.${field.key}`,
          actionType,
          field: field.key,
          nodeId: identity.nodeId,
          nodeLabel: identity.nodeLabel,
          expected: fieldCheck.expected,
          received: capReceived(fieldCheck.received),
          message:
            fieldCheck.reason ??
            `Invalid value for field "${field.key}" on action "${actionType}".`,
        });
      }
    }

    // Cross-field rules run once the per-field checks pass, so one mistake
    // is not reported twice.
    const crossFieldIssue =
      issues.length === issuesBeforeNode
        ? action.validateConfig?.(config)
        : undefined;
    if (crossFieldIssue) {
      issues.push({
        code: "INVALID_FIELD_VALUE",
        path: `nodes[${nodeIndex}].data.config.${crossFieldIssue.field}`,
        actionType,
        field: crossFieldIssue.field,
        nodeId: identity.nodeId,
        nodeLabel: identity.nodeLabel,
        // No `received`: the field can hold a whole typed array.
        message: crossFieldIssue.message,
      });
    }
  }

  // Regex Conditions that fail any run reaching them, then their patterns together.
  const regexIssue = workflowRegexIssue(workflowConditions(nodes));
  if (regexIssue) {
    const identity = nodeIdentity(
      nodes[regexIssue.index],
      `nodes[${regexIssue.index}]`
    );
    issues.push({
      code: "INVALID_FIELD_VALUE",
      path: `nodes[${regexIssue.index}].data.config.condition`,
      actionType: "Condition",
      field: "condition",
      nodeId: identity.nodeId,
      nodeLabel: identity.nodeLabel,
      message: regexIssue.message,
    });
  }

  if (options.web3Connections) {
    issues.push(...newWeb3ConnectionIssues(options.web3Connections));
  }

  return { valid: issues.length === 0, issues };
}

// Returns true if any known action node in `nodes` is in draft state — i.e.
// its config contains only actionType, reserved keys, and underscore-prefixed
// metadata keys with no user-supplied parameters. Actions that declare no
// config fields are exempt. Used by the PATCH handler to block enabling a
// workflow before all action nodes are configured.
export function hasDraftActionNodes(
  nodes: WorkflowNodeForValidation[]
): boolean {
  for (const node of nodes) {
    if (!isActionNode(node)) {
      continue;
    }
    const config = node.data?.config;
    if (!isRecord(config)) {
      continue;
    }
    const actionType = config.actionType;
    if (typeof actionType !== "string" || actionType.trim() === "") {
      continue;
    }
    if (SYSTEM_ACTION_TYPES.has(actionType)) {
      continue;
    }
    const action = findActionById(actionType);
    if (!action) {
      continue;
    }
    // An action that declares no config fields has nothing for the user to
    // fill in, so its config can only ever hold reserved keys. Treating it as
    // draft would make every workflow that uses one permanently un-enablable.
    if (flattenConfigFields(action.configFields).length === 0) {
      continue;
    }
    const hasUserParams = Object.keys(config).some(
      (k) => !isNonParamKey(actionType, k)
    );
    if (!hasUserParams) {
      return true;
    }
  }
  return false;
}

// What to call an issue in the summary. An issue with no `field` -- an
// unknown actionType, say -- still has to appear: dropping it would hide the
// real blocker behind whichever sibling issue happened to name a field. The
// last path segment is the field-shaped part of the path, so it reads the
// same way ("actionType") and every issue contributes exactly one name.
function issueFieldName(issue: ActionConfigValidationIssue): string {
  const raw = issue.field ?? issue.path.split(".").pop() ?? "";
  return sanitiseFieldName(raw);
}

// Which node an issue belongs to, for grouping. The `nodes[N]` path prefix
// leads because it is the only identifier unique by construction: every
// emitter writes it from the index into the node array. A nodeId arrives
// straight off the payload with no uniqueness check and can be absent after
// an import, and two nodes routinely share a default label -- keying on
// either would merge distinct nodes into one entry, so fixing one would leave
// an identical message with the other still broken.
function issueNodeKey(issue: ActionConfigValidationIssue): string {
  return (
    issue.path.match(NODE_PATH_PREFIX_PATTERN)?.[0] ??
    issue.nodeId ??
    issue.nodeLabel ??
    issue.path
  );
}

// Renders the field names behind a node's issues, so a consumer that surfaces
// only `message` still learns which fields to fix.
function formatNodeFields(fields: string[], count: number): string {
  if (fields.length === 0) {
    return count > 1 ? ` (${count} issues)` : "";
  }
  const shown = fields.slice(0, SUMMARY_FIELDS_PER_NODE);
  const hidden = fields.length - shown.length;
  const list =
    hidden > 0 ? `${shown.join(", ")} +${hidden} more` : shown.join(", ");
  return ` (${list})`;
}

export function formatActionConfigValidationResponse(
  validation: ActionConfigValidationResult,
  // A caller that does not save (a copy) says what happened instead.
  wording: { lead: string; end: string } = {
    lead: "Workflow contains invalid action configuration.",
    end: "Fix the listed fields and save again.",
  }
) {
  const summary =
    validation.issues.length > 0
      ? (() => {
          const labels = new Map<
            string,
            {
              count: number;
              display: string;
              fallback: string;
              fields: Map<string, number>;
              detail?: string;
            }
          >();
          for (const issue of validation.issues) {
            const key = issueNodeKey(issue);
            const existing = labels.get(key);
            const entry = existing ?? {
              count: 0,
              display: issue.nodeLabel ?? issue.nodeId ?? issue.path,
              fallback: issue.nodeId ?? issue.path,
              fields: new Map<string, number>(),
            };
            entry.count++;
            // A check that explains itself stands in for the field list when
            // it is the node's only issue (see below).
            if (issue.code === "INVALID_FIELD_VALUE" && !entry.detail) {
              entry.detail = issue.message;
            }
            const field = issueFieldName(issue);
            if (field) {
              // One name can come from several issues; keep the most blocking
              // rank so a field that is both unknown and required ranks first.
              const rank = SUMMARY_NAME_PRIORITY[issue.code];
              const seen = entry.fields.get(field);
              if (seen === undefined || rank < seen) {
                entry.fields.set(field, rank);
              }
            }
            if (!existing) {
              labels.set(key, entry);
            }
          }
          const entries: string[] = [];
          let shown = 0;
          let quotesReason = false;
          for (const {
            count,
            display,
            fallback,
            fields,
            detail,
          } of labels.values()) {
            if (shown >= 3) {
              entries.push(`and ${labels.size - 3} more`);
              break;
            }
            let label = sanitiseNodeLabel(display);
            if (!label.trim()) {
              // The fallback is a nodeId or path, both caller-supplied, so it
              // needs the same escaping as the label it stands in for.
              label = sanitiseNodeLabel(fallback);
            }
            const ordered = [...fields.entries()]
              .sort(([, a], [, b]) => a - b)
              .map(([name]) => name);
            // A reason is quoted only for a node's sole issue; with others,
            // its fields are listed instead.
            const reason = count === 1 ? detail : undefined;
            if (reason) {
              quotesReason = true;
            }
            entries.push(
              reason
                ? `"${label}": ${sanitiseSummaryText(reason, DETAIL_MAX_CHARS, { keepParens: true }).replace(TRAILING_PERIOD, "")}`
                : `"${label}"${formatNodeFields(ordered, count)}`
            );
            shown++;
          }
          // A quoted reason has commas of its own, so the shown entries then
          // part on "; ".
          const separator = quotesReason ? "; " : ", ";
          return `Invalid node(s): ${entries.join(separator)}. `;
        })()
      : "";
  return {
    error: "INVALID_ACTION_CONFIG",
    message: `${wording.lead} ${summary}${wording.end}`,
    invalidFields: validation.issues,
  };
}
