/**
 * Trigger Output Fields
 * Defines output fields for different trigger types to enable template autocomplete
 */

import { type AbiItem, resolveAbiFunction } from "@/lib/abi/utils";
import { missedSlotRunsApply } from "@/lib/workflow/block-trigger-switches";
import type { OutputField } from "@/plugins/registry";

/** Common field available on every trigger type */
const TRIGGERED_AT_FIELD: OutputField = {
  field: "triggeredAt",
  description: "ISO timestamp when the workflow was triggered",
};

/**
 * Get output fields for Event trigger based on ABI and selected event
 */
export function getEventTriggerOutputFields(
  abi: string | undefined,
  eventName: string | undefined
): OutputField[] {
  if (!(abi && eventName)) {
    // Return default event output fields if ABI/event not configured
    return [
      {
        field: "eventName",
        description: "Name of the event that was emitted",
      },
      {
        field: "args",
        description: "Event arguments (decoded parameters)",
      },
      {
        field: "blockNumber",
        description: "Block number where the event was emitted",
      },
      {
        field: "transactionHash",
        description: "Transaction hash that emitted the event",
      },
      {
        field: "address",
        description: "Contract address that emitted the event",
      },
      TRIGGERED_AT_FIELD,
    ];
  }

  try {
    const abiArray = JSON.parse(abi);
    if (!Array.isArray(abiArray)) {
      return getEventTriggerOutputFields(undefined, undefined);
    }

    // Find the event in the ABI
    const event = abiArray.find(
      (item: { type: string; name?: string }) =>
        item.type === "event" && item.name === eventName
    );

    if (!event?.inputs) {
      return getEventTriggerOutputFields(undefined, undefined);
    }

    // Build output fields based on event parameters
    const outputFields: OutputField[] = [
      {
        field: "eventName",
        description: "Name of the event that was emitted",
      },
    ];

    // Add each event parameter as an output field
    // Args are deserialized: uint/int types are BigInt, bool is boolean, strings/addresses are strings
    for (const input of event.inputs) {
      const paramName = input.name || "unnamed";
      const indexed = input.indexed ? " (indexed)" : "";
      let deserializedType: string;
      if (input.type.includes("uint") || input.type.includes("int")) {
        deserializedType = "BigInt";
      } else if (input.type === "bool") {
        deserializedType = "boolean";
      } else {
        deserializedType = "string";
      }
      outputFields.push({
        field: `args.${paramName}`,
        description: `Event parameter: ${input.type}${indexed} (deserialized: ${deserializedType})`,
      });
    }

    // Add standard blockchain event fields
    outputFields.push(
      {
        field: "blockNumber",
        description: "Block number where the event was emitted",
      },
      {
        field: "transactionHash",
        description: "Transaction hash that emitted the event",
      },
      {
        field: "blockHash",
        description: "Hash of the block containing the event",
      },
      {
        field: "address",
        description: "Contract address that emitted the event",
      },
      {
        field: "logIndex",
        description: "Index of the log in the block",
      },
      {
        field: "transactionIndex",
        description: "Index of the transaction in the block",
      },
      TRIGGERED_AT_FIELD
    );

    return outputFields;
  } catch {
    // If ABI parsing fails, return default fields
    return getEventTriggerOutputFields(undefined, undefined);
  }
}

const FUNCTION_CALL_NAME_FIELDS: OutputField[] = [
  { field: "functionName", description: "Name of the called function" },
  {
    field: "functionSignature",
    description: "Function signature, e.g. transfer(address,uint256)",
  },
  { field: "selector", description: "4-byte function selector" },
];

const FUNCTION_CALL_TX_FIELDS: OutputField[] = [
  {
    field: "status",
    description: "success or reverted, from the transaction receipt",
  },
  { field: "gasUsed", description: "Gas used by the transaction" },
  { field: "logsCount", description: "Number of logs the transaction emitted" },
  { field: "from", description: "Sender of the transaction" },
  { field: "to", description: "The watched contract" },
  { field: "value", description: "Native value sent with the call, in wei" },
  { field: "transactionHash", description: "Hash of the transaction" },
  {
    field: "transactionIndex",
    description: "Index of the transaction in the block",
  },
  { field: "blockNumber", description: "Block the transaction was mined in" },
  { field: "blockHash", description: "Hash of that block" },
  { field: "blockTimestamp", description: "Unix timestamp of that block" },
  {
    field: "matches",
    description:
      "Every matching call in the transaction (one for a direct call)",
  },
  TRIGGERED_AT_FIELD,
];

