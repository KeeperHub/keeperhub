// Constants extracted from app/api/mcp/schemas/route.ts so consumers
// (validate_workflow, schemas route, future MCP tooling) share one
// canonical definition. NO behavior change in this extraction.
//
// To add a new system action: add an entry to SYSTEM_ACTIONS and
// implement the step in lib/steps/. To add a new trigger: add an entry
// to TRIGGERS and implement the UI in
// components/workflow/config/trigger-config.tsx.

import { PLANS } from "@/lib/billing/plans";
import { FEATURES } from "@/lib/features/registry";
import {
  BUILTIN_NODE_ID,
  BUILTIN_NODE_LABEL,
} from "@/lib/workflow/editor/builtin-variables";
import { OPERATOR_METADATA } from "@/lib/workflow/nodes/condition/operator-metadata";

// Shared by every trigger whose runs the executor dispatches; see
// lib/workflow/execution-priority.ts.
const EXECUTION_PRIORITY_DOC = `string - "standard" (default) or "low-latency". Low latency starts runs on a pre-warmed runner when one is available, typically in under a second instead of 10-20 seconds, for time-critical workflows. Best effort: when the environment has no pre-warmed runners, none is free, the organization has used its share of fast starts for the minute, or the plan does not include low-latency start (${PLANS[FEATURES["automation.low-latency-start"].requiredPlan].name} and above), the run starts the standard way. Applies to Schedule, Event, Block, Function Call, Transfer and Pyth Price triggers; ignored for Manual and Webhook triggers and for manual or API runs.`;

const CONDITION_OPERATOR_DOCS = Object.entries(OPERATOR_METADATA)
  .map(
    ([operator, meta]) =>
      `"${operator}"${meta.unary ? " (unary, leave rightOperand empty)" : ""}: ${meta.description}`
  )
  .join("; ");

