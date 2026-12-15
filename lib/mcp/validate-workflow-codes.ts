// Stable kebab-case codes for validate_workflow. Adding a code is
// additive — agents tolerate unknown codes (treat as a generic warning
// or error per the response shape). Renaming a code is a breaking
// change for any downstream parser; do not rename existing codes.

export const VALIDATION_ERROR_CODES = {
  EMPTY_NODES_ARRAY: "empty-nodes-array",
  UNKNOWN_EDGE_REFERENCE: "unknown-edge-reference",
  MISSING_TRIGGER_CONFIG: "missing-trigger-config",
  BARE_AT_LITERAL_IN_TEMPLATE: "bare-at-literal-in-template",
  MISSING_INPUT_SCHEMA_ON_LISTED: "missing-input-schema-on-listed",
  UNKNOWN_OUTPUT_MAPPING_NODE: "unknown-output-mapping-node",
  MISSING_WRITE_ACTION_FOR_WRITE_WORKFLOW:
    "missing-write-action-for-write-workflow",
  // Web3 codes added in Plan 48-02:
  UNKNOWN_CHAIN_ID: "unknown-chain-id",
  INVALID_TOKEN_ADDRESS: "invalid-token-address",
  // Event-trigger registration codes. Each names a condition under which the
  // event tracker declines to register the workflow, or its listener fails to
  // start, without anything reaching the user. See validate-workflow-trigger.ts.
  TRIGGER_MISSING_NETWORK: "trigger-missing-network",
  TRIGGER_CHAIN_HAS_NO_WEBSOCKET: "trigger-chain-has-no-websocket",
  TRIGGER_MISSING_CONTRACT_ADDRESS: "trigger-missing-contract-address",
  TRIGGER_MISSING_EVENT_NAME: "trigger-missing-event-name",
  TRIGGER_MISSING_ABI: "trigger-missing-abi",
  TRIGGER_ABI_NOT_JSON: "trigger-abi-not-json",
  TRIGGER_ABI_NOT_ARRAY: "trigger-abi-not-array",
  TRIGGER_ABI_HAS_NO_EVENTS: "trigger-abi-has-no-events",
  TRIGGER_ABI_EVENT_MISSING_INPUTS: "trigger-abi-event-missing-inputs",
  TRIGGER_EVENT_NOT_IN_ABI: "trigger-event-not-in-abi",
  TRIGGER_EVENT_NAME_AMBIGUOUS: "trigger-event-name-ambiguous",
  // Function Call trigger: the function is missing, or a value the
  // transaction dispatcher could never match on.
  TRIGGER_MISSING_FUNCTION_NAME: "trigger-missing-function-name",
  TRIGGER_INVALID_FUNCTION_CALL: "trigger-invalid-function-call",
  // A Send as setting a save would refuse (sendMode, bundle settings).
  INVALID_SEND_MODE: "invalid-send-mode",
  // A copied step whose Safe isn't in the organization's wallets has no sender yet.
  SENDER_NOT_CHOSEN: "sender-not-chosen",
} as const;

export const VALIDATION_WARNING_CODES = {
  WRITE_ACTION_ON_READ_WORKFLOW: "write-action-on-read-workflow",
  // ABI deep-check code added in Plan 48-03:
  LOW_CONFIDENCE_ABI_MATCH: "low-confidence-abi-match",
  // Configure-time hint: write-contract uses an allowance-consuming method
  // (transferFrom / redeem / withdrawFrom) with no check-allowance node.
  MISSING_ALLOWANCE_PREFLIGHT: "missing-allowance-preflight",
  // Configure-time hint: an approve (approve-token, or write-contract calling
  // approve) with no check-allowance node upstream. Not a redundancy claim.
  APPROVE_WITHOUT_ALLOWANCE_CHECK: "approve-without-allowance-check",
  // Configure-time hint: a signer-routed node sets `integrationId`, which the
  // runtime does not read. Sender routing comes from `web3Connection`.
  SIGNER_ROUTING_KEY_IGNORED: "signer-routing-key-ignored",
  // A trigger's executionPriority is unknown, or low-latency on a trigger
  // type it does not apply to; the run starts the standard way.
  EXECUTION_PRIORITY_IGNORED: "execution-priority-ignored",
} as const;

export type ValidationErrorCode =
  (typeof VALIDATION_ERROR_CODES)[keyof typeof VALIDATION_ERROR_CODES];
export type ValidationWarningCode =
  (typeof VALIDATION_WARNING_CODES)[keyof typeof VALIDATION_WARNING_CODES];
