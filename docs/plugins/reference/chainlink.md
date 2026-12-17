---
title: "Chainlink action reference"
description: "Action types, configuration fields and outputs for the Chainlink integration."
---

# Chainlink action reference

> This page is generated from the plugin registry. Do not edit it by hand.

Chainlink oracle price feeds and CCIP cross-chain messaging - read prices via AggregatorV3Interface, bridge tokens and data via CCIP Router

For guidance and examples see the [Chainlink guide](/plugins/chainlink).

Set `actionType` in a node's config to the action type shown under each heading. See the [workflow definition](/workflows/definition) page for the node format.

Read actions return the value under `result`: a single unnamed output is `result`, a named one is `result.<name>`, and several outputs are `result.<name>` each. Reference it as `{{@nodeId:Label.result}}`. Integer Solidity types are passed as decimal strings.

| Action | Action type |
| --- | --- |
| Chainlink: CCIP Get Fee | `chainlink/ccip-get-fee` |
| Chainlink: CCIP Send | `chainlink/ccip-send` |
| Chainlink: CCIP-BnM Drip (Testnet) | `chainlink/ccip-bnm-drip` |
| Chainlink: CCIP Approve Bridge Token | `chainlink/ccip-approve-bridge-token` |
| Chainlink: CCIP Check Bridge Token Balance | `chainlink/ccip-check-bridge-balance` |
| Chainlink: CCIP Check Bridge Token Allowance | `chainlink/ccip-check-bridge-allowance` |
| Chainlink: CCIP Approve Fee Token | `chainlink/ccip-approve-fee-token` |
| Chainlink: CCIP Check Fee Token Balance | `chainlink/ccip-check-fee-balance` |
| Chainlink: CCIP Check Fee Token Allowance | `chainlink/ccip-check-fee-allowance` |
| Chainlink: Get ETH/USD Latest Round Data | `chainlink/eth-usd-latest-round-data` |
| Chainlink: Get ETH/USD Decimals | `chainlink/eth-usd-decimals` |
| Chainlink: Get BTC/USD Latest Round Data | `chainlink/btc-usd-latest-round-data` |
| Chainlink: Get BTC/USD Decimals | `chainlink/btc-usd-decimals` |
| Chainlink: Get LINK/USD Latest Round Data | `chainlink/link-usd-latest-round-data` |
| Chainlink: Get LINK/USD Decimals | `chainlink/link-usd-decimals` |
| Chainlink: Get USDC/USD Latest Round Data | `chainlink/usdc-usd-latest-round-data` |
| Chainlink: Get USDC/USD Decimals | `chainlink/usdc-usd-decimals` |
| Chainlink: Get DAI/USD Latest Round Data | `chainlink/dai-usd-latest-round-data` |
| Chainlink: Get DAI/USD Decimals | `chainlink/dai-usd-decimals` |
| Chainlink: Get USDT/USD Latest Round Data | `chainlink/usdt-usd-latest-round-data` |
| Chainlink: Get USDT/USD Decimals | `chainlink/usdt-usd-decimals` |
| Chainlink: Get LINK/ETH Latest Round Data | `chainlink/link-eth-latest-round-data` |
| Chainlink: Get LINK/ETH Decimals | `chainlink/link-eth-decimals` |
| Chainlink: Get BTC/ETH Latest Round Data | `chainlink/btc-eth-latest-round-data` |
| Chainlink: Get BTC/ETH Decimals | `chainlink/btc-eth-decimals` |
| Chainlink: Get Latest Round Data (Custom Feed) | `chainlink/latest-round-data` |
| Chainlink: Get Round Data (Custom Feed) | `chainlink/get-round-data` |
| Chainlink: Get Latest Answer (Custom Feed) | `chainlink/latest-answer` |
| Chainlink: Get Decimals (Custom Feed) | `chainlink/decimals` |
| Chainlink: Get Description (Custom Feed) | `chainlink/description` |
| Chainlink: Get Version (Custom Feed) | `chainlink/version` |

## Chainlink: CCIP Get Fee