// =============================================================================
// SYSTEM ACTIONS (inline - these rarely change)
// To add a new system action: add entry here and implement in lib/steps/
// =============================================================================
export const SYSTEM_ACTIONS = {
  Condition: {
    actionType: "Condition",
    label: "Condition",
    description:
      "Conditional branch with dual output paths (true/false). Connect downstream nodes to the 'true' or 'false' source handles to create if/else logic in a single Condition node.",
    category: "System",
    requiredFields: {
      condition:
        'string - JavaScript expression using {{@nodeId:Label.field}} syntax. Allowed: literals, === !== == != > >= < <=, + - * / % **, && || !, typeof, ternary, member access (a.b, a[0], .length), String(x), Array.isArray(x), Object.keys(x), matchesRegex(x, "pattern"), and the methods .includes() .startsWith() .endsWith() .toString() .toLowerCase() .toUpperCase() .trim(). Named operators such as contains or isEmpty are not expression syntax: write String(a).includes(b), or use conditionConfig. Use == for cross-type comparisons (e.g., string "0" vs number 0). matchesRegex takes a quoted RE2 pattern (no lookahead, lookbehind, back-references or \\u escapes; (?i) ignores case); double each backslash inside the quotes, e.g. "^\\\\d+$". For "does not match", write !matchesRegex(...): notMatchesRegex is a conditionConfig operator, not a function. A condition that uses matchesRegex may use it at most 16 times and be at most 10,000 characters long, each {{...}} reference counting as about 4; a workflow may have at most 32 such Conditions, 100,000 characters of them, and about 2,000 pattern characters in all. Examples: "{{@check-balance:Check Balance.balance}} == 0", "Array.isArray({{@read:Read.items}}) && {{@read:Read.items}}.includes(true)"',
    },
    optionalFields: {
      conditionConfig: `object - Visual condition builder config. Structure: { group: { id: "nanoid", logic: "AND" | "OR", rules: [{ id: "nanoid", leftOperand: "{{@nodeId:Label.field}}", operator: "<operator>", rightOperand: "value" }] } }. Every group and rule MUST have a unique id. Operator must be the exact key listed here (e.g. "===" not "equals", "arrayContains" not "array_contains"). Operators: ${CONDITION_OPERATOR_DOCS}. For matchesRegex and notMatchesRegex, rightOperand is the RE2 pattern exactly as it should run, without surrounding quotes or slashes (single backslashes, e.g. ^\\d+$), not a template reference; at most 16 per condition. arrayContains matches primitive items only; to test a field inside an array of objects, run Filter Array (data/filter) first and check its count or values. When provided, the condition expression is auto-generated from this visual config.`,
    },
    outputFields: {
      result: "boolean - Whether the condition evaluated to true",
    },
    sourceHandles: ["true", "false"],
    behavior:
      "BRANCH - has two output handles ('true' and 'false'). Edges from sourceHandle 'true' execute when condition is true; edges from sourceHandle 'false' execute when condition is false. For new workflows, always set sourceHandle on edges from Condition nodes.",
  },
  "HTTP Request": {
    actionType: "HTTP Request",
    label: "HTTP Request",
    description: "Make HTTP requests to external APIs",
    category: "System",
    requiredFields: {
      endpoint: "string - Full URL to call",
      httpMethod: "string - GET, POST, PUT, DELETE, or PATCH",
    },
    optionalFields: {
      httpHeaders: "string - JSON object of headers",
      httpBody: "string - JSON request body (ignored for GET)",
      timeout: "number - Request timeout in seconds (default 5, min 1, max 30)",
      // A "boolean - " input is an on/off toggle: save takes only true or false.
      failOnError:
        "boolean - Default true. When false, a non-2xx response or timeout does not fail the step; instead the next node receives { status, data: null, error }. Use for aggregator workflows where one source being down should not fail the whole run.",
      retryAttempts:
        "number - Extra attempts after the first (default 0, min 0, max 5). Retries only transient failures: connection errors, timeouts, and status 408, 425, 429, 500, 502, 503 and 504. A 4xx other than 408/425/429, a blocked URL and a malformed URL are never retried.",
      retryDelay:
        "number - Base delay in seconds between attempts (default 1, min 0, max 30). Backs off linearly, so attempt N waits delay * N seconds.",
    },
    outputFields: {
      status: "number - HTTP status code (null on timeout or connection error)",
      data: "object - Response body (parsed JSON), or null on a soft failure",
      error:
        "string - Present only on a soft failure (failOnError=false): the failure reason",
    },
  },
  "Database Query": {
    actionType: "Database Query",
    label: "Database Query",
    description: "Execute SQL queries against connected database",
    category: "System",
    requiredFields: {
      integrationId: "string - ID of the database integration",
      dbQuery:
        "string - SQL query with inline template references for dynamic values. Use {{@nodeId:Label.field}} directly in the SQL string. Example: \"INSERT INTO logs (vault, price) VALUES ('{{@compute:Compare.bestVault}}', '{{@compute:Compare.bestPrice}}')\" or \"SELECT * FROM positions WHERE address = '{{@trigger-1:Trigger.address}}'\"",
    },
    optionalFields: {
      dbSchema: "string - JSON schema for result typing",
      connectTimeout:
        "number - Connection timeout in seconds (default 30, min 1, max 60). Raise for serverless databases that scale to zero and need time to wake on a cold start.",
      retries:
        "number - Connection retries (default 1, min 0, max 3). Retries only pre-query connection failures (e.g. a cold-start connect timeout); never re-runs a query that already started, so writes are not duplicated.",
    },
    outputFields: {
      rows: "array - Query result rows",
      rowCount: "number - Number of rows returned",
    },
  },
  "For Each": {
    actionType: "For Each",
    label: "For Each",
    description:
      "Loop over an array - executes connected body nodes once per element. Optionally pair with a downstream Collect node to aggregate results. Without Collect, the loop runs as fire-and-forget (side effects only).",
    category: "System",
    requiredFields: {
      arraySource:
        'string - Template reference to an array, e.g., "{{@db-query-1:Database Query.rows}}" or "{{@http-1:HTTP Request.data.items}}"',
    },
    optionalFields: {
      maxIterations:
        "number - Safety limit on iterations (default: processes entire array)",
      mapExpression:
        'string - Dot-path to extract from each element, e.g., "address" or "data.name". When set, the iteration output is transformed before being collected.',
      concurrency:
        '"sequential" | "parallel" | "custom" - Execution mode for iterations (default: "sequential"). "parallel" runs all at once, "custom" uses concurrencyLimit.',
      concurrencyLimit:
        'number - Max concurrent iterations when concurrency is "custom" (min: 2)',
    },
    outputFields: {
      currentItem:
        "unknown - Current array element (available inside loop body only via {{@forEachNodeId:For Each.currentItem}})",
      index:
        "number - Current zero-based iteration index (available inside loop body only)",
      totalItems:
        "number - Total number of items being iterated (available inside loop body only)",
    },
    behavior:
      "LOOP - executes all downstream nodes once per array element. Optionally end with a Collect node to aggregate results. Without Collect, all downstream nodes run as fire-and-forget.",
  },
  Collect: {
    actionType: "Collect",
    label: "Collect",
    description:
      "Gathers results from a preceding For Each loop into an array. Place downstream of a For Each node to mark the end of the loop body and enable result aggregation.",
    category: "System",
    requiredFields: {},
    optionalFields: {},
    outputFields: {
      results:
        "array - Array of outputs from each iteration (one entry per element)",
      count: "number - Number of iterations completed",
    },
  },
  "Trip Circuit Breaker": {
    actionType: "Trip Circuit Breaker",
    label: "Trip Circuit Breaker",
    description:
      "Engage the organization's incident circuit breaker. Once tripped, every value-moving workflow and protocol step in the organization fails closed (per write, including runs already in progress) and no new runs start, until an admin or owner resets it. Read-only actions keep running. Use this as an incident kill switch: have a monitoring workflow trip it when it detects a problem. Always affects the organization that owns the running workflow - there is no target field.",
    category: "System",
    requiredFields: {},
    optionalFields: {
      reason:
        "string - Free-text incident note recorded on the organization (e.g. why the breaker was tripped).",
    },
    outputFields: {
      halted: "boolean - Always true; the breaker is engaged after this step.",
      tripped:
        "boolean - True if this step engaged the breaker; false if it was already engaged.",
      haltedAt: "string - ISO timestamp the breaker was (or had been) engaged.",
    },
  },
  "Reset Circuit Breaker": {
    actionType: "Reset Circuit Breaker",
    label: "Reset Circuit Breaker",
    description:
      "Clear the organization's incident circuit breaker so runs resume. Privileged: only succeeds when the workflow's creator is a current admin or owner of the organization; otherwise the step fails. Always affects the organization that owns the running workflow - there is no target field.",
    category: "System",
    requiredFields: {},
    optionalFields: {},
    outputFields: {
      reset: "boolean - Always true on success; the breaker is cleared.",
      wasHalted:
        "boolean - True if the breaker had been engaged; false if it was already clear.",
    },
  },
  "State Get": {
    actionType: "State Get",
    label: "State Get",
    description:
      "Read one key from this workflow's persistent state. State survives between runs and is scoped to this workflow only - use it for monitor cursors like 'last block scanned' or 'transactions already alerted on'. Pair with State Set for read-modify-write: pass State Get's version as State Set's expectedVersion to fail instead of losing a race.",
    category: "System",
    requiredFields: {
      key: 'string - The state key to read (e.g. "lastScannedBlock")',
    },
    optionalFields: {},
    outputFields: {
      exists: "boolean - Whether a live (non-expired) value exists for the key",
      value: "unknown - The stored value (null when the key does not exist)",
      version:
        "number - Current version of the key, 0 when it does not exist; pass it as expectedVersion to State Set for a race-free read-modify-write, including the first write",
    },
  },
  "State Set": {
    actionType: "State Set",
    label: "State Set",
    description:
      "Write one key to this workflow's persistent state. The write is an atomic upsert; pass expectedVersion (from State Get) to turn it into a compare-and-set when two overlapping executions could race on the same key - on mismatch the step fails with a conflict error instead of silently overwriting. Limits, enforced: values up to 8 KB serialized, 100 keys per workflow, ttl clamped to 365 days.",
    category: "System",
    requiredFields: {
      key: 'string - The state key to write (e.g. "lastScannedBlock")',
      value:
        'unknown - The value to store; must not be null or an empty string. Non-string values are stored as-is. A string is parsed when unambiguous: JSON object/array text is stored parsed, "true"/"false" as booleans, and a numeric string as a number only when it round-trips exactly (so a wei amount beyond 2^53 stays a string). Any other string is stored as-is. Max 8 KB serialized.',
    },
    optionalFields: {
      ttl: "number - Seconds until the key expires (min 1, clamped to 365 days). Omit for no expiry; expired keys read as not-existing and are evicted.",
      expectedVersion:
        "number - Compare-and-set: only write if the key's current version matches this; 0 means only write if the key does not exist. On mismatch the step fails the run rather than overwriting; the next run re-reads the current version with State Get.",
    },
    outputFields: {
      success: "boolean - Always true on a successful write",
      created:
        "boolean - True when this call created the key (including replacing an expired one) rather than overwriting a live value",
      version:
        "number - The key's version after this write; feed it back as expectedVersion for the next compare-and-set",
    },
  },
} as const;

