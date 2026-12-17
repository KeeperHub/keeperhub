---
title: "Lido action reference"
description: "Action types, configuration fields and outputs for the Lido integration."
---

# Lido action reference

> This page is generated from the plugin registry. Do not edit it by hand.

Liquid staking for Ethereum: wrap stETH to wstETH, unwrap back, and query exchange rates

For guidance and examples see the [Lido guide](/plugins/lido).

Set `actionType` in a node's config to the action type shown under each heading. See the [workflow definition](/workflows/definition) page for the node format.

Read actions return the value under `result`: a single unnamed output is `result`, a named one is `result.<name>`, and several outputs are `result.<name>` each. Reference it as `{{@nodeId:Label.result}}`. Integer Solidity types are passed as decimal strings.

| Action | Action type |
| --- | --- |
| Lido: Request stETH Withdrawal | `lido/request-withdrawals` |
| Lido: Request wstETH Withdrawal | `lido/request-withdrawals-wsteth` |
| Lido: Get Withdrawal Requests | `lido/get-withdrawal-requests` |
| Lido: Get Withdrawal Status | `lido/get-withdrawal-status` |
| Lido: Get Last Checkpoint Index | `lido/get-last-checkpoint-index` |
| Lido: Find Withdrawal Checkpoint Hints | `lido/find-checkpoint-hints` |
| Lido: Get Claimable ETH | `lido/get-claimable-ether` |
| Lido: Claim Finalized Withdrawals | `lido/claim-withdrawals` |
| Lido: Wrap stETH to wstETH | `lido/wrap` |
| Lido: Unwrap wstETH to stETH | `lido/unwrap` |
| Lido: Get stETH by wstETH | `lido/get-steth-by-wsteth` |
| Lido: Get wstETH by stETH | `lido/get-wsteth-by-steth` |
| Lido: stETH Per Token (Exchange Rate) | `lido/steth-per-token` |
| Lido: wstETH Per stETH (Inverse Rate) | `lido/tokens-per-steth` |
| Lido: Get wstETH Balance | `lido/get-wsteth-balance` |
| Lido: Get wstETH Total Supply | `lido/get-wsteth-total-supply` |
| Lido: Get wstETH Balance (L2) | `lido/get-wsteth-balance-l2` |
| Lido: Get wstETH Total Supply (L2) | `lido/get-wsteth-total-supply-l2` |
| Lido: Get stETH Balance | `lido/get-steth-balance` |
| Lido: Approve stETH Spending | `lido/approve-steth` |

## Lido: Request stETH Withdrawal

Action type: `lido/request-withdrawals`. Connection: required (`web3`).

Lock one or more stETH amounts in Lido's queue and mint the withdrawal NFT to the specified owner.

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | chain ids `1` | Network. |
| `sendMode` | `string` | No |  | `transaction`, `private-relay` | Send as. How the transaction goes out. "transaction" (the default) sends it to the public mempool. "private-relay" sends it through the network's private relay (Flashbots Protect on Ethereum), only on networks that have one, and is never gas-sponsored. A config with usePrivateMempool: true and no sendMode uses the private relay where the network has one and the public mempool elsewhere, never sponsored. |
| `amounts` | `uint256[]` | Yes |  |  | stETH Amounts (wei) (uint256\[\]). Approve the Lido Withdrawal Queue as the stETH spender before running this request. |
| `owner` | `address` | Yes |  |  | Withdrawal NFT Owner (address). Use the executing wallet if this workflow will also claim the withdrawal later. |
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

## Lido: Request wstETH Withdrawal

Action type: `lido/request-withdrawals-wsteth`. Connection: required (`web3`).

Lock one or more wstETH amounts in Lido's queue and mint the withdrawal NFT to the specified owner.

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | chain ids `1` | Network. |
| `sendMode` | `string` | No |  | `transaction`, `private-relay` | Send as. How the transaction goes out. "transaction" (the default) sends it to the public mempool. "private-relay" sends it through the network's private relay (Flashbots Protect on Ethereum), only on networks that have one, and is never gas-sponsored. A config with usePrivateMempool: true and no sendMode uses the private relay where the network has one and the public mempool elsewhere, never sponsored. |
| `amounts` | `uint256[]` | Yes |  |  | wstETH Amounts (wei) (uint256\[\]). Add a web3/approve-token step for the Lido Withdrawal Queue before running this request. |
| `owner` | `address` | Yes |  |  | Withdrawal NFT Owner (address). Use the executing wallet if this workflow will also claim the withdrawal later. |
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

## Lido: Get Withdrawal Requests

Action type: `lido/get-withdrawal-requests`. Connection: not required.

List withdrawal request IDs owned by an address.

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | chain ids `1` | Network. |
| `owner` | `address` | Yes |  |  | Withdrawal NFT Owner (address). |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `result` | The contract function return value |
| `result.requestsIds` | Withdrawal Request IDs |
| `success` | Whether the operation succeeded |
| `error` | Error message if the operation failed |

## Lido: Get Withdrawal Status

Action type: `lido/get-withdrawal-status`. Connection: not required.