// Function Call trigger outputs, with one args field per input of the function.
function getFunctionCallOutputFields(
  abi: unknown,
  functionName: unknown
): OutputField[] {
  let entry: AbiItem | undefined;
  try {
    const parsed: unknown = typeof abi === "string" ? JSON.parse(abi) : null;
    const resolution = Array.isArray(parsed)
      ? resolveAbiFunction(
          parsed as AbiItem[],
          typeof functionName === "string" ? functionName : undefined
        )
      : null;
    entry = resolution?.status === "found" ? resolution.entry : undefined;
  } catch {
    entry = undefined;
  }
  const argFields: OutputField[] = entry
    ? (entry.inputs ?? []).map((input, index) => ({
        field: `args.${input.name || `arg${index}`}`,
        description: `Call argument: ${input.type}`,
      }))
    : [{ field: "args", description: "Decoded call arguments, by name" }];
  return [
    ...FUNCTION_CALL_NAME_FIELDS,
    ...argFields,
    ...FUNCTION_CALL_TX_FIELDS,
  ];
}

/**
 * Get output fields for Block trigger
 */
// On every run while "Also run when a slot is missed" applies.
const MISSED_SLOT_FIELDS: OutputField[] = [
  {
    field: "missedSlot",
    description:
      "True when no block had arrived 4 s into the slot (a late block does not start a second run), false for a block",
  },
  {
    field: "slotTimestamp",
    description:
      "Start of the slot that fired the run (targetSlot - 1), in Unix seconds",
  },
  {
    field: "targetSlot",
    description:
      "Beacon slot number of the next slot; dedupe on it, not blockNumber",
  },
  {
    field: "targetSlotTimestamp",
    description: "Start of the next slot, in Unix seconds",
  },
];

export function getBlockTriggerOutputFields(
  config: Record<string, unknown> = {}
): OutputField[] {
  const missedSlot = missedSlotRunsApply(config);
  return [
    {
      field: "blockNumber",
      description: "The block height",
    },
    {
      field: "blockHash",
      description: "Hash of the block",
    },
    {
      field: "blockTimestamp",
      description: "Unix timestamp of the block",
    },
    {
      field: "parentHash",
      description: "Hash of the parent block",
    },
    ...(missedSlot ? MISSED_SLOT_FIELDS : []),
    TRIGGERED_AT_FIELD,
  ];
}

/**
 * Get output fields for the Transfer trigger. The watched event
 * is the fixed TIP-20 `TransferWithMemo(from, to, value, memo)`, so the decoded
 * args are known up front (no ABI needed).
 */
export function getTempoPaymentOutputFields(): OutputField[] {
  return [
    { field: "args.from", description: "Sender address of the payment" },
    {
      field: "args.to",
      description: "Recipient address (the watched deposit address)",
    },
    {
      field: "args.value",
      description: "Amount transferred, in the token's smallest unit",
    },
    {
      field: "args.memo",
      description: "The bytes32 memo attached to the transfer",
    },
    {
      field: "args.memoText",
      description:
        "The memo decoded to text (e.g. INV-1042), or empty for a non-text memo",
    },
    {
      field: "transactionHash",
      description: "Hash of the payment transaction",
    },
    { field: "blockNumber", description: "Block height the payment landed in" },
    {
      field: "address",
      description: "The TIP-20 token contract that emitted the event",
    },
    TRIGGERED_AT_FIELD,
  ];
}

/**
 * Get output fields for a trigger node based on its configuration
 */
export function getTriggerOutputFields(
  triggerType: string | undefined,
  config: Record<string, unknown>
): OutputField[] {
  if (triggerType === "Pyth Price") {
    return [
      { field: "feedId", description: "Pyth price feed ID" },
      {
        field: "price",
        description:
          "Integer price string; multiply by 10^exponent for the quote-currency price",
      },
      {
        field: "confidence",
        description: "Integer confidence interval, scaled by the same exponent",
      },
      { field: "exponent", description: "Base-ten price exponent" },
      {
        field: "publishTime",
        description: "Source publication time in Unix seconds",
      },
      {
        field: "sourceUpdateId",
        description:
          "Stable source update identity for this feed and publication time",
      },
      {
        field: "expiresAt",
        description: "Signal expiration time in Unix milliseconds",
      },
      {
        field: "speculative",
        description:
          "True: this upstream signal is not confirmed onchain state",
      },
      {
        field: "direction",
        description: "Configured crossing direction: above or below",
      },
      { field: "threshold", description: "Configured decimal price threshold" },
      TRIGGERED_AT_FIELD,
    ];
  }
  if (triggerType === "Block") {
    return getBlockTriggerOutputFields(config);
  }

  if (triggerType === "Transfer") {
    return getTempoPaymentOutputFields();
  }

  if (triggerType === "Function Call") {
    return getFunctionCallOutputFields(config.contractABI, config.functionName);
  }

  if (triggerType === "Event") {
    const abi = config.contractABI as string | undefined;
    const eventName = config.eventName as string | undefined;
    return getEventTriggerOutputFields(abi, eventName);
  }

  // Schedule, Manual, Webhook and any other trigger type. A webhook's payload
  // keys are listed from its webhookSchema where one is set.
  return [TRIGGERED_AT_FIELD];
}