// =============================================================================
// TRIGGERS (inline - these rarely change)
// To add a new trigger: add entry here and implement in trigger-config.tsx
// =============================================================================
export const TRIGGERS = {
  "Pyth Price": {
    triggerType: "Pyth Price",
    label: "Pyth Price",
    description:
      "Native Pyth Hermes price threshold crossing. Upstream signals are speculative, consume the normal execution allowance, and do not guarantee transaction ordering. After startup or a reconnect the first update only re-establishes the baseline; an armed trigger whose price crossed during the gap and is still past the threshold fires on the next update. Requires the operator to configure a Pyth API key on the event worker.",
    requiredFields: {
      feedId:
        "string - Pyth feed ID, 64 hexadecimal characters, optional 0x prefix",
      direction: 'string - "above" (at or above) or "below" (at or below)',
      threshold:
        "string - Decimal quote-currency price, up to 18 decimal places",
      rearmThreshold:
        "string - Price must return here before firing again; below the threshold for above, above for below",
    },
    optionalFields: {
      maxAgeSeconds:
        "number or integer string - Signal lifetime, 5 to 300 seconds; default 30. Expired updates and queued signals are discarded.",
      executionPriority: EXECUTION_PRIORITY_DOC,
    },
    outputFields: {
      feedId: "string - Pyth feed ID",
      price: "string - Integer price; multiply by 10^exponent",
      confidence: "string - Integer confidence interval with the same exponent",
      exponent: "number - Base-ten price exponent",
      publishTime: "number - Source publication time in Unix seconds",
      sourceUpdateId: "string - Stable feed/publication identity",
      expiresAt: "number - Signal expiration in Unix milliseconds",
      speculative: "boolean - Always true",
      direction: 'string - "above" or "below"',
      threshold: "string - Configured decimal price",
      triggeredAt: "string - ISO execution trigger timestamp",
    },
  },
  Manual: {
    triggerType: "Manual",
    label: "Manual",
    description: "Manually triggered workflow via UI or API",
    requiredFields: {},
    optionalFields: {},
    outputFields: {
      triggeredAt:
        "string - ISO timestamp when the workflow was triggered (available on all trigger types)",
    },
  },
  Schedule: {
    triggerType: "Schedule",
    label: "Schedule",
    description: "Time-based scheduled trigger using cron expressions",
    requiredFields: {
      scheduleCron:
        'string - Cron expression (e.g., "*/5 * * * *" for every 5 minutes, "0 9 * * *" for daily at 9am)',
    },
    optionalFields: {
      scheduleTimezone: 'string - Timezone (e.g., "America/New_York", "UTC")',
      executionPriority: EXECUTION_PRIORITY_DOC,
    },
    outputFields: {
      triggeredAt:
        "string - ISO timestamp when the schedule fired (available on all trigger types)",
    },
  },
  Webhook: {
    triggerType: "Webhook",
    label: "Webhook",
    description:
      "HTTP webhook trigger - workflow executes when webhook URL receives a request. Each top-level key of the JSON request body is an output of the trigger, referenced as {{@triggerNodeId:Label.<key>}}; there is no body, headers, method or query wrapper.",
    requiredFields: {},
    optionalFields: {
      webhookSchema: "string - JSON schema for expected payload validation",
      webhookMockRequest: "string - Sample JSON payload for testing",
    },
    outputFields: {
      triggeredAt:
        "string - ISO timestamp when the webhook was received (available on all trigger types)",
    },
  },
  Event: {
    triggerType: "Event",
    label: "Blockchain Event",
    description:
      "Blockchain event trigger - listens for smart contract events on-chain",
    requiredFields: {
      network:
        'string - Chain ID to listen on (e.g., "1" for Ethereum, "11155111" for Sepolia)',
      contractAddress: "string - Contract address to watch for events",
      contractABI:
        "string - Contract ABI JSON (auto-fetched if contract is verified)",
      eventName:
        'string - Event name to listen for (e.g., "Transfer", "Approval")',
    },
    optionalFields: {
      executionPriority: EXECUTION_PRIORITY_DOC,
    },
    outputFields: {
      eventName: "string - Name of the event that was emitted",
      args: "object - Event arguments (decoded parameters from ABI)",
      blockNumber: "number - Block number where event was emitted",
      transactionHash: "string - Transaction hash that emitted the event",
      address: "string - Contract address that emitted the event",
      logIndex: "number - Index of the log in the block",
      triggeredAt:
        "string - ISO timestamp when the event was detected (available on all trigger types)",
    },
  },
  Block: {
    triggerType: "Block",
    label: "Block",
    description:
      "Blockchain block trigger - fires workflow at block intervals on a chain",
    requiredFields: {
      network: 'string - Chain ID (e.g., "1" for Ethereum, "8453" for Base)',
      blockInterval:
        'string - Fire every N blocks (e.g., "1" for every block, "10" for every 10th)',
    },
    optionalFields: {
      executionPriority: EXECUTION_PRIORITY_DOC,
      skipIfRunning:
        'string - EVM networks only. "true": a block that fires while a run of this workflow is still pending or running does not start a run; one Skipped row per blocking run counts the skipped blocks and slots, once each (a repeat within 2 minutes is not counted again). Runs started through the listed-workflow call endpoint do not block, and a run older than the stale-run limit (30 minutes by default) with no step finished within that limit no longer blocks. true and "true" are both accepted. Default "false"',
      runOnMissedSlot:
        'string - "true": when no block arrives 4 s into a slot, the workflow runs anyway; at most one run per slot. Takes effect only on Ethereum Mainnet, Sepolia and Hoodi with blockInterval 1; saved but ignored otherwise. Best effort. true and "true" are both accepted. Default "false"',
    },
    outputFields: {
      // EVM chains
      blockNumber:
        "number - EVM: the block number (on a missed-slot run, the latest block)",
      blockHash: "string - EVM: hash of the block",
      blockTimestamp: "number - EVM: Unix timestamp of the block",
      parentHash: "string - EVM: hash of the parent block",
      missedSlot:
        "boolean - With runOnMissedSlot: true when no block had arrived 4 s into the slot (a late block may still land; it does not start a second run), false for a block; absent otherwise",
      slotTimestamp:
        "number - With runOnMissedSlot: start of the slot that fired the run (targetSlot - 1), in Unix seconds",
      targetSlot:
        "number - With runOnMissedSlot: beacon slot number of the slot after slotTimestamp's slot; dedupe on it rather than blockNumber",
      targetSlotTimestamp:
        "number - With runOnMissedSlot: start of the slot after it (Unix seconds)",
      // Solana chains (fields emitted by the solana-tracker block payload;
      // keep in sync with buildBlockPayload in
      // keeperhub-events/solana-tracker/src/payload/block-payload.ts)
      chainType: 'string - Solana: "solana"; absent on EVM block triggers',
      slot: "number - Solana: the slot the block was produced in",
      blockHeight:
        "number - Solana: the block height (null for skipped/empty slots)",
      blockhash:
        "string - Solana: the block hash (note: lower-case, distinct from EVM blockHash)",
      blockTime: "number - Solana: Unix timestamp of the block (may be null)",
      parentSlot: "number - Solana: the parent slot",
      triggeredAt:
        "string - ISO timestamp when the block was detected (available on all trigger types)",
    },
  },
  "Function Call": {
    triggerType: "Function Call",
    label: "Function Call",
    description:
      "Fires once for each mined transaction that calls a function on a contract directly (the transaction's to is the contract), with optional argument filters. Calls made by another contract are not seen. For a proxy, set the proxy address and the implementation ABI. Reverted transactions also fire; check status.",
    requiredFields: {
      network:
        'string - EVM chain ID (e.g., "1" for Ethereum, "8453" for Base)',
      contractAddress:
        "string - Literal contract address the transaction is sent to (no template)",
      contractABI:
        "string - Contract ABI JSON containing the function (auto-fetched in the editor if the contract is verified)",
      functionName:
        'string - Function to watch: its name, or its full signature when the ABI has overloads (e.g., "transfer(address,uint256)")',
    },
    optionalFields: {
      functionArgs:
        'string - JSON array of argument filters, one per function argument in order; "" matches any value, otherwise the decoded value must equal it (case-insensitive). Same semantics as the Query Transaction History action. Example: ["0xabc...", ""]',
      scope:
        'string - Which calls are watched. Only "direct" (top-level calls) is supported, and is the default',
      executionPriority: EXECUTION_PRIORITY_DOC,
    },
    outputFields: {
      functionName: "string - Name of the called function",
      functionSignature: 'string - Signature, e.g. "transfer(address,uint256)"',
      selector: "string - 4-byte function selector",
      args: "object - Decoded call arguments, by parameter name",
      status: 'string - "success" or "reverted", from the transaction receipt',
      gasUsed: "string - Gas used by the transaction",
      logsCount: "number - Number of logs the transaction emitted",
      from: "string - Sender of the transaction",
      to: "string - The watched contract",
      value: "string - Native value sent with the call, in wei",
      transactionHash: "string - Hash of the transaction",
      transactionIndex: "number - Index of the transaction in the block",
      blockNumber: "number - Block the transaction was mined in",
      blockHash: "string - Hash of that block",
      blockTimestamp: "number - Unix timestamp of that block",
      chainId: "number - Chain ID",
      matches:
        "array - Every matching call in the transaction, each with functionName, functionSignature, selector and args (one entry for a direct call)",
      triggeredAt:
        "string - ISO timestamp when the call was detected (available on all trigger types)",
    },
  },
  Transfer: {
    triggerType: "Transfer",
    label: "Transfer",
    description:
      "Fires when a TIP-20 TransferWithMemo payment lands on a watched Tempo address, with an optional memo filter for invoice matching",
    requiredFields: {
      network: 'string - Tempo chain ID ("4217" mainnet, "42431" Moderato)',
      contractAddress:
        "string - TIP-20 stablecoin token contract to watch for payments",
      recipientAddress:
        "string - The deposit address to match against the transfer recipient",
    },
    optionalFields: {
      memo: "string - Only fire when the transfer memo matches. A 0x + 64-hex value matches exactly; a shorter string matches as a prefix",
      executionPriority: EXECUTION_PRIORITY_DOC,
    },
    outputFields: {
      "args.from": "string - Sender address of the payment",
      "args.to": "string - Recipient address (the watched deposit address)",
      "args.value": "string - Amount transferred, in the token's smallest unit",
      "args.memo": "string - The bytes32 memo attached to the transfer",
      "args.memoText":
        "string - The memo decoded to text (e.g. INV-1042), or empty for a non-text memo",
      transactionHash: "string - Hash of the payment transaction",
      blockNumber: "number - Block height the payment landed in",
      address: "string - The TIP-20 token contract that emitted the event",
      triggeredAt:
        "string - ISO timestamp when the payment was detected (available on all trigger types)",
    },
  },
} as const;