Read the owner, locked amount, and finalization state for withdrawal request IDs.

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | chain ids `1` | Network. |
| `requestIds` | `uint256[]` | Yes |  |  | Request IDs (uint256\[\]). |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `result` | The contract function return value |
| `result.statuses` | Withdrawal Statuses (stETH and share amounts are wei) |
| `success` | Whether the operation succeeded |
| `error` | Error message if the operation failed |

## Lido: Get Last Checkpoint Index

Action type: `lido/get-last-checkpoint-index`. Connection: not required.

Read the final checkpoint index used to calculate claim hints.

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | chain ids `1` | Network. |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `result` | The contract function return value |
| `result.lastCheckpointIndex` | Last Checkpoint Index |
| `success` | Whether the operation succeeded |
| `error` | Error message if the operation failed |

## Lido: Find Withdrawal Checkpoint Hints

Action type: `lido/find-checkpoint-hints`. Connection: not required.

Calculate claim hints for withdrawal request IDs.

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | chain ids `1` | Network. |
| `requestIds` | `uint256[]` | Yes |  |  | Request IDs (uint256\[\]). |
| `firstIndex` | `uint256` | Yes |  |  | First Checkpoint Index (uint256). |
| `lastIndex` | `uint256` | Yes |  |  | Last Checkpoint Index (uint256). |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `result` | The contract function return value |
| `result.hints` | Checkpoint Hints |
| `success` | Whether the operation succeeded |
| `error` | Error message if the operation failed |

## Lido: Get Claimable ETH

Action type: `lido/get-claimable-ether`. Connection: not required.

Read the ETH currently claimable for finalized withdrawal requests.

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | chain ids `1` | Network. |
| `requestIds` | `uint256[]` | Yes |  |  | Request IDs (uint256\[\]). |
| `hints` | `uint256[]` | Yes |  |  | Checkpoint Hints (uint256\[\]). |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `result` | The contract function return value |
| `result.claimableEther` | Claimable ETH Amounts (wei) |
| `success` | Whether the operation succeeded |
| `error` | Error message if the operation failed |

## Lido: Claim Finalized Withdrawals

Action type: `lido/claim-withdrawals`. Connection: required (`web3`).

Claim finalized requests to the request owner. This action has no arbitrary recipient field.

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | chain ids `1` | Network. |
| `sendMode` | `string` | No |  | `transaction`, `private-relay` | Send as. How the transaction goes out. "transaction" (the default) sends it to the public mempool. "private-relay" sends it through the network's private relay (Flashbots Protect on Ethereum), only on networks that have one, and is never gas-sponsored. A config with usePrivateMempool: true and no sendMode uses the private relay where the network has one and the public mempool elsewhere, never sponsored. |
| `requestIds` | `uint256[]` | Yes |  |  | Request IDs (uint256\[\]). |
| `hints` | `uint256[]` | Yes |  |  | Checkpoint Hints (uint256\[\]). |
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

## Lido: Wrap stETH to wstETH

Action type: `lido/wrap`. Connection: required (`web3`).

Wrap stETH tokens into non-rebasing wstETH (requires stETH approval first)

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | chain ids `1`, `11155111` | Network. |
| `sendMode` | `string` | No |  | `transaction`, `private-relay` | Send as. How the transaction goes out. "transaction" (the default) sends it to the public mempool. "private-relay" sends it through the network's private relay (Flashbots Protect on Ethereum), only on networks that have one, and is never gas-sponsored. A config with usePrivateMempool: true and no sendMode uses the private relay where the network has one and the public mempool elsewhere, never sponsored. |
| `_stETHAmount` | `uint256` | Yes |  |  | stETH Amount (wei) (uint256). |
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

## Lido: Unwrap wstETH to stETH

Action type: `lido/unwrap`. Connection: required (`web3`).

Unwrap wstETH back to rebasing stETH at the current exchange rate

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | chain ids `1`, `11155111` | Network. |
| `sendMode` | `string` | No |  | `transaction`, `private-relay` | Send as. How the transaction goes out. "transaction" (the default) sends it to the public mempool. "private-relay" sends it through the network's private relay (Flashbots Protect on Ethereum), only on networks that have one, and is never gas-sponsored. A config with usePrivateMempool: true and no sendMode uses the private relay where the network has one and the public mempool elsewhere, never sponsored. |
| `_wstETHAmount` | `uint256` | Yes |  |  | wstETH Amount (wei) (uint256). |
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

## Lido: Get stETH by wstETH

Action type: `lido/get-steth-by-wsteth`. Connection: not required.

Convert a wstETH amount to its equivalent stETH value at the current rate

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | chain ids `1`, `11155111` | Network. |
| `_wstETHAmount` | `uint256` | Yes |  |  | wstETH Amount (wei) (uint256). |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `result` | stETH Value (wei) |
| `success` | Whether the operation succeeded |
| `error` | Error message if the operation failed |

## Lido: Get wstETH by stETH

Action type: `lido/get-wsteth-by-steth`. Connection: not required.