Action type: `chainlink/ccip-get-fee`. Connection: not required.

Quote the LINK (or native) fee for a CCIP cross-chain message before sending

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | chain ids `1`, `56`, `97`, `137`, `8453`, `42161`, `43113`, `43114`, `80002`, `84532`, `421614`, `11155111` | Network. |
| `destinationChainSelector` | `uint64` | Yes |  |  | Destination Chain Selector (uint64). CCIP chain selector for the target network. This is not the same as chain ID - each CCIP lane has a unique selector. |
| `receiver` | `address` | Yes |  |  | Receiver Address (address). The destination address that will receive the tokens and/or data. Enter a standard EVM address - it is automatically abi-encoded for the CCIP message. |
| `tokenAmounts` | `tuple[]` | Yes |  |  | Token Amounts (tuple\[\]). Tokens to bridge. Each entry specifies a token contract address and amount in the token's smallest unit (wei). Leave empty for data-only messages. |
| `feeToken` | `address` | Yes |  |  | Fee Token Address (address). Token used to pay CCIP fees. Use the LINK token address to pay in LINK, or 0x0000000000000000000000000000000000000000 to pay in native gas (sent as msg.value). |
| `data` | `bytes` | No | `0x` |  | Data Payload (bytes). Arbitrary bytes payload sent alongside tokens. Use 0x (empty) for token-only transfers. Only needed when sending instructions to a contract that implements ccipReceive on the destination chain. |
| `extraArgs` | `bytes` | No | `0x97a657c90000000000000000000000000000000000000000000000000000000000000000` |  | Extra Args (bytes). Encoded execution options for the destination chain. Default sets gasLimit=0, which is correct for EOA token transfers. Increase gasLimit when the receiver is a contract that runs logic in ccipReceive. |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `result` | The contract function return value |
| `result.fee` | Fee Amount (wei) |
| `success` | Whether the operation succeeded |
| `error` | Error message if the operation failed |

## Chainlink: CCIP Send

Action type: `chainlink/ccip-send`. Connection: required (`web3`).

Send a cross-chain message (token transfer and/or arbitrary data) via Chainlink CCIP

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | chain ids `1`, `56`, `97`, `137`, `8453`, `42161`, `43113`, `43114`, `80002`, `84532`, `421614`, `11155111` | Network. |
| `sendMode` | `string` | No |  | `transaction`, `private-relay` | Send as. How the transaction goes out. "transaction" (the default) sends it to the public mempool. "private-relay" sends it through the network's private relay (Flashbots Protect on Ethereum), only on networks that have one, and is never gas-sponsored. A config with usePrivateMempool: true and no sendMode uses the private relay where the network has one and the public mempool elsewhere, never sponsored. |
| `ethValue` | `string` | No |  |  | ETH Value. |
| `destinationChainSelector` | `uint64` | Yes |  |  | Destination Chain Selector (uint64). CCIP chain selector for the target network. This is not the same as chain ID - each CCIP lane has a unique selector. |
| `receiver` | `address` | Yes |  |  | Receiver Address (address). The destination address that will receive the tokens and/or data. Enter a standard EVM address - it is automatically abi-encoded for the CCIP message. |
| `tokenAmounts` | `tuple[]` | Yes |  |  | Token Amounts (tuple\[\]). Tokens to bridge. Each entry specifies a token contract address and amount in the token's smallest unit (wei). Leave empty for data-only messages. |
| `feeToken` | `address` | Yes |  |  | Fee Token Address (address). Token used to pay CCIP fees. Use the LINK token address to pay in LINK, or 0x0000000000000000000000000000000000000000 to pay in native gas (sent as msg.value). |
| `data` | `bytes` | No | `0x` |  | Data Payload (bytes). Arbitrary bytes payload sent alongside tokens. Use 0x (empty) for token-only transfers. Only needed when sending instructions to a contract that implements ccipReceive on the destination chain. |
| `extraArgs` | `bytes` | No | `0x97a657c90000000000000000000000000000000000000000000000000000000000000000` |  | Extra Args (bytes). Encoded execution options for the destination chain. Default sets gasLimit=0, which is correct for EOA token transfers. Increase gasLimit when the receiver is a contract that runs logic in ccipReceive. |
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

