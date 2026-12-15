---
title: "Triggers"
description: "Trigger types with their configuration fields and the outputs each one emits."
---

# Triggers

> This page is generated from the plugin registry. Do not edit it by hand.

A workflow starts from one trigger node. Set the trigger node's triggerType to the value shown under each heading.

## Pyth Price

Trigger type: `Pyth Price`.

Native Pyth Hermes price threshold crossing. Upstream signals are speculative, consume the normal execution allowance, and do not guarantee transaction ordering. After startup or a reconnect the first update only re-establishes the baseline; an armed trigger whose price crossed during the gap and is still past the threshold fires on the next update. Requires the operator to configure a Pyth API key on the event worker.

### Inputs

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `feedId` | `string` | Yes | Pyth feed ID, 64 hexadecimal characters, optional 0x prefix |
| `direction` | `string` | Yes | "above" (at or above) or "below" (at or below) |
| `threshold` | `string` | Yes | Decimal quote-currency price, up to 18 decimal places |
| `rearmThreshold` | `string` | Yes | Price must return here before firing again; below the threshold for above, above for below |
| `maxAgeSeconds` | `number or integer string` | No | Signal lifetime, 5 to 300 seconds; default 30. Expired updates and queued signals are discarded. |
| `executionPriority` | `string` | No | "standard" (default) or "low-latency". Low latency starts runs on a pre-warmed runner when one is available, typically in under a second instead of 10-20 seconds, for time-critical workflows. Best effort: when the environment has no pre-warmed runners, none is free, the organization has used its share of fast starts for the minute, or the plan does not include low-latency start (Pro and above), the run starts the standard way. Applies to Schedule, Event, Block, Function Call, Transfer and Pyth Price triggers; ignored for Manual and Webhook triggers and for manual or API runs. |

### Outputs

| Output | Type | Description |
| --- | --- | --- |
| `feedId` | `string` | Pyth feed ID |
| `price` | `string` | Integer price; multiply by 10^exponent |
| `confidence` | `string` | Integer confidence interval with the same exponent |
| `exponent` | `number` | Base-ten price exponent |
| `publishTime` | `number` | Source publication time in Unix seconds |
| `sourceUpdateId` | `string` | Stable feed/publication identity |
| `expiresAt` | `number` | Signal expiration in Unix milliseconds |
| `speculative` | `boolean` | Always true |
| `direction` | `string` | "above" or "below" |
| `threshold` | `string` | Configured decimal price |
| `triggeredAt` | `string` | ISO execution trigger timestamp |

## Manual

Trigger type: `Manual`.

Manually triggered workflow via UI or API

### Inputs

This node takes no configuration fields.

### Outputs

| Output | Type | Description |
| --- | --- | --- |
| `triggeredAt` | `string` | ISO timestamp when the workflow was triggered (available on all trigger types) |

## Schedule

Trigger type: `Schedule`.

Time-based scheduled trigger using cron expressions

### Inputs

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `scheduleCron` | `string` | Yes | Cron expression (e.g., "\*/5 \* \* \* \*" for every 5 minutes, "0 9 \* \* \*" for daily at 9am) |
| `scheduleTimezone` | `string` | No | Timezone (e.g., "America/New\_York", "UTC") |
| `executionPriority` | `string` | No | "standard" (default) or "low-latency". Low latency starts runs on a pre-warmed runner when one is available, typically in under a second instead of 10-20 seconds, for time-critical workflows. Best effort: when the environment has no pre-warmed runners, none is free, the organization has used its share of fast starts for the minute, or the plan does not include low-latency start (Pro and above), the run starts the standard way. Applies to Schedule, Event, Block, Function Call, Transfer and Pyth Price triggers; ignored for Manual and Webhook triggers and for manual or API runs. |

### Outputs

| Output | Type | Description |
| --- | --- | --- |
| `triggeredAt` | `string` | ISO timestamp when the schedule fired (available on all trigger types) |

## Webhook

Trigger type: `Webhook`.

HTTP webhook trigger - workflow executes when webhook URL receives a request. Each top-level key of the JSON request body is an output of the trigger, referenced as `{{@triggerNodeId:Label.<key>}}`; there is no body, headers, method or query wrapper.

### Inputs

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `webhookSchema` | `string` | No | JSON schema for expected payload validation |
| `webhookMockRequest` | `string` | No | Sample JSON payload for testing |

### Outputs

| Output | Type | Description |
| --- | --- | --- |
| `triggeredAt` | `string` | ISO timestamp when the webhook was received (available on all trigger types) |

## Blockchain Event

Trigger type: `Event`.

Blockchain event trigger - listens for smart contract events on-chain