// =============================================================================
// TEMPLATE SYNTAX DOCUMENTATION (inline - core system behavior)
// Update if template engine syntax changes in lib/steps/step-handler.ts
// =============================================================================
export const TEMPLATE_SYNTAX = {
  pattern: "{{@nodeId:Label.field}}",
  description:
    "Reference output from a previous node in the workflow. The @ symbol indicates a node reference.",
  examples: [
    {
      template: "{{@check-balance:Check Balance.balance}}",
      description:
        "Reference the 'balance' output from a node labeled 'Check Balance'",
    },
    {
      template: "{{@trigger-1:Trigger.amount}}",
      description:
        "Reference field 'amount' from a webhook (or manual) trigger. Trigger inputs are spread at the TOP LEVEL of the trigger output - there is no 'body' or 'data' wrapper - and the reference uses the trigger node's actual id (e.g. trigger-1), not a bare 'trigger' alias",
    },
    {
      template: "{{@http-1:Fetch Price.data.price}}",
      description: "Reference 'price' from HTTP request response data",
    },
    {
      template: "{{@read-1:Read Contract.result.liquidityIndex}}",
      description:
        "Named-field access into a tuple/struct read-contract output. Tuple components surface as named keys (configuration, liquidityIndex, etc.); positional indexing like result[1] does NOT work on tuple outputs and a bare step2[1] is never valid",
    },
    {
      template: "{{@read-1:Read Contract.result.holders[0]}}",
      description:
        "Bracket indexing is only valid for ARRAY fields, inside the field path - here `holders` is an address[] output and [0] picks the first element",
    },
    {
      template: `{{@${BUILTIN_NODE_ID}:${BUILTIN_NODE_LABEL}.unixTimestamp}}`,
      description:
        "Current Unix timestamp in seconds (built-in, evaluated at execution time)",
    },
  ],
  notes: [
    "nodeId is the unique identifier of the node (visible in node settings)",
    "Label is the human-readable name shown on the node",
    "Nested fields use dot notation (e.g., data.nested.value)",
    "Trigger inputs (webhook JSON body / event fields) are placed at the TOP LEVEL of the trigger output - reference them as {{@<triggerNodeId>:Trigger.<field>}} (e.g. {{@trigger-1:Trigger.amount}}), NOT {{@trigger:Trigger.body.<field>}}; the bare 'trigger' alias resolves only in calldata/event-trigger contexts, so use the trigger node's real id",
    "Tuple/struct outputs surface their components as NAMED fields - use result.<componentName> (e.g. result.liquidityIndex), NOT positional result[1]",
    "Bracket indexing [n] is only for ARRAY fields, applied inside the field path (e.g. result.items[0]); numeric indices only",
    "Condition expressions use this same reference and path grammar - never a bare step2[1] (this fails validation with an actionable error)",
    "Templates are resolved at runtime before each step executes",
  ],
};

// Helper types Phase 48 + future phases can consume.
export type TriggerKey = keyof typeof TRIGGERS;
export type SystemActionKey = keyof typeof SYSTEM_ACTIONS;

const BOOLEAN_INPUT_PREFIX = "boolean - ";

/**
 * The on/off inputs of a system action: its fields described as boolean. The
 * save validator checks these, so a new one is covered once it is listed here.
 */
export function systemActionToggleKeys(actionType: string): string[] {
  const action = Object.values(SYSTEM_ACTIONS).find(
    (entry) => entry.actionType === actionType
  );
  if (!action) {
    return [];
  }
  const inputs: Record<string, string> = {
    ...action.requiredFields,
    ...("optionalFields" in action ? action.optionalFields : {}),
  };
  return Object.entries(inputs)
    .filter(([, description]) => description.startsWith(BOOLEAN_INPUT_PREFIX))
    .map(([key]) => key);
}