## Chainlink: CCIP-BnM Drip (Testnet)

Action type: `chainlink/ccip-bnm-drip`. Connection: required (`web3`).

Mint 1 CCIP-BnM test token to an address. Testnet only - this token is used for exercising CCIP bridging on Sepolia/Base Sepolia.

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | chain ids `84532`, `11155111` | Network. |
| `sendMode` | `string` | No |  | `transaction`, `private-relay` | Send as. How the transaction goes out. "transaction" (the default) sends it to the public mempool. "private-relay" sends it through the network's private relay (Flashbots Protect on Ethereum), only on networks that have one, and is never gas-sponsored. A config with usePrivateMempool: true and no sendMode uses the private relay where the network has one and the public mempool elsewhere, never sponsored. |
| `contractAddress` | `string` | Yes |  |  | CCIP-BnM Test Token Address. |
| `to` | `address` | Yes |  |  | Recipient Address (address). Address to receive the minted CCIP-BnM test tokens. Typically your own wallet for testing. |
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

## Chainlink: CCIP Approve Bridge Token

Action type: `chainlink/ccip-approve-bridge-token`. Connection: required (`web3`).

Approve the CCIP Router to spend the token you are bridging. Required before ccipSend.

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | chain ids `1`, `56`, `97`, `137`, `8453`, `42161`, `43113`, `43114`, `80002`, `84532`, `421614`, `11155111` | Network. |
| `sendMode` | `string` | No |  | `transaction`, `private-relay` | Send as. How the transaction goes out. "transaction" (the default) sends it to the public mempool. "private-relay" sends it through the network's private relay (Flashbots Protect on Ethereum), only on networks that have one, and is never gas-sponsored. A config with usePrivateMempool: true and no sendMode uses the private relay where the network has one and the public mempool elsewhere, never sponsored. |
| `contractAddress` | `string` | Yes |  |  | Bridge Token (ERC-20 for CCIP) Address. |
| `spender` | `address` | Yes |  |  | Spender (CCIP Router) (address). The CCIP Router address for your source chain. Must match the router used in the ccipSend step. |
| `amount` | `uint256` | Yes |  |  | Amount (wei) (uint256). Amount to approve in the token's smallest unit. Must be \>= the amount you intend to bridge. |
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

## Chainlink: CCIP Check Bridge Token Balance

Action type: `chainlink/ccip-check-bridge-balance`. Connection: not required.

Check the balance of the token being bridged. Use before ccipSend to catch insufficient bridge token balances early.

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | chain ids `1`, `56`, `97`, `137`, `8453`, `42161`, `43113`, `43114`, `80002`, `84532`, `421614`, `11155111` | Network. |
| `contractAddress` | `string` | Yes |  |  | Bridge Token (ERC-20 for CCIP) Address. |
| `account` | `address` | Yes |  |  | Account Address (address). The address whose bridge token balance to check. Typically the wallet that will call ccipSend. |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `result` | Token Balance (wei) |
| `success` | Whether the operation succeeded |
| `error` | Error message if the operation failed |

## Chainlink: CCIP Check Bridge Token Allowance

Action type: `chainlink/ccip-check-bridge-allowance`. Connection: not required.

Check how much of the bridge token the CCIP Router is approved to spend. Use to verify the approve-bridge-token step succeeded.

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | chain ids `1`, `56`, `97`, `137`, `8453`, `42161`, `43113`, `43114`, `80002`, `84532`, `421614`, `11155111` | Network. |
| `contractAddress` | `string` | Yes |  |  | Bridge Token (ERC-20 for CCIP) Address. |
| `owner` | `address` | Yes |  |  | Token Owner (address). The address that granted the approval. Typically your wallet address. |
| `spender` | `address` | Yes |  |  | Spender (CCIP Router) (address). The CCIP Router address to check allowance for. Must match the router on your source chain. |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `result` | Approved Amount (wei) |
| `success` | Whether the operation succeeded |
| `error` | Error message if the operation failed |