### Inputs

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `network` | `string` | Yes | Chain ID to listen on (e.g., "1" for Ethereum, "11155111" for Sepolia) |
| `contractAddress` | `string` | Yes | Contract address to watch for events |
| `contractABI` | `string` | Yes | Contract ABI JSON (auto-fetched if contract is verified) |
| `eventName` | `string` | Yes | Event name to listen for (e.g., "Transfer", "Approval") |
| `executionPriority` | `string` | No | "standard" (default) or "low-latency". Low latency starts runs on a pre-warmed runner when one is available, typically in under a second instead of 10-20 seconds, for time-critical workflows. Best effort: when the environment has no pre-warmed runners, none is free, the organization has used its share of fast starts for the minute, or the plan does not include low-latency start (Pro and above), the run starts the standard way. Applies to Schedule, Event, Block, Function Call, Transfer and Pyth Price triggers; ignored for Manual and Webhook triggers and for manual or API runs. |

### Outputs

| Output | Type | Description |
| --- | --- | --- |
| `eventName` | `string` | Name of the event that was emitted |
| `args` | `object` | Event arguments (decoded parameters from ABI) |
| `blockNumber` | `number` | Block number where event was emitted |
| `transactionHash` | `string` | Transaction hash that emitted the event |
| `address` | `string` | Contract address that emitted the event |
| `logIndex` | `number` | Index of the log in the block |
| `triggeredAt` | `string` | ISO timestamp when the event was detected (available on all trigger types) |

## Block

Trigger type: `Block`.

Blockchain block trigger - fires workflow at block intervals on a chain

### Inputs

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `network` | `string` | Yes | Chain ID (e.g., "1" for Ethereum, "8453" for Base) |
| `blockInterval` | `string` | Yes | Fire every N blocks (e.g., "1" for every block, "10" for every 10th) |
| `executionPriority` | `string` | No | "standard" (default) or "low-latency". Low latency starts runs on a pre-warmed runner when one is available, typically in under a second instead of 10-20 seconds, for time-critical workflows. Best effort: when the environment has no pre-warmed runners, none is free, the organization has used its share of fast starts for the minute, or the plan does not include low-latency start (Pro and above), the run starts the standard way. Applies to Schedule, Event, Block, Function Call, Transfer and Pyth Price triggers; ignored for Manual and Webhook triggers and for manual or API runs. |
| `skipIfRunning` | `string` | No | EVM networks only. "true": a block that fires while a run of this workflow is still pending or running does not start a run; one Skipped row per blocking run counts the skipped blocks and slots, once each (a repeat within 2 minutes is not counted again). Runs started through the listed-workflow call endpoint do not block, and a run older than the stale-run limit (30 minutes by default) with no step finished within that limit no longer blocks. true and "true" are both accepted. Default "false" |
| `runOnMissedSlot` | `string` | No | "true": when no block arrives 4 s into a slot, the workflow runs anyway; at most one run per slot. Takes effect only on Ethereum Mainnet, Sepolia and Hoodi with blockInterval 1; saved but ignored otherwise. Best effort. true and "true" are both accepted. Default "false" |

### Outputs

| Output | Type | Description |
| --- | --- | --- |
| `blockNumber` | `number` | EVM: the block number (on a missed-slot run, the latest block) |
| `blockHash` | `string` | EVM: hash of the block |
| `blockTimestamp` | `number` | EVM: Unix timestamp of the block |
| `parentHash` | `string` | EVM: hash of the parent block |
| `missedSlot` | `boolean` | With runOnMissedSlot: true when no block had arrived 4 s into the slot (a late block may still land; it does not start a second run), false for a block; absent otherwise |
| `slotTimestamp` | `number` | With runOnMissedSlot: start of the slot that fired the run (targetSlot - 1), in Unix seconds |
| `targetSlot` | `number` | With runOnMissedSlot: beacon slot number of the slot after slotTimestamp's slot; dedupe on it rather than blockNumber |
| `targetSlotTimestamp` | `number` | With runOnMissedSlot: start of the slot after it (Unix seconds) |
| `chainType` | `string` | Solana: "solana"; absent on EVM block triggers |
| `slot` | `number` | Solana: the slot the block was produced in |
| `blockHeight` | `number` | Solana: the block height (null for skipped/empty slots) |
| `blockhash` | `string` | Solana: the block hash (note: lower-case, distinct from EVM blockHash) |
| `blockTime` | `number` | Solana: Unix timestamp of the block (may be null) |
| `parentSlot` | `number` | Solana: the parent slot |
| `triggeredAt` | `string` | ISO timestamp when the block was detected (available on all trigger types) |

## Function Call

Trigger type: `Function Call`.

