---
title: "Tempo action reference"
description: "Action types, configuration fields and outputs for the Tempo integration."
---

# Tempo action reference

> This page is generated from the plugin registry. Do not edit it by hand.

Send stablecoin payments on Tempo with on-chain memos and atomic batch payouts, using your KeeperHub wallet

For guidance and examples see the [Tempo guide](/plugins/tempo).

Set `actionType` in a node's config to the action type shown under each heading. See the [workflow definition](/workflows/definition) page for the node format.

| Action | Action type |
| --- | --- |
| Transfer with Memo | `tempo/transfer-with-memo` |
| Batch Payout | `tempo/batch-payout` |
| Swap Stablecoins | `tempo/dex-swap` |
| Sign & Hold Payment | `tempo/hold-payment` |

## Transfer with Memo

Action type: `tempo/transfer-with-memo`. Connection: not required.

Send a TIP-20 stablecoin payment on Tempo carrying an on-chain bytes32 memo (e.g. an invoice or pay-run reference)

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | chain ids `4217`, `42431` | Network. |
| `tokenConfig` | `string` | Yes |  |  | Token. |
| `amount` | `string` | Yes |  |  | Amount. |
| `recipientAddress` | `string` | Yes |  |  | Recipient Address. |
| `memo` | `string` | No |  |  | Memo. Attached on-chain as an indexed bytes32 topic. Plain text (\<= 31 bytes) is utf8-encoded; a 0x + 64-hex value is used verbatim (e.g. a receipt hash). |
| `validBefore` | `string` | No |  |  | Expire if not settled by. Optional on-chain expiry: if the transfer is not included by this time it fails instead of lingering. A fixed date+timezone, a relative offset (e.g. +15m from the run), or a value from another step. Leave blank for no expiry. |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `success` | Whether the transfer succeeded |
| `transactionHash` | The transaction hash of the transfer |
| `transactionLink` | Explorer link to view the transaction |
| `from` | The sending wallet address |
| `to` | The recipient address |
| `amount` | The amount transferred (human-readable) |
| `memo` | The bytes32 memo attached to the transfer |
| `validBefore` | On-chain expiry enforced (unix seconds), or null if none set |
| `chainId` | The Tempo chain id used |
| `error` | Error message if the transfer failed |

## Batch Payout

Action type: `tempo/batch-payout`. Connection: not required.

Pay many recipients in one atomic Tempo transaction, each payment stamped with its own memo. All payments settle together or none do.

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | chain ids `4217`, `42431` | Network. |
| `tokenConfig` | `string` | Yes |  |  | Token. |
| `payouts` | `string` | Yes |  |  | Payouts. JSON array of payments. Each entry needs "recipient" and "amount"; "memo" is optional and falls back to the shared memo below. Attached on-chain as an indexed bytes32 topic. Plain text (\<= 31 bytes) is utf8-encoded; a 0x + 64-hex value is used verbatim (e.g. a receipt hash). |
| `memo` | `string` | No |  |  | Shared Memo. Applied to every payment that does not set its own memo (e.g. a pay-run id). Attached on-chain as an indexed bytes32 topic. Plain text (\<= 31 bytes) is utf8-encoded; a 0x + 64-hex value is used verbatim (e.g. a receipt hash). |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `success` | Whether the batch payout succeeded |
| `transactionHash` | The transaction hash of the atomic batch |
| `transactionLink` | Explorer link to view the transaction |
| `from` | The sending wallet address |
| `payoutCount` | Number of payments included in the batch |
| `totalAmount` | Total amount paid across the batch (human-readable) |
| `chainId` | The Tempo chain id used |
| `error` | Error message if the batch payout failed |

## Swap Stablecoins

Action type: `tempo/dex-swap`. Connection: not required.

Market-swap one Tempo stablecoin for another on the enshrined DEX, protected by a minimum-output slippage floor

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | chain ids `4217`, `42431` | Network. |
| `tokenInConfig` | `string` | Yes |  |  | Sell Token. |
| `tokenOutConfig` | `string` | Yes |  |  | Buy Token. |
| `amountIn` | `string` | Yes |  |  | Amount to Sell. |
| `slippageBps` | `number` | No | `50` | min 0, max 9999 | Max Slippage (bps). Maximum slippage in basis points (50 = 0.5%). The swap reverts if the output falls below this floor. |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `success` | Whether the swap succeeded |
| `transactionHash` | The transaction hash of the swap |
| `transactionLink` | Explorer link to view the transaction |
| `from` | The swapping wallet address |
| `tokenIn` | Symbol of the token sold |
| `tokenOut` | Symbol of the token bought |
| `amountIn` | Amount sold (human-readable) |
| `quotedOut` | Quoted output amount at execution time (human-readable) |
| `minAmountOut` | Minimum output enforced after slippage (human-readable) |
| `chainId` | The Tempo chain id used |
| `error` | Error message if the swap failed |

## Sign & Hold Payment

Action type: `tempo/hold-payment`. Connection: not required.

Sign a stablecoin payment now and hold the signed transaction to broadcast later, on demand or at a scheduled time. The on-chain validity window guarantees it can never settle after its deadline.

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | chain ids `4217`, `42431` | Network. |
| `tokenConfig` | `string` | Yes |  |  | Token. |
| `amount` | `string` | Yes |  |  | Amount. |
| `recipientAddress` | `string` | Yes |  |  | Recipient Address. |
| `memo` | `string` | No |  |  | Memo. Attached on-chain as an indexed bytes32 topic. Plain text (\<= 31 bytes) is utf8-encoded; a 0x + 64-hex value is used verbatim (e.g. a receipt hash). |
| `broadcastMode` | `string` | No | `manual` | `manual`, `schedule` | Release. Manual holds are released from the Held Payments page by an organization owner. Scheduled holds fire automatically at the broadcast time. |
| `broadcastAt` | `string` | No |  |  | Broadcast At. Required when Release is 'At a scheduled time'. A fixed date+timezone, a relative offset (e.g. +2h from the run), or a value from another step. |
| `validBefore` | `string` | No |  |  | Valid Before. On-chain deadline after which the payment can no longer settle. A fixed date, a relative offset (e.g. +1h from the run), or a value from another step. Defaults to 24 hours from now (manual) or 1 hour past the broadcast time (scheduled). |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `success` | Whether the payment was held |
| `paymentId` | Id of the held payment, used later to broadcast or cancel it |
| `precomputedHash` | The transaction hash the signed payment will settle as |
| `from` | The sending wallet address |
| `to` | The recipient address |
| `amount` | The amount held (human-readable) |
| `memo` | The bytes32 memo attached to the payment |
| `broadcastMode` | Whether the hold is released manually or on a schedule |
| `broadcastAt` | Scheduled broadcast time (ISO), or null for manual |
| `validBefore` | On-chain deadline after which the payment can no longer settle (unix seconds) |
| `status` | The held payment status (pending) |
| `chainId` | The Tempo chain id used |
| `error` | Error message if the hold failed |