## Chainlink: CCIP Approve Fee Token

Action type: `chainlink/ccip-approve-fee-token`. Connection: required (`web3`).

Approve the CCIP Router to spend LINK (or another fee token) for bridge fees. Required before ccipSend when paying fees in ERC-20.

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | chain ids `1`, `56`, `97`, `137`, `8453`, `42161`, `43113`, `43114`, `80002`, `84532`, `421614`, `11155111` | Network. |
| `sendMode` | `string` | No |  | `transaction`, `private-relay` | Send as. How the transaction goes out. "transaction" (the default) sends it to the public mempool. "private-relay" sends it through the network's private relay (Flashbots Protect on Ethereum), only on networks that have one, and is never gas-sponsored. A config with usePrivateMempool: true and no sendMode uses the private relay where the network has one and the public mempool elsewhere, never sponsored. |
| `contractAddress` | `string` | Yes |  |  | Fee Token (ERC-20 for CCIP) Address. |
| `spender` | `address` | Yes |  |  | Spender (CCIP Router) (address). The CCIP Router address for your source chain. Must match the router used in the ccipSend step. |
| `amount` | `uint256` | Yes |  |  | Amount (wei) (uint256). Fee ceiling to approve in the fee token's smallest unit. Set higher than the expected fee to avoid reverts (e.g. 1 LINK = 1000000000000000000). Unused allowance is not spent. |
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

## Chainlink: CCIP Check Fee Token Balance

Action type: `chainlink/ccip-check-fee-balance`. Connection: not required.

Check the balance of the fee token (LINK or native wrapper). Use before ccipSend to catch insufficient fee token balances early.

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | chain ids `1`, `56`, `97`, `137`, `8453`, `42161`, `43113`, `43114`, `80002`, `84532`, `421614`, `11155111` | Network. |
| `contractAddress` | `string` | Yes |  |  | Fee Token (ERC-20 for CCIP) Address. |
| `account` | `address` | Yes |  |  | Account Address (address). The address whose fee token balance to check. Typically the wallet that will call ccipSend. |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `result` | Token Balance (wei) |
| `success` | Whether the operation succeeded |
| `error` | Error message if the operation failed |

## Chainlink: CCIP Check Fee Token Allowance

Action type: `chainlink/ccip-check-fee-allowance`. Connection: not required.

Check how much of the fee token (LINK) the CCIP Router is approved to spend. Use to verify the approve-fee-token step succeeded.

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | chain ids `1`, `56`, `97`, `137`, `8453`, `42161`, `43113`, `43114`, `80002`, `84532`, `421614`, `11155111` | Network. |
| `contractAddress` | `string` | Yes |  |  | Fee Token (ERC-20 for CCIP) Address. |
| `owner` | `address` | Yes |  |  | Token Owner (address). The address that granted the approval. Typically your wallet address. |
| `spender` | `address` | Yes |  |  | Spender (CCIP Router) (address). The CCIP Router address to check allowance for. Must match the router on your source chain. |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `result` | Approved Amount (wei) |
| `success` | Whether the operation succeeded |
| `error` | Error message if the operation failed |

## Chainlink: Get ETH/USD Latest Round Data

Action type: `chainlink/eth-usd-latest-round-data`. Connection: not required.

Get the latest price, round ID, and timestamps from the Chainlink ETH/USD feed

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | chain ids `1`, `10`, `8453`, `42161`, `11155111` | Network. |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `result` | The contract function return value |
| `result.roundId` | Round ID |
| `result.answer` | Price Answer |
| `result.startedAt` | Round Started At (Unix) |
| `result.updatedAt` | Last Updated At (Unix) |
| `result.answeredInRound` | Answered In Round |
| `success` | Whether the operation succeeded |
| `error` | Error message if the operation failed |

## Chainlink: Get ETH/USD Decimals

Action type: `chainlink/eth-usd-decimals`. Connection: not required.