Fires once for each mined transaction that calls a function on a contract directly (the transaction's to is the contract), with optional argument filters. Calls made by another contract are not seen. For a proxy, set the proxy address and the implementation ABI. Reverted transactions also fire; check status.

### Inputs

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `network` | `string` | Yes | EVM chain ID (e.g., "1" for Ethereum, "8453" for Base) |
| `contractAddress` | `string` | Yes | Literal contract address the transaction is sent to (no template) |
| `contractABI` | `string` | Yes | Contract ABI JSON containing the function (auto-fetched in the editor if the contract is verified) |
| `functionName` | `string` | Yes | Function to watch: its name, or its full signature when the ABI has overloads (e.g., "transfer(address,uint256)") |
| `functionArgs` | `string` | No | JSON array of argument filters, one per function argument in order; "" matches any value, otherwise the decoded value must equal it (case-insensitive). Same semantics as the Query Transaction History action. Example: \["0xabc...", ""\] |
| `scope` | `string` | No | Which calls are watched. Only "direct" (top-level calls) is supported, and is the default |
| `executionPriority` | `string` | No | "standard" (default) or "low-latency". Low latency starts runs on a pre-warmed runner when one is available, typically in under a second instead of 10-20 seconds, for time-critical workflows. Best effort: when the environment has no pre-warmed runners, none is free, the organization has used its share of fast starts for the minute, or the plan does not include low-latency start (Pro and above), the run starts the standard way. Applies to Schedule, Event, Block, Function Call, Transfer and Pyth Price triggers; ignored for Manual and Webhook triggers and for manual or API runs. |

### Outputs

| Output | Type | Description |
| --- | --- | --- |
| `functionName` | `string` | Name of the called function |
| `functionSignature` | `string` | Signature, e.g. "transfer(address,uint256)" |
| `selector` | `string` | 4-byte function selector |
| `args` | `object` | Decoded call arguments, by parameter name |
| `status` | `string` | "success" or "reverted", from the transaction receipt |
| `gasUsed` | `string` | Gas used by the transaction |
| `logsCount` | `number` | Number of logs the transaction emitted |
| `from` | `string` | Sender of the transaction |
| `to` | `string` | The watched contract |
| `value` | `string` | Native value sent with the call, in wei |
| `transactionHash` | `string` | Hash of the transaction |
| `transactionIndex` | `number` | Index of the transaction in the block |
| `blockNumber` | `number` | Block the transaction was mined in |
| `blockHash` | `string` | Hash of that block |
| `blockTimestamp` | `number` | Unix timestamp of that block |
| `chainId` | `number` | Chain ID |
| `matches` | `array` | Every matching call in the transaction, each with functionName, functionSignature, selector and args (one entry for a direct call) |
| `triggeredAt` | `string` | ISO timestamp when the call was detected (available on all trigger types) |

## Transfer

Trigger type: `Transfer`.

Fires when a TIP-20 TransferWithMemo payment lands on a watched Tempo address, with an optional memo filter for invoice matching

### Inputs

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `network` | `string` | Yes | Tempo chain ID ("4217" mainnet, "42431" Moderato) |
| `contractAddress` | `string` | Yes | TIP-20 stablecoin token contract to watch for payments |
| `recipientAddress` | `string` | Yes | The deposit address to match against the transfer recipient |
| `memo` | `string` | No | Only fire when the transfer memo matches. A 0x + 64-hex value matches exactly; a shorter string matches as a prefix |
| `executionPriority` | `string` | No | "standard" (default) or "low-latency". Low latency starts runs on a pre-warmed runner when one is available, typically in under a second instead of 10-20 seconds, for time-critical workflows. Best effort: when the environment has no pre-warmed runners, none is free, the organization has used its share of fast starts for the minute, or the plan does not include low-latency start (Pro and above), the run starts the standard way. Applies to Schedule, Event, Block, Function Call, Transfer and Pyth Price triggers; ignored for Manual and Webhook triggers and for manual or API runs. |

### Outputs

| Output | Type | Description |
| --- | --- | --- |
| `args.from` | `string` | Sender address of the payment |
| `args.to` | `string` | Recipient address (the watched deposit address) |
| `args.value` | `string` | Amount transferred, in the token's smallest unit |
| `args.memo` | `string` | The bytes32 memo attached to the transfer |
| `args.memoText` | `string` | The memo decoded to text (e.g. INV-1042), or empty for a non-text memo |
| `transactionHash` | `string` | Hash of the payment transaction |
| `blockNumber` | `number` | Block height the payment landed in |
| `address` | `string` | The TIP-20 token contract that emitted the event |
| `triggeredAt` | `string` | ISO timestamp when the payment was detected (available on all trigger types) |