Convert a stETH amount to its equivalent wstETH value at the current rate

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | chain ids `1`, `11155111` | Network. |
| `_stETHAmount` | `uint256` | Yes |  |  | stETH Amount (wei) (uint256). |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `result` | wstETH Value (wei) |
| `success` | Whether the operation succeeded |
| `error` | Error message if the operation failed |

## Lido: stETH Per Token (Exchange Rate)

Action type: `lido/steth-per-token`. Connection: not required.

Get the current stETH value of 1 wstETH (exchange rate from wstETH to stETH)

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | chain ids `1`, `11155111` | Network. |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `result` | stETH per wstETH (wei) |
| `success` | Whether the operation succeeded |
| `error` | Error message if the operation failed |

## Lido: wstETH Per stETH (Inverse Rate)

Action type: `lido/tokens-per-steth`. Connection: not required.

Get the current wstETH value of 1 stETH (inverse exchange rate)

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | chain ids `1`, `11155111` | Network. |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `result` | wstETH per stETH (wei) |
| `success` | Whether the operation succeeded |
| `error` | Error message if the operation failed |

## Lido: Get wstETH Balance

Action type: `lido/get-wsteth-balance`. Connection: not required.

Check the wstETH balance of an address

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | chain ids `1`, `11155111`, `8453` | Network. |
| `account` | `address` | Yes |  |  | Wallet Address (address). |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `result` | wstETH Balance (wei) |
| `success` | Whether the operation succeeded |
| `error` | Error message if the operation failed |

## Lido: Get wstETH Total Supply

Action type: `lido/get-wsteth-total-supply`. Connection: not required.

Get the total supply of wstETH tokens

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | chain ids `1`, `11155111`, `8453` | Network. |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `result` | Total wstETH Supply (wei) |
| `success` | Whether the operation succeeded |
| `error` | Error message if the operation failed |

## Lido: Get wstETH Balance (L2)

Action type: `lido/get-wsteth-balance-l2`. Connection: not required.

Check the wstETH balance of an address on L2

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | chain ids `8453` | Network. |
| `account` | `address` | Yes |  |  | Wallet Address (address). |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `result` | wstETH Balance (wei) |
| `success` | Whether the operation succeeded |
| `error` | Error message if the operation failed |

## Lido: Get wstETH Total Supply (L2)

Action type: `lido/get-wsteth-total-supply-l2`. Connection: not required.

Get the total supply of wstETH tokens on L2

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | chain ids `8453` | Network. |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `result` | Total wstETH Supply (wei) |
| `success` | Whether the operation succeeded |
| `error` | Error message if the operation failed |

## Lido: Get stETH Balance

Action type: `lido/get-steth-balance`. Connection: not required.

Check the stETH balance of an address

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | chain ids `1`, `11155111` | Network. |
| `account` | `address` | Yes |  |  | Wallet Address (address). |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `result` | stETH Balance (wei) |
| `success` | Whether the operation succeeded |
| `error` | Error message if the operation failed |

## Lido: Approve stETH Spending

Action type: `lido/approve-steth`. Connection: required (`web3`).

Approve the wstETH contract (or another spender) to transfer stETH on your behalf

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | chain ids `1`, `11155111` | Network. |
| `sendMode` | `string` | No |  | `transaction`, `private-relay` | Send as. How the transaction goes out. "transaction" (the default) sends it to the public mempool. "private-relay" sends it through the network's private relay (Flashbots Protect on Ethereum), only on networks that have one, and is never gas-sponsored. A config with usePrivateMempool: true and no sendMode uses the private relay where the network has one and the public mempool elsewhere, never sponsored. |
| `spender` | `address` | Yes |  |  | Spender Address (address). |
| `amount` | `uint256` | Yes |  |  | Approval Amount (wei) (uint256). |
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

## Contracts

| Contract | Chain ids |
| --- | --- |
| Lido Withdrawal Queue | `1` |
| wstETH (Wrapped stETH) | `1`, `11155111` |
| wstETH (Wrapped stETH) - L2 | `8453` |
| stETH (Lido Staked ETH) | `1`, `11155111` |

## Events

Events a workflow can listen for with an Event trigger.

| Event | Slug | Event name | Parameters |
| --- | --- | --- | --- |
| Withdrawal Requested | `withdrawal-requested` | `WithdrawalRequested` | `uint256 indexed requestId`, `address indexed requestor`, `address indexed owner`, `uint256 amountOfStETH`, `uint256 amountOfShares` |
| Withdrawals Finalized | `withdrawals-finalized` | `WithdrawalsFinalized` | `uint256 indexed from`, `uint256 indexed to`, `uint256 amountOfETHLocked`, `uint256 sharesToBurn`, `uint256 timestamp` |
| Withdrawal Claimed | `withdrawal-claimed` | `WithdrawalClaimed` | `uint256 indexed requestId`, `address indexed owner`, `address indexed receiver`, `uint256 amountOfETH` |
| ETH Submitted for stETH | `steth-submitted` | `Submitted` | `address indexed sender`, `uint256 amount`, `address referral` |