Get the number of decimals used by the Chainlink ETH/USD feed

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | chain ids `1`, `10`, `8453`, `42161`, `11155111` | Network. |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `result` | Decimals |
| `success` | Whether the operation succeeded |
| `error` | Error message if the operation failed |

## Chainlink: Get BTC/USD Latest Round Data

Action type: `chainlink/btc-usd-latest-round-data`. Connection: not required.

Get the latest price, round ID, and timestamps from the Chainlink BTC/USD feed

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | chain ids `1`, `10`, `8453`, `42161`, `11155111` | Network. |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `result` | The contract function return value |
| `result.roundId` | Round ID |
| `result.answer` | Price Answer |
| `result.startedAt` | Round Started At (Unix) |
| `result.updatedAt` | Last Updated At (Unix) |
| `result.answeredInRound` | Answered In Round |
| `success` | Whether the operation succeeded |
| `error` | Error message if the operation failed |

## Chainlink: Get BTC/USD Decimals

Action type: `chainlink/btc-usd-decimals`. Connection: not required.

Get the number of decimals used by the Chainlink BTC/USD feed

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | chain ids `1`, `10`, `8453`, `42161`, `11155111` | Network. |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `result` | Decimals |
| `success` | Whether the operation succeeded |
| `error` | Error message if the operation failed |

## Chainlink: Get LINK/USD Latest Round Data

Action type: `chainlink/link-usd-latest-round-data`. Connection: not required.

Get the latest price, round ID, and timestamps from the Chainlink LINK/USD feed

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | chain ids `1`, `10`, `8453`, `42161` | Network. |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `result` | The contract function return value |
| `result.roundId` | Round ID |
| `result.answer` | Price Answer |
| `result.startedAt` | Round Started At (Unix) |
| `result.updatedAt` | Last Updated At (Unix) |
| `result.answeredInRound` | Answered In Round |
| `success` | Whether the operation succeeded |
| `error` | Error message if the operation failed |

## Chainlink: Get LINK/USD Decimals

Action type: `chainlink/link-usd-decimals`. Connection: not required.

Get the number of decimals used by the Chainlink LINK/USD feed

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | chain ids `1`, `10`, `8453`, `42161` | Network. |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `result` | Decimals |
| `success` | Whether the operation succeeded |
| `error` | Error message if the operation failed |

## Chainlink: Get USDC/USD Latest Round Data

Action type: `chainlink/usdc-usd-latest-round-data`. Connection: not required.

Get the latest price, round ID, and timestamps from the Chainlink USDC/USD feed

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | chain ids `1`, `10`, `8453`, `42161` | Network. |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `result` | The contract function return value |
| `result.roundId` | Round ID |
| `result.answer` | Price Answer |
| `result.startedAt` | Round Started At (Unix) |
| `result.updatedAt` | Last Updated At (Unix) |
| `result.answeredInRound` | Answered In Round |
| `success` | Whether the operation succeeded |
| `error` | Error message if the operation failed |

## Chainlink: Get USDC/USD Decimals

Action type: `chainlink/usdc-usd-decimals`. Connection: not required.

Get the number of decimals used by the Chainlink USDC/USD feed

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | chain ids `1`, `10`, `8453`, `42161` | Network. |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `result` | Decimals |
| `success` | Whether the operation succeeded |
| `error` | Error message if the operation failed |

## Chainlink: Get DAI/USD Latest Round Data

Action type: `chainlink/dai-usd-latest-round-data`. Connection: not required.

Get the latest price, round ID, and timestamps from the Chainlink DAI/USD feed

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | chain ids `1`, `10`, `8453`, `42161` | Network. |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `result` | The contract function return value |
| `result.roundId` | Round ID |
| `result.answer` | Price Answer |
| `result.startedAt` | Round Started At (Unix) |
| `result.updatedAt` | Last Updated At (Unix) |
| `result.answeredInRound` | Answered In Round |
| `success` | Whether the operation succeeded |
| `error` | Error message if the operation failed |

## Chainlink: Get DAI/USD Decimals

Action type: `chainlink/dai-usd-decimals`. Connection: not required.

