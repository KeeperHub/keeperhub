---
title: "Renzo action reference"
description: "Action types, configuration fields and outputs for the Renzo integration."
---

# Renzo action reference

> This page is generated from the plugin registry. Do not edit it by hand.

Liquid restaking on Ethereum. Deposit ETH to mint ezETH, a non-rebasing restaked-ETH token earning staking plus EigenLayer restaking rewards, and read both halves of the deposit pause gate plus ezETH balances.

For guidance and examples see the [Renzo guide](/plugins/renzo).

Set `actionType` in a node's config to the action type shown under each heading. See the [workflow definition](/workflows/definition) page for the node format.

Read actions return the value under `result`: a single unnamed output is `result`, a named one is `result.<name>`, and several outputs are `result.<name>` each. Reference it as `{{@nodeId:Label.result}}`. Integer Solidity types are passed as decimal strings.

| Action | Action type |
| --- | --- |
| Renzo: Stake ETH for ezETH | `renzo/stake` |
| Renzo: Check Manager Pause Flag | `renzo/paused` |
| Renzo: Check Risk Oracle Deposit Pause | `renzo/deposit-paused` |
| Renzo: Get ezETH Balance | `renzo/ez-balance-of` |
| Renzo: Get ezETH Total Supply | `renzo/ez-total-supply` |

## Renzo: Stake ETH for ezETH

Action type: `renzo/stake`. Connection: required (`web3`).

Deposit native ETH into the Renzo Restake Manager and mint ezETH to the sending address. Send ETH value with the transaction; the manager returns ezETH tracking the deposit plus staking and restaking rewards. depositETH() takes no arguments, so there is no minimum-received bound to set: the mint is whatever the Renzo oracle prices the deposit at when the transaction lands.

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | chain ids `1` | Network. |
| `sendMode` | `string` | No |  | `transaction`, `private-relay` | Send as. How the transaction goes out. "transaction" (the default) sends it to the public mempool. "private-relay" sends it through the network's private relay (Flashbots Protect on Ethereum), only on networks that have one, and is never gas-sponsored. A config with usePrivateMempool: true and no sendMode uses the private relay where the network has one and the public mempool elsewhere, never sponsored. |
| `ethValue` | `string` | Yes |  |  | ETH Value. |
| `gasLimitMultiplier` | `string` | No |  |  | Gas Limit. |
| `sponsorGas` | `boolean` | No | `true` |  | Sponsor gas. When on, the transaction goes through gas sponsorship first and falls back to your own wallet if sponsorship is unavailable on this network or your credits are spent. Turn it off to always pay gas from your own wallet. Sponsorship is never used when Send as is not Normal transaction or the node signs through a Safe, and on Write Contract when Simulate at is set to Next block. Shown when the network supports gas sponsorship. |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `success` | Whether the operation succeeded |
| `error` | Error message if the operation failed |
| `transactionHash` | Transaction hash |
| `transactionLink` | Explorer link to transaction |
| `route` | How KeeperHub routed the send on an EVM network: public (the public mempool, through your RPC or the chain's default RPC), private-relay (accepted by the private relay chosen in Send as), sponsored (gas-sponsored), bundle (Write Contract sent as a bundle to block builders), bundle-and-public (sent as a bundle and to the public mempool), skipped-in-flight (Write Contract with Send as Bundle sent nothing because this workflow's earlier bundle could still land, or an earlier run's public copy is not mined yet: KeeperHub checks it every few minutes and stops waiting after a day) or waiting (Write Contract with Send as Bundle sent nothing because its Not before time is still too far ahead, Max Fee held back the targets ahead, or KeeperHub had paused bundle sends, with paused true, or could not check whether they are on, with switchUnread true). Through a Safe, the route of the transaction your wallet sent to the Safe. Absent when nothing was sent (except skipped-in-flight and waiting), or when only the private relay was tried and it never confirmed taking the transaction; more values may be added. |
| `included` | True when the transaction was seen in a block (one confirmation, not final); it may have reverted, so check error too. False when it was sent but is not in a block, and on a skipped-in-flight or waiting bundle step (a paused one included). Absent when route is absent. |

External documentation: https://docs.renzoprotocol.com/docs/contracts/ethereum-mainnet

## Renzo: Check Manager Pause Flag

Action type: `renzo/paused`. Connection: not required.

Read the Renzo Restake Manager's own pause flag. This is one of the two conditions that halt deposits: the manager reverts a deposit when this flag is set OR when the risk-oracle middleware reports deposits paused. A workflow gating on whether deposits are accepted must read Check Risk Oracle Deposit Pause as well.

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | chain ids `1` | Network. |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `result` | The contract function return value |
| `result.paused` | Manager Paused |
| `success` | Whether the operation succeeded |
| `error` | Error message if the operation failed |

External documentation: https://docs.renzoprotocol.com/docs/contracts/ethereum-mainnet

## Renzo: Check Risk Oracle Deposit Pause

Action type: `renzo/deposit-paused`. Connection: not required.

Read whether Renzo's risk-oracle middleware has deposits paused. This is the second of the two conditions that halt deposits: the Restake Manager reverts a deposit when this is true OR when its own pause flag is set. A workflow gating on whether deposits are accepted must read Check Manager Pause Flag as well.

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | chain ids `1` | Network. |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `result` | The contract function return value |
| `result.depositPaused` | Risk Oracle Deposits Paused |
| `success` | Whether the operation succeeded |
| `error` | Error message if the operation failed |

External documentation: https://docs.renzoprotocol.com/docs/contracts/ethereum-mainnet

## Renzo: Get ezETH Balance

Action type: `renzo/ez-balance-of`. Connection: not required.

Check the ezETH balance of an address.

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | chain ids `1` | Network. |
| `account` | `address` | Yes |  |  | Wallet Address (address). Address whose ezETH balance will be read. |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `result` | The contract function return value |
| `result.balance` | ezETH Balance (wei) |
| `success` | Whether the operation succeeded |
| `error` | Error message if the operation failed |

External documentation: https://docs.renzoprotocol.com/docs/contracts/ethereum-mainnet

## Renzo: Get ezETH Total Supply

Action type: `renzo/ez-total-supply`. Connection: not required.

Get the total supply of ezETH in circulation.

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | chain ids `1` | Network. |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `result` | The contract function return value |
| `result.totalSupply` | Total ezETH Supply (wei) |
| `success` | Whether the operation succeeded |
| `error` | Error message if the operation failed |

External documentation: https://docs.renzoprotocol.com/docs/contracts/ethereum-mainnet

## Contracts

| Contract | Chain ids |
| --- | --- |
| Renzo Restake Manager | `1` |
| Renzo Risk Oracle Middleware | `1` |
| ezETH Token | `1` |