Get the number of decimals used by the Chainlink DAI/USD feed

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | chain ids `1`, `10`, `8453`, `42161` | Network. |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `result` | Decimals |
| `success` | Whether the operation succeeded |
| `error` | Error message if the operation failed |

## Chainlink: Get USDT/USD Latest Round Data

Action type: `chainlink/usdt-usd-latest-round-data`. Connection: not required.

Get the latest price, round ID, and timestamps from the Chainlink USDT/USD feed

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | chain ids `1`, `10`, `8453`, `42161` | Network. |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `result` | The contract function return value |
| `result.roundId` | Round ID |
| `result.answer` | Price Answer |
| `result.startedAt` | Round Started At (Unix) |
| `result.updatedAt` | Last Updated At (Unix) |
| `result.answeredInRound` | Answered In Round |
| `success` | Whether the operation succeeded |
| `error` | Error message if the operation failed |

## Chainlink: Get USDT/USD Decimals

Action type: `chainlink/usdt-usd-decimals`. Connection: not required.

Get the number of decimals used by the Chainlink USDT/USD feed

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | chain ids `1`, `10`, `8453`, `42161` | Network. |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `result` | Decimals |
| `success` | Whether the operation succeeded |
| `error` | Error message if the operation failed |

## Chainlink: Get LINK/ETH Latest Round Data

Action type: `chainlink/link-eth-latest-round-data`. Connection: not required.

Get the latest price, round ID, and timestamps from the Chainlink LINK/ETH feed

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | chain ids `1`, `10`, `8453`, `42161` | Network. |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `result` | The contract function return value |
| `result.roundId` | Round ID |
| `result.answer` | Price Answer |
| `result.startedAt` | Round Started At (Unix) |
| `result.updatedAt` | Last Updated At (Unix) |
| `result.answeredInRound` | Answered In Round |
| `success` | Whether the operation succeeded |
| `error` | Error message if the operation failed |

## Chainlink: Get LINK/ETH Decimals

Action type: `chainlink/link-eth-decimals`. Connection: not required.

Get the number of decimals used by the Chainlink LINK/ETH feed

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | chain ids `1`, `10`, `8453`, `42161` | Network. |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `result` | Decimals |
| `success` | Whether the operation succeeded |
| `error` | Error message if the operation failed |

## Chainlink: Get BTC/ETH Latest Round Data

Action type: `chainlink/btc-eth-latest-round-data`. Connection: not required.

Get the latest price, round ID, and timestamps from the Chainlink BTC/ETH feed

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | chain ids `1`, `42161` | Network. |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `result` | The contract function return value |
| `result.roundId` | Round ID |
| `result.answer` | Price Answer |
| `result.startedAt` | Round Started At (Unix) |
| `result.updatedAt` | Last Updated At (Unix) |
| `result.answeredInRound` | Answered In Round |
| `success` | Whether the operation succeeded |
| `error` | Error message if the operation failed |

## Chainlink: Get BTC/ETH Decimals

Action type: `chainlink/btc-eth-decimals`. Connection: not required.

Get the number of decimals used by the Chainlink BTC/ETH feed

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | chain ids `1`, `42161` | Network. |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `result` | Decimals |
| `success` | Whether the operation succeeded |
| `error` | Error message if the operation failed |

## Chainlink: Get Latest Round Data (Custom Feed)

Action type: `chainlink/latest-round-data`. Connection: not required.

Get the latest price, round ID, and timestamps from any Chainlink price feed

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | chain ids `1`, `10`, `8453`, `42161`, `11155111` | Network. |
| `contractAddress` | `string` | Yes |  |  | Custom Price Feed (AggregatorV3Interface) Address. |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `result` | The contract function return value |
| `result.roundId` | Round ID |
| `result.answer` | Price Answer |
| `result.startedAt` | Round Started At (Unix) |
| `result.updatedAt` | Last Updated At (Unix) |
| `result.answeredInRound` | Answered In Round |
| `success` | Whether the operation succeeded |
| `error` | Error message if the operation failed |

## Chainlink: Get Round Data (Custom Feed)

Action type: `chainlink/get-round-data`. Connection: not required.

Get the price and timestamps for a specific historical round from any Chainlink price feed

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | chain ids `1`, `10`, `8453`, `42161`, `11155111` | Network. |
| `contractAddress` | `string` | Yes |  |  | Custom Price Feed (AggregatorV3Interface) Address. |
| `_roundId` | `uint80` | Yes |  |  | Round ID (uint80). |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `result` | The contract function return value |
| `result.roundId` | Round ID |
| `result.answer` | Price Answer |
| `result.startedAt` | Round Started At (Unix) |
| `result.updatedAt` | Last Updated At (Unix) |
| `result.answeredInRound` | Answered In Round |
| `success` | Whether the operation succeeded |
| `error` | Error message if the operation failed |

## Chainlink: Get Latest Answer (Custom Feed)

Action type: `chainlink/latest-answer`. Connection: not required.

Get the latest price answer from any Chainlink price feed (raw integer, divide by 10^decimals for human-readable value)

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | chain ids `1`, `10`, `8453`, `42161`, `11155111` | Network. |
| `contractAddress` | `string` | Yes |  |  | Custom Price Feed (AggregatorV3Interface) Address. |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `result` | Latest Price Answer |
| `success` | Whether the operation succeeded |
| `error` | Error message if the operation failed |

## Chainlink: Get Decimals (Custom Feed)

Action type: `chainlink/decimals`. Connection: not required.

Get the number of decimals used by a Chainlink price feed (typically 8 for USD pairs, 18 for ETH pairs)

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | chain ids `1`, `10`, `8453`, `42161`, `11155111` | Network. |
| `contractAddress` | `string` | Yes |  |  | Custom Price Feed (AggregatorV3Interface) Address. |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `result` | Decimals |
| `success` | Whether the operation succeeded |
| `error` | Error message if the operation failed |

## Chainlink: Get Description (Custom Feed)

Action type: `chainlink/description`. Connection: not required.

Get the human-readable description of any Chainlink price feed (e.g. ETH / USD)

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | chain ids `1`, `10`, `8453`, `42161`, `11155111` | Network. |
| `contractAddress` | `string` | Yes |  |  | Custom Price Feed (AggregatorV3Interface) Address. |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `result` | Feed Description |
| `success` | Whether the operation succeeded |
| `error` | Error message if the operation failed |

## Chainlink: Get Version (Custom Feed)

Action type: `chainlink/version`. Connection: not required.

Get the version number of any Chainlink price feed aggregator contract

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | chain ids `1`, `10`, `8453`, `42161`, `11155111` | Network. |
| `contractAddress` | `string` | Yes |  |  | Custom Price Feed (AggregatorV3Interface) Address. |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `result` | Aggregator Version |
| `success` | Whether the operation succeeded |
| `error` | Error message if the operation failed |

## Contracts

| Contract | Chain ids |
| --- | --- |
| CCIP Router | `1`, `56`, `97`, `137`, `8453`, `42161`, `43113`, `43114`, `80002`, `84532`, `421614`, `11155111` |
| CCIP-BnM Test Token | any (the address is set on the node) |
| Bridge Token (ERC-20 for CCIP) | any (the address is set on the node) |
| Fee Token (ERC-20 for CCIP) | any (the address is set on the node) |
| ETH/USD Price Feed | `1`, `10`, `8453`, `42161`, `11155111` |
| BTC/USD Price Feed | `1`, `10`, `8453`, `42161`, `11155111` |
| LINK/USD Price Feed | `1`, `10`, `8453`, `42161` |
| USDC/USD Price Feed | `1`, `10`, `8453`, `42161` |
| DAI/USD Price Feed | `1`, `10`, `8453`, `42161` |
| USDT/USD Price Feed | `1`, `10`, `8453`, `42161` |
| LINK/ETH Price Feed | `1`, `10`, `8453`, `42161` |
| BTC/ETH Price Feed | `1`, `42161` |
| Custom Price Feed (AggregatorV3Interface) | any (the address is set on the node) |
