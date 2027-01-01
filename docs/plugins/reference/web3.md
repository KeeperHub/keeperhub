---
title: "Web3 action reference"
description: "Action types, configuration fields and outputs for the Web3 integration."
---

# Web3 action reference

> This page is generated from the plugin registry. Do not edit it by hand.

Interact with blockchain networks using your KeeperHub wallet

For guidance and examples see the [Web3 guide](/plugins/web3).

Set `actionType` in a node's config to the action type shown under each heading. See the [workflow definition](/workflows/definition) page for the node format.

| Action | Action type |
| --- | --- |
| Get Native Token Balance | `web3/check-balance` |
| Get ERC20 Token Balance | `web3/check-token-balance` |
| Get SPL Token Balance | `web3/get-spl-token-balance` |
| Transfer Native Token | `web3/transfer-funds` |
| Transfer ERC20 Token | `web3/transfer-token` |
| Transfer SPL Token | `web3/transfer-spl-token` |
| Send Raw Solana Instruction | `web3/send-raw-solana-instruction` |
| Call Solana Program (Anchor) | `web3/call-solana-program-anchor` |
| Read Solana Account | `web3/read-solana-account` |
| Read Solana Program (Anchor) | `web3/read-solana-program-anchor` |
| Query Solana Program Events | `web3/query-solana-program-events` |
| Read Contract | `web3/read-contract` |
| Get Transaction | `web3/get-transaction` |
| Get Transaction Receipt | `web3/get-transaction-receipt` |
| Get Address Nonce | `web3/get-nonce` |
| Decode Calldata | `web3/decode-calldata` |
| Assess Transaction Risk | `web3/assess-risk` |
| Query Contract Events | `web3/query-events` |
| Query Transaction History | `web3/query-transactions` |
| Batch Read Contract | `web3/batch-read-contract` |
| Batch Write Contract | `web3/batch-write-contract` |
| Approve ERC20 Token | `web3/approve-token` |
| Check ERC20 Allowance | `web3/check-allowance` |
| Check Known Approval Exploits | `web3/check-approval-exploits` |
| Write Contract | `web3/write-contract` |
| Sign Typed Data (EIP-712) | `web3/sign-typed-data` |

## Get Native Token Balance

Action type: `web3/check-balance`. Connection: not required.

Get native token balance (ETH, MATIC, etc.) of any address

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | a chain id | Network. |
| `address` | `string` | Yes |  |  | Address. |
| `failOnError` | `boolean` | No | `true` |  | Fail workflow on error. When off, a failed read passes a soft error to the next node instead of failing the run, so one bad item in a For Each loop does not abort it. This covers the call itself and the ABI, function and arguments you send. Only problems that leave the step with nowhere to call - an invalid address, an unknown network, or unresolved RPC config - still fail the run, matching HTTP Request, which softens every response but refuses to soften an unusable URL. |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `success` | Whether the balance check succeeded. Also true when failOnError is off and a failed read was softened; the balance fields are null and `error` is set. |
| `balance` | Balance in ETH (human-readable) |
| `balanceWei` | Balance in Wei (smallest unit) |
| `address` | The address that was checked |
| `error` | Error message if the check failed. Also set when failOnError is off and a failed read was softened into success=true. |

## Get ERC20 Token Balance

Action type: `web3/check-token-balance`. Connection: not required.

Get ERC20 token balance of any address

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | a chain id | Network. |
| `address` | `string` | Yes |  |  | Address. |
| `tokenConfig` | `string` | Yes |  |  | Token. |
| `failOnError` | `boolean` | No | `true` |  | Fail workflow on error. When off, a failed read passes a soft error to the next node instead of failing the run, so one bad item in a For Each loop does not abort it. This covers the call itself and the ABI, function and arguments you send. Only problems that leave the step with nowhere to call - an invalid address, an unknown network, or unresolved RPC config - still fail the run, matching HTTP Request, which softens every response but refuses to soften an unusable URL. |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `success` | Whether the balance check succeeded. Also true when failOnError is off and a failed read was softened; the balance fields are null and `error` is set. |
| `balance` | Token balance object |
| `balance.balance` | The token balance amount (human-readable string) |
| `balance.balanceRaw` | The token balance in raw units (string) |
| `balance.symbol` | The token symbol (e.g., USDC) |
| `balance.decimals` | The token decimals |
| `balance.name` | The token name |
| `balance.tokenAddress` | The token contract address |
| `address` | The wallet address that was checked |
| `addressLink` | Explorer link to the wallet address |
| `error` | Error message if the check failed. Also set when failOnError is off and a failed read was softened into success=true. |

## Get SPL Token Balance

Action type: `web3/get-spl-token-balance`. Connection: not required.

Get SPL token balance of any Solana address

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | a chain id | Network. |
| `address` | `string` | Yes |  |  | Address. |
| `tokenConfig` | `string` | Yes |  |  | Token. |
| `failOnError` | `boolean` | No | `true` |  | Fail workflow on error. When off, a failed read passes a soft error to the next node instead of failing the run, so one bad item in a For Each loop does not abort it. This covers the call itself and the ABI, function and arguments you send. Only problems that leave the step with nowhere to call - an invalid address, an unknown network, or unresolved RPC config - still fail the run, matching HTTP Request, which softens every response but refuses to soften an unusable URL. |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `success` | Whether the balance check succeeded. Also true when failOnError is off and a failed read was softened; the balance fields are null and `error` is set. |
| `balance` | Token balance object |
| `balance.balance` | The token balance amount (human-readable string) |
| `balance.balanceRaw` | The token balance in raw units (string) |
| `balance.symbol` | The token symbol (e.g., USDC) |
| `balance.decimals` | The token decimals |
| `balance.name` | The token name |
| `balance.tokenAddress` | The token mint address |
| `address` | The wallet address that was checked |
| `addressLink` | Explorer link to the wallet address |
| `error` | Error message if the check failed. Also set when failOnError is off and a failed read was softened into success=true. |

## Transfer Native Token

Action type: `web3/transfer-funds`. Connection: required (`web3`).

Transfer native tokens (ETH, MATIC, etc.) from your wallet to a recipient address

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | a chain id | Network. |
| `sendMode` | `string` | No |  | `transaction`, `private-relay` | Send as. How the transaction goes out. "transaction" (the default) sends it to the public mempool. "private-relay" sends it through the network's private relay (Flashbots Protect on Ethereum), only on networks that have one, and is never gas-sponsored. A config with usePrivateMempool: true and no sendMode uses the private relay where the network has one and the public mempool elsewhere, never sponsored. |
| `amount` | `string` | Yes |  |  | Amount. |
| `recipientAddress` | `string` | Yes |  |  | Recipient Address. |
| `gasLimitMultiplier` | `string` | No |  |  | Gas Limit. |
| `sponsorGas` | `boolean` | No | `true` |  | Sponsor gas. When on, the transaction goes through gas sponsorship first and falls back to your own wallet if sponsorship is unavailable on this network or your credits are spent. Turn it off to always pay gas from your own wallet. Sponsorship is never used when Send as is not Normal transaction or the node signs through a Safe, and on Write Contract when Simulate at is set to Next block. Shown when the network supports gas sponsorship. |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `success` | Whether the transfer succeeded |
| `transactionHash` | The transaction hash of the successful transfer |
| `chainId` | Chain the transaction was broadcast on. Required for on-chain receipt verification: a step that reports a transactionHash without a chainId fails the execution closed. |
| `route` | How KeeperHub routed the send on an EVM network: public (the public mempool, through your RPC or the chain's default RPC), private-relay (accepted by the private relay chosen in Send as), sponsored (gas-sponsored), bundle (Write Contract sent as a bundle to block builders), bundle-and-public (sent as a bundle and to the public mempool), skipped-in-flight (Write Contract with Send as Bundle sent nothing because this workflow's earlier bundle could still land, or an earlier run's public copy is not mined yet: KeeperHub checks it every few minutes and stops waiting after a day) or waiting (Write Contract with Send as Bundle sent nothing because its Not before time is still too far ahead, Max Fee held back the targets ahead, or KeeperHub had paused bundle sends, with paused true, or could not check whether they are on, with switchUnread true). Through a Safe, the route of the transaction your wallet sent to the Safe. Absent when nothing was sent (except skipped-in-flight and waiting), or when only the private relay was tried and it never confirmed taking the transaction; more values may be added. |
| `included` | True when the transaction was seen in a block (one confirmation, not final); it may have reverted, so check error too. False when it was sent but is not in a block, and on a skipped-in-flight or waiting bundle step (a paused one included). Absent when route is absent. |
| `error` | Error message if the transfer failed |

## Transfer ERC20 Token

Action type: `web3/transfer-token`. Connection: required (`web3`).

Transfer ERC20 tokens on your desired EVM chain

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | a chain id | Network. |
| `sendMode` | `string` | No |  | `transaction`, `private-relay` | Send as. How the transaction goes out. "transaction" (the default) sends it to the public mempool. "private-relay" sends it through the network's private relay (Flashbots Protect on Ethereum), only on networks that have one, and is never gas-sponsored. A config with usePrivateMempool: true and no sendMode uses the private relay where the network has one and the public mempool elsewhere, never sponsored. |
| `tokenConfig` | `string` | Yes |  |  | Token. |
| `amount` | `string` | Yes |  |  | Amount. |
| `recipientAddress` | `string` | Yes |  |  | Recipient Address. |
| `gasLimitMultiplier` | `string` | No |  |  | Gas Limit. |
| `sponsorGas` | `boolean` | No | `true` |  | Sponsor gas. When on, the transaction goes through gas sponsorship first and falls back to your own wallet if sponsorship is unavailable on this network or your credits are spent. Turn it off to always pay gas from your own wallet. Sponsorship is never used when Send as is not Normal transaction or the node signs through a Safe, and on Write Contract when Simulate at is set to Next block. Shown when the network supports gas sponsorship. |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `success` | Whether the transfer succeeded |
| `transactionHash` | The transaction hash of the successful transfer |
| `chainId` | Chain the transaction was broadcast on. Required for on-chain receipt verification: a step that reports a transactionHash without a chainId fails the execution closed. |
| `transactionLink` | Explorer link to view the transaction |
| `amount` | The amount transferred (human-readable) |
| `symbol` | The token symbol (e.g., USDC) |
| `recipient` | The recipient address |
| `executedCall.functionName` | Function that actually executed on the token contract, recovered by tracing the transaction. Identical for sponsored and direct sends. |
| `executedCall.contractAddress` | Address the executed call actually hit |
| `executedCall.args` | Decoded arguments of the executed call, keyed by name |
| `executedCall.from` | Sender of the trace frame that hit the target: the organization's wallet even when a relayer sent the transaction, the Safe when routed through one, or the delegating proxy when the target is an implementation reached by DELEGATECALL |
| `executedCall.sponsored` | Whether the transaction was routed through a gas-sponsorship relayer/wrapper |
| `executedCall.reverted` | Whether the executed call frame reverted |
| `route` | How KeeperHub routed the send on an EVM network: public (the public mempool, through your RPC or the chain's default RPC), private-relay (accepted by the private relay chosen in Send as), sponsored (gas-sponsored), bundle (Write Contract sent as a bundle to block builders), bundle-and-public (sent as a bundle and to the public mempool), skipped-in-flight (Write Contract with Send as Bundle sent nothing because this workflow's earlier bundle could still land, or an earlier run's public copy is not mined yet: KeeperHub checks it every few minutes and stops waiting after a day) or waiting (Write Contract with Send as Bundle sent nothing because its Not before time is still too far ahead, Max Fee held back the targets ahead, or KeeperHub had paused bundle sends, with paused true, or could not check whether they are on, with switchUnread true). Through a Safe, the route of the transaction your wallet sent to the Safe. Absent when nothing was sent (except skipped-in-flight and waiting), or when only the private relay was tried and it never confirmed taking the transaction; more values may be added. |
| `included` | True when the transaction was seen in a block (one confirmation, not final); it may have reverted, so check error too. False when it was sent but is not in a block, and on a skipped-in-flight or waiting bundle step (a paused one included). Absent when route is absent. |
| `error` | Error message if the transfer failed |

## Transfer SPL Token

Action type: `web3/transfer-spl-token`. Connection: required (`web3`).

Transfer SPL tokens on Solana from your wallet to a recipient address

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | a chain id | Network. |
| `mint` | `string` | Yes |  |  | Token Mint. The SPL token's mint address (base58). Decimals are read from the mint account at execution time. |
| `amount` | `string` | Yes |  |  | Amount. |
| `recipientAddress` | `string` | Yes |  |  | Recipient Address. |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `success` | Whether the transfer succeeded |
| `transactionHash` | The transaction signature of the successful transfer |
| `transactionLink` | Explorer link to view the transaction |
| `amount` | The amount transferred (human-readable) |
| `mint` | The SPL token mint address |
| `decimals` | The mint's decimals, read from the mint account |
| `recipient` | The recipient wallet address |
| `recipientTokenAccount` | The recipient's associated token account that received the transfer |
| `createdRecipientAccount` | Whether the recipient's token account was created by this transfer (the sender pays its rent) |
| `error` | Error message if the transfer failed |

## Send Raw Solana Instruction

Action type: `web3/send-raw-solana-instruction`. Connection: required (`web3`).

Build and submit an arbitrary Solana transaction from raw instructions (programId, accounts, data). A low-level escape hatch with no spend limit: instructions run with the organization wallet's full authority, so treat it as trusted access to move the wallet's SOL and tokens.

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | a chain id | Network. |
| `instructions` | `string` | Yes |  |  | Instructions. A JSON array of Solana instructions. Each entry has a base58 programId, an ordered accounts array (pubkey plus isSigner/isWritable flags), and instruction data as standard base64 or 0x-hex. Only the organization wallet may be marked isSigner, and it is always the fee payer. Any instruction here executes with the wallet's full authority, including moving its SOL or tokens, so use with caution. |
| `maxSol` | `string` | Yes |  |  | Max SOL to Move. The maximum SOL this transaction is permitted to move out of the organization wallet. Charged against the organization's daily value cap before the transaction is built, and enforced against the simulated balance change before it is submitted: if the simulation shows a larger outflow, the transaction is rejected rather than sent. Required, because the value an arbitrary instruction moves cannot be determined from the instruction data alone. |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `success` | Whether the transaction succeeded |
| `transactionHash` | The transaction signature of the submitted transaction |
| `transactionLink` | Explorer link to view the transaction |
| `gasUsedUnits` | Compute units consumed by the transaction |
| `effectiveGasPrice` | Compute unit price in micro-lamports, if the transaction set one |
| `instructionCount` | Number of instructions submitted in the transaction |
| `error` | Error message if the transaction failed |

## Call Solana Program (Anchor)

Action type: `web3/call-solana-program-anchor`. Connection: required (`web3`).

Call an Anchor program instruction on Solana using its IDL for typed encoding. Signed and paid by the organization wallet, so any instruction it can express executes with the wallet's full authority - treat it as trusted spending access.

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | a chain id | Network. |
| `programId` | `string` | Yes |  |  | Program ID. The base58 address of the Anchor program to call. Must match the address in the IDL. |
| `idl` | `string` | Yes |  |  | Anchor IDL. The program's Anchor IDL as JSON (Anchor 0.30 or newer, with per-instruction discriminators). Paste the published IDL. Used to encode the instruction and its typed arguments. |
| `instruction` | `string` | Yes |  |  | Instruction. The name of the instruction to call, exactly as it appears in the IDL (snake\_case). |
| `args` | `string` | No |  |  | Arguments. A JSON object of the instruction's arguments keyed by name. Integers wider than 32 bits may be passed as strings, pubkeys as base58 strings, and bytes as 0x-hex, base64, or a byte array. |
| `accounts` | `string` | No |  |  | Accounts. A JSON object mapping each account name in the IDL instruction to its base58 pubkey. Accounts with a fixed address in the IDL (e.g. system program) are filled automatically, and a signer slot left empty defaults to the organization wallet. Only the organization wallet may sign. |
| `maxSol` | `string` | Yes |  |  | Max SOL to Move. The maximum SOL this instruction is permitted to move out of the organization wallet. Charged against the organization's daily value cap before the transaction is built, and enforced against the simulated balance change before it is submitted: if the simulation shows a larger outflow, the transaction is rejected rather than sent. Required, because an Anchor instruction can move lamports through a CPI that does not appear in its encoded arguments. |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `success` | Whether the instruction call succeeded |
| `transactionHash` | The transaction signature of the submitted transaction |
| `transactionLink` | Explorer link to view the transaction |
| `gasUsedUnits` | Compute units consumed by the transaction |
| `effectiveGasPrice` | Compute unit price in micro-lamports, if the transaction set one |
| `instruction` | The Anchor instruction name that was called |
| `error` | Error message if the call failed |

## Read Solana Account

Action type: `web3/read-solana-account`. Connection: not required.

Read the raw account info (owner, lamports, data) for a Solana address. Read-only - no wallet or credentials required.

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | a chain id | Network. |
| `accountAddress` | `string` | Yes |  |  | Account Address. |
| `failOnError` | `boolean` | No | `true` |  | Fail workflow on error. When off, a failed read passes a soft error to the next node instead of failing the run, so one bad item in a For Each loop does not abort it. This covers the call itself and the ABI, function and arguments you send. Only problems that leave the step with nowhere to call - an invalid address, an unknown network, or unresolved RPC config - still fail the run, matching HTTP Request, which softens every response but refuses to soften an unusable URL. |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `success` | Whether the read succeeded. Also true when failOnError is off and a failed read was softened; `exists` is null and `error` is set. |
| `exists` | Whether the account exists on-chain. Null on a soft-failed (failOnError=false) read, where the answer is unknown: test for null before treating it as absent. |
| `owner` | The base58 address of the program that owns the account |
| `lamports` | Number of lamports assigned to the account |
| `executable` | Whether the account's data contains a loaded program |
| `rentEpoch` | The account's rent epoch, if applicable |
| `dataBase64` | The account's raw data, base64-encoded |
| `dataLength` | Length of the account's raw data in bytes |
| `addressLink` | Explorer link to view the account |
| `error` | Error message if the read failed. Also set when failOnError is off and a failed read was softened into success=true. |

## Read Solana Program (Anchor)

Action type: `web3/read-solana-program-anchor`. Connection: not required.

Read a Solana account and decode it against an Anchor program's IDL. Read-only - no wallet or credentials required.

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | a chain id | Network. |
| `accountAddress` | `string` | Yes |  |  | Account Address. The data account to read and decode - not the program's own address. |
| `programId` | `string` | Yes |  |  | Program ID. The base58 address of the Anchor program that owns this account. Verified against the account's actual owner before decoding. |
| `idl` | `string` | Yes |  |  | Anchor IDL. The program's Anchor IDL as JSON (Anchor 0.30 or newer, with per-account discriminators). Paste the published IDL. Used to decode the account's raw data. |
| `accountType` | `string` | Yes |  |  | Account Type. The name of the account type to decode as, exactly as it appears in the IDL's accounts array. |
| `failOnError` | `boolean` | No | `true` |  | Fail workflow on error. When off, a failed read passes a soft error to the next node instead of failing the run, so one bad item in a For Each loop does not abort it. This covers the call itself and the ABI, function and arguments you send. Only problems that leave the step with nowhere to call - an invalid address, an unknown network, or unresolved RPC config - still fail the run, matching HTTP Request, which softens every response but refuses to soften an unusable URL. |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `success` | Whether the read succeeded. Also true when failOnError is off and a failed read was softened; `result` is null and `error` is set. |
| `result` | The decoded account fields, per the IDL's account type |
| `owner` | The base58 address of the program that owns the account |
| `lamports` | Number of lamports assigned to the account |
| `addressLink` | Explorer link to view the account |
| `error` | Error message if the read or decode failed. Also set when failOnError is off and a failed read was softened into success=true. |

## Query Solana Program Events

Action type: `web3/query-solana-program-events`. Connection: not required.

Query historical Solana program events for backfill/reconciliation, paging backward through recent signatures

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | a chain id | Network. |
| `programId` | `string` | Yes |  |  | Program ID. |
| `idl` | `string` | No |  |  | Anchor IDL. The program's Anchor IDL as JSON. Used to decode event args. If omitted or invalid, events are returned as raw log lines instead of decoded fields. |
| `eventName` | `string` | No |  |  | Event Name. Only return events with this name (as it appears in the IDL's events array). Requires a valid Anchor IDL. Leave empty to return all decoded events. |
| `signatureLookback` | `string` | No |  |  | Signature Lookback. How many recent signatures to scan backward from beforeSignature (or the newest signature). Default: 1000. Capped at 10000 per call. |
| `beforeSignature` | `string` | No |  |  | Before Signature. Start scanning just older than this signature. Pass a previous call's nextBeforeSignature here to continue a backfill. Defaults to the newest signature. |
| `untilSignature` | `string` | No |  |  | Until Signature. Stop scanning just before this signature - it is not itself included in the results. Leave empty to stop only at the Signature Lookback cap. |
| `failOnError` | `boolean` | No | `true` |  | Fail workflow on error. When off, a failed read passes a soft error to the next node instead of failing the run, so one bad item in a For Each loop does not abort it. This covers the call itself and the ABI, function and arguments you send. Only problems that leave the step with nowhere to call - an invalid address, an unknown network, or unresolved RPC config - still fail the run, matching HTTP Request, which softens every response but refuses to soften an unusable URL. |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `success` | Whether the query succeeded. Also true when failOnError is off and a failed query was softened; the data fields are null and `error` is set. |
| `events` | Array of events found, each with signature, slot, blockTime, and either a decoded eventName/args (Anchor IDL provided) or raw log lines (no IDL) |
| `oldestSignature` | The oldest signature scanned in this query |
| `newestSignature` | The newest signature scanned in this query |
| `signatureCount` | Number of signatures scanned |
| `eventCount` | Number of events returned |
| `truncated` | Whether the scan hit its page/signature cap before exhausting the window - if true, more history may exist behind nextBeforeSignature |
| `nextBeforeSignature` | Pass this as beforeSignature on a follow-up call to continue paging further back |
| `failedSignatureCount` | Number of signatures whose transaction could not be fetched even after retrying - their true event count is unknown and is not included in events or eventCount |
| `otherEventNamesSeen` | When eventName is set, the distinct names of other decoded events that were filtered out - empty if nothing else was seen, useful for catching an eventName typo |
| `error` | Error message if the query failed. Also set when failOnError is off and a failed query was softened into success=true. |

## Read Contract

Action type: `web3/read-contract`. Connection: not required.

Read data from a smart contract (view/pure functions)

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | a chain id | Network. |
| `contractAddress` | `string` | Yes |  |  | Contract Address. |
| `abi` | `string` | Yes |  |  | Contract ABI. |
| `abiFunction` | `string` | Yes |  |  | Function. |
| `functionArgs` | `string` | No |  |  | Function Arguments. |
| `callerAddress` | `string` | No |  |  | Caller Address. Optional. The address this read is made from - some contracts answer differently depending on who asks. Nothing is signed or sent from it, and a write is never sent from this address, so take care before gating a transfer on an answer obtained as someone else. Leave empty to keep the current behaviour. |
| `failOnError` | `boolean` | No | `true` |  | Fail workflow on error. When off, a failed read passes a soft error to the next node instead of failing the run, so one bad item in a For Each loop does not abort it. This covers the call itself and the ABI, function and arguments you send. Only problems that leave the step with nowhere to call - an invalid address, an unknown network, unresolved RPC config, or, with Simulate at set to Next block or At a time, an RPC that cannot simulate a future block - still fail the run. |
| `simulateAt` | `string` | No | `latest` | `latest`, `next-block`, `time` | Simulate at. Latest block checks the call against the latest block. Next block checks it as if the next block had already arrived. At a time checks it as if a block at the time you give had arrived, for example to ask whether a call will work once a cooldown ends. Next block and At a time need an RPC that can simulate a future block. |
| `simulateTimestampOffsetSec` | `number` | No |  | min 1, max 60 | Next block timestamp offset (seconds). Block time in seconds, from 1 to 60. Leave empty to use this network's block time. The next block is assumed one block time after the latest one. On Ethereum, Ethereum Sepolia and Ethereum Hoodi it is the earliest 12-second slot the transaction can still land in, and this value only matters above 12. A value above the real block time makes the check pass early. Shown when the simulation runs at the next block and `sendMode` is not `bundle` and `sendMode` is not `bundle-and-public`. |
| `simulateTime` | `string` | No |  |  | Time. Unix seconds, such as 1796126400, or a date with a time zone, such as 2026-12-01T12:00:00Z. Can be a template. The check runs on the latest state with this time as the block time, and the first block number that cannot be earlier. Transactions sent before then are not seen. A time in the past checks the next block. Shown when `simulateAt` is `time`. |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `success` | Whether the contract call succeeded. Also true when failOnError is off and a failed read (RPC error or revert) was softened; check `error` to tell them apart. |
| `result` | The contract function return value (structured based on ABI outputs). Null on a soft-failed (failOnError=false) read. |
| `error` | Error message if the call failed. Also set when failOnError is off and a failed read was softened into success=true. Match this string in a downstream Condition node (contains/matchesRegex) to filter known errors from ones that should alert. |
| `simulation` | The predicted block a Next block check (or, on Read Contract, an At a time check) ran against: \{ mode ("next-block" or "time"), baseBlock (the latest block used), assumedBlockNumber, assumedTimestamp, timestampOffsetSec (Next block only), rpcMethod \}. Absent with Latest block, and when the step failed before or without simulating (a settings or RPC support error). |

## Get Transaction

Action type: `web3/get-transaction`. Connection: not required.

Fetch full transaction details by hash, including sender, recipient, value, and calldata

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | a chain id | Network. |
| `transactionHash` | `string` | Yes |  |  | Transaction Hash. |
| `failOnError` | `boolean` | No | `true` |  | Fail workflow on error. When off, a failed read passes a soft error to the next node instead of failing the run, so one bad item in a For Each loop does not abort it. This covers the call itself and the ABI, function and arguments you send. Only problems that leave the step with nowhere to call - an invalid address, an unknown network, or unresolved RPC config - still fail the run, matching HTTP Request, which softens every response but refuses to soften an unusable URL. |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `success` | Whether the transaction was found. Also true when failOnError is off and a failed lookup (RPC error, or no such transaction) was softened; every detail field is null and `error` is set. |
| `hash` | The transaction hash |
| `from` | Sender address |
| `to` | Recipient address (null for contract creation) |
| `value` | Value sent in ETH (human-readable) |
| `input` | Transaction input data (calldata) |
| `nonce` | Transaction nonce |
| `gasLimit` | Gas limit for the transaction (EVM only; 0 for Solana, which has no comparable ceiling) |
| `computeUnitsConsumed` | Solana only: actual compute units consumed by the transaction |
| `blockNumber` | Block number (null if pending) |
| `transactionLink` | Explorer link to the transaction |
| `fromLink` | Explorer link to the sender address |
| `toLink` | Explorer link to the recipient address |
| `error` | Error message if the lookup failed. Also set when failOnError is off and a failed lookup was softened into success=true. |

## Get Transaction Receipt

Action type: `web3/get-transaction-receipt`. Connection: not required.

Read a transaction's receipt: status, gas used, fee and every log it emitted, decoded where the event is known

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | a chain id | Network. |
| `transactionHash` | `string` | Yes |  |  | Transaction Hash. Under an Event trigger, reference the trigger's transactionHash to read every log of the transaction that fired it. |
| `abis` | `string` | No |  |  | Contract ABIs. Optional ABIs to decode the logs of specific contracts. They are tried first; common token, vault and Safe events are decoded without one. |
| `autoFetchAbis` | `boolean` | No | `true` |  | Look up unknown events. Decode remaining logs with the block explorer ABI of the emitting contract (up to 20 contracts), then with public event signatures. |
| `filterAddresses` | `string` | No |  |  | Emitting Addresses. Keep only logs emitted by these contracts. Separate entries with commas or reference a JSON array. |
| `filterEvents` | `string` | No |  |  | Events. Keep only logs whose decoded event name or topic0 is listed. Separate entries with commas. |
| `maxLogs` | `number` | No | `500` | min 1, max 2000 | Max Logs. Most logs returned, up to 2000. When more match, the first ones are kept and truncated is true. |
| `failOnError` | `boolean` | No | `true` |  | Fail workflow on error. When off, a failed read passes a soft error to the next node instead of failing the run, so one bad item in a For Each loop does not abort it. This covers the call itself and the ABI, function and arguments you send. Only problems that leave the step with nowhere to call - an invalid address, an unknown network, or unresolved RPC config - still fail the run, matching HTTP Request, which softens every response but refuses to soften an unusable URL. |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `success` | Whether the receipt was read. A reverted transaction is still a success with status reverted. Also true when failOnError is off and a failed read was softened; every detail field is null, logs is empty and `error` is set. |
| `status` | success or reverted |
| `hash` | The transaction hash |
| `blockNumber` | Block the transaction is in |
| `blockHash` | Hash of that block |
| `transactionIndex` | Position of the transaction in its block |
| `from` | Sender address |
| `to` | Recipient address (null for a contract deployment) |
| `contractAddress` | Address of the deployed contract, or null |
| `gasUsed` | Gas used, as a decimal string |
| `effectiveGasPrice` | Price paid per gas in wei, as a decimal string |
| `fee` | gasUsed times effectiveGasPrice, in wei |
| `logCount` | Logs that matched the filters, before the Max logs cap. 0 for a reverted transaction. |
| `truncated` | True when more logs matched than Max logs allows |
| `logs` | Each log: logIndex, address, topics, data, removed, decoded (\{ eventName, signature, args \}, or null) and decodingSource (user, known, explorer, 4byte, or null). Empty for a reverted transaction. |
| `eventsByName` | Log indexes per decoded event name, e.g. \{ Transfer: \[3, 5\] \} |
| `error` | Error message if the check failed. Also set when failOnError is off and a failed read was softened into success=true. |

## Get Address Nonce

Action type: `web3/get-nonce`. Connection: not required.

Get the transaction count (nonce) of any address, with both the mined and pending counts to spot stuck transactions

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | a chain id | Network. |
| `address` | `string` | Yes |  |  | Address. |
| `blockTag` | `string` | No | `latest` | `latest`, `pending` | Block Tag. Which count the nonce output reports. Both counts are always returned as latestNonce and pendingNonce. |
| `failOnError` | `boolean` | No | `true` |  | Fail workflow on error. When off, a failed read passes a soft error to the next node instead of failing the run, so one bad item in a For Each loop does not abort it. This covers the call itself and the ABI, function and arguments you send. Only problems that leave the step with nowhere to call - an invalid address, an unknown network, or unresolved RPC config - still fail the run, matching HTTP Request, which softens every response but refuses to soften an unusable URL. |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `success` | Whether the nonce read succeeded. Also true when failOnError is off and a failed read was softened; the nonce fields are null and `error` is set. |
| `nonce` | Transaction count at the selected block tag, which is also the next nonce the address will use |
| `blockTag` | The block tag the nonce was read at (latest or pending) |
| `address` | The address that was checked |
| `latestNonce` | Transaction count at the latest block, counting mined transactions only |
| `pendingNonce` | Transaction count including transactions still waiting in the mempool |
| `pendingCount` | Transactions submitted but not yet mined (pendingNonce minus latestNonce, never negative). A value that stays above 0 can mean a stuck transaction. |
| `error` | Error message if the check failed. Also set when failOnError is off and a failed read was softened into success=true. |

## Decode Calldata

Action type: `web3/decode-calldata`. Connection: not required.

Decode raw transaction calldata into human-readable function calls with parameter names and values

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `calldata` | `string` | Yes |  |  | Calldata. |
| `contractAddress` | `string` | No |  |  | Contract Address. |
| `network` | `string` | No |  | a chain id | Network. |
| `abi` | `string` | No |  |  | ABI Override. |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `success` | Whether decoding succeeded |
| `selector` | 4-byte function selector (e.g., 0xa9059cbb) |
| `functionName` | Decoded function name (e.g., transfer), or null if unknown |
| `functionSignature` | Full function signature (e.g., transfer(address,uint256)), or null if unknown |
| `parameters` | Array of decoded parameters with name, type, and value |
| `decodingSource` | How the function was identified: explorer, 4byte, manual-abi, selector-only, or none |
| `error` | Error message if decoding failed |

## Assess Transaction Risk

Action type: `web3/assess-risk`. Connection: not required.

AI-powered risk assessment that analyzes transaction calldata, value, and context to produce a risk score with detailed factors

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `calldata` | `string` | Yes |  |  | Transaction Calldata. |
| `contractAddress` | `string` | No |  |  | Contract Address. |
| `value` | `string` | No |  |  | Transaction Value. |
| `chain` | `string` | No |  | a chain id | Network. |
| `senderAddress` | `string` | No |  |  | Sender Address. |

### Outputs

| Output | Description |
| --- | --- |
| `success` | Whether the assessment completed |
| `riskLevel` | Risk level: low, medium, high, or critical |
| `riskScore` | Numeric risk score from 0 (safe) to 100 (critical) |
| `factors` | Array of identified risk factors |
| `decodedFunction` | The decoded function signature, or null if unknown |
| `reasoning` | AI-generated explanation of the risk assessment |
| `error` | Error message if assessment failed (riskLevel will be critical) |

## Query Contract Events

Action type: `web3/query-events`. Connection: not required.

Query historical smart contract events across a block range with automatic batching, optionally filtered by indexed argument values at the RPC. Can watch several events across several contracts in one node and return them as one merged list.

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `queryMode` | `string` | No | `single` | `single`, `multiple`, `address-list` | Query Mode. Single event: one contract and one event. Multiple: a list of contract and event pairs on the selected network, each with its own ABI and optional filter, returned as one merged event list. One event, many contracts: one event on a list of contract addresses known at run time, for example from an earlier node. |
| `network` | `string` | Yes |  | a chain id | Network. |
| `contractAddress` | `string` | Yes, when shown |  |  | Contract Address. Shown when `queryMode` is not `multiple` and `queryMode` is not `address-list`. |
| `abi` | `string` | Yes, when shown |  |  | Contract ABI. Shown when `queryMode` is not `multiple` and `queryMode` is not `address-list`. |
| `contractAddresses` | `string` | Yes, when shown |  |  | Contract Addresses. A JSON array of contract addresses, usually a reference to an array from an earlier node. Up to 5,000 addresses; each is checked before any query runs and a repeated address is queried once. Shown when `queryMode` is `address-list`. |
| `abiFetchAddress` | `string` | No |  |  | Fetch ABI From. Optional. Only used to fetch the ABI; this contract is not queried unless it is in Contract Addresses. Shown when `queryMode` is `address-list`. |
| `abi` | `string` | Yes, when shown |  |  | Contract ABI. Shown when `queryMode` is `address-list`. |
| `eventName` | `string` | Yes, when shown |  |  | Event Name. Shown when `queryMode` is not `multiple`. |
| `eventArgs` | `string` | No |  |  | Filter by Indexed Arguments. Optional. Filters at the RPC, so only matching logs are fetched. Only indexed parameters can be filtered this way. Omit a parameter to match any value for it. Shown when `queryMode` is not `multiple`. |
| `argConditions` | `string` | No |  |  | Keep Events Where. Optional. A JSON array of conditions, all of which must match. Works on any parameter, indexed or not, and is checked on each event as it is read, so only matching events are returned and count toward the step output limit. op is one of ==, !=, \>, \>=, \<, \<=; integers support every op, other types only == and !=. Integer values are in the token's smallest unit. Shown when `queryMode` is not `multiple`. |
| `eventQueries` | `string` | Yes, when shown |  |  | Events. Up to 20 contract and event pairs, all on the network above. Each has its own contract address, ABI, event and optional indexed argument filter. Events without a filter on the same contract share one RPC call. Shown when `queryMode` is `multiple`. |
| `blockCount` | `string` | No |  |  | Block Lookback. How many blocks to scan backwards from the end block. Default: 6500 (~1 day on Ethereum). Ignored if From Block is set. |
| `fromBlock` | `string` | No |  |  | From Block. Explicit start block. If set, Block Lookback is ignored. |
| `toBlock` | `string` | No |  |  | To Block. End block for the query. Defaults to the latest block if left empty. |
| `failOnError` | `boolean` | No | `true` |  | Fail workflow on error. When off, a failed read passes a soft error to the next node instead of failing the run, so one bad item in a For Each loop does not abort it. This covers the call itself and the ABI, function and arguments you send. Only problems that leave the step with nowhere to call - an invalid address, an unknown network, or unresolved RPC config - still fail the run, matching HTTP Request, which softens every response but refuses to soften an unusable URL. |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `success` | Whether the query succeeded. Also true when failOnError is off and a failed query was softened; the data fields are null and `error` is set. |
| `events` | Array of decoded event objects with blockNumber, transactionHash, logIndex, and args. With multiple events or a contract address list, each object also carries contractAddress and eventName, and the list is ordered by blockNumber then logIndex across every entry. |
| `fromBlock` | Actual start block used |
| `toBlock` | Actual end block used (resolved from latest). With multiple events or a contract address list, a latest end stops a few blocks behind the head so every entry is scanned through the same block. |
| `eventCount` | Number of events returned. Counts events matching the indexed argument filter and Keep Events Where conditions when set, not every occurrence of the event. With multiple events or a contract address list, counts the merged list. |
| `error` | Error message if the query failed. Also set when failOnError is off and a failed query was softened into success=true. |

## Query Transaction History

Action type: `web3/query-transactions`. Connection: not required.

Query historical transactions to a contract filtered by function calls and optionally by argument values. Uses block explorer APIs to find transactions when event logs are not available.

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | a chain id | Network. |
| `contractAddress` | `string` | Yes |  |  | Contract Address. |
| `abi` | `string` | Yes |  |  | Contract ABI. |
| `abiFunction` | `string` | Yes |  |  | Function. |
| `functionArgs` | `string` | No |  |  | Function Arguments. Optional: filter by specific argument values. Leave empty to match all calls to the selected function. |
| `blockCount` | `string` | No |  |  | Block Lookback. How many blocks to scan backwards from the end block. Default: 6500 (~1 day on Ethereum). Ignored if From Block is set. |
| `fromBlock` | `string` | No |  |  | From Block. Explicit start block. If set, Block Lookback is ignored. |
| `toBlock` | `string` | No |  |  | To Block. End block for the query. Defaults to the latest block if left empty. |
| `failOnError` | `boolean` | No | `true` |  | Fail workflow on error. When off, a failed read passes a soft error to the next node instead of failing the run, so one bad item in a For Each loop does not abort it. This covers the call itself and the ABI, function and arguments you send. Only problems that leave the step with nowhere to call - an invalid address, an unknown network, or unresolved RPC config - still fail the run, matching HTTP Request, which softens every response but refuses to soften an unusable URL. |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `success` | Whether the query succeeded. Also true when failOnError is off and a failed query was softened; the data fields are null and `error` is set. |
| `transactions` | Array of decoded transaction objects with hash, from, value, blockNumber, timestamp, functionName, and args |
| `fromBlock` | Actual start block used |
| `toBlock` | Actual end block used |
| `totalFetched` | Total transactions fetched from explorer before filtering |
| `matchCount` | Number of transactions matching the function and argument filters |
| `contractAddressLink` | Block explorer link for the contract |
| `error` | Error message if the query failed. Also set when failOnError is off and a failed query was softened into success=true. |

## Batch Read Contract

Action type: `web3/batch-read-contract`. Connection: not required.

Call one contract function with many argument sets, or on a list of contracts, in a single RPC call using Multicall3

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `inputMode` | `string` | Yes | `uniform` | `uniform`, `mixed` | Input Mode. Same function: one function called with many argument sets, or on a list of contracts (e.g. done() on every spell). Different contracts: each call has its own network, contract, function, and args. |
| `network` | `string` | Yes, when shown |  | a chain id | Network. Shown when `inputMode` is not `mixed`. |
| `callsFrom` | `string` | No | `rows` | `rows`, `args-list`, `address-list` | Calls From. Rows: add each call here. A list: take the calls from a JSON array, usually an earlier node's output, one call per entry, in order. Shown when `inputMode` is not `mixed`. |
| `contractAddress` | `string` | Yes, when shown |  |  | Contract Address. Shown when `inputMode` is not `mixed` and `callsFrom` is not `address-list`. |
| `contractAddresses` | `string` | Yes, when shown |  |  | Contract Addresses. One call per address, in order, all on the network above. Up to 5,000 addresses. Shown when `inputMode` is not `mixed` and `callsFrom` is `address-list`. |
| `abiFetchAddress` | `string` | No |  |  | Fetch ABI From. Only used to fetch the ABI; it is not called. Or tick Use manual ABI and paste it. Shown when `inputMode` is not `mixed` and `callsFrom` is `address-list`. |
| `abi` | `string` | Yes, when shown |  |  | Contract ABI. Shown when `inputMode` is not `mixed`. |
| `abiFunction` | `string` | Yes, when shown |  |  | Function. Shown when `inputMode` is not `mixed`. |
| `argsList` | `string` | No |  |  | Args List. Add argument sets for each call. Each row represents one call with the selected function's parameters. Shown when `inputMode` is not `mixed` and `callsFrom` is not `args-list` and `callsFrom` is not `address-list`. |
| `argsFromList` | `string` | Yes, when shown |  |  | Argument Sets. One call per entry, in order. An entry is the call's arguments in order, e.g. \["0xabc...", 5\]. For a function with one plain argument (address, number, string, bool, bytes or bytes32), an entry can be the bare value. A tuple is an object keyed by its member names. Up to 5,000 entries. Shown when `inputMode` is not `mixed` and `callsFrom` is `args-list`. |
| `functionArgs` | `string` | No |  |  | Function Arguments. These arguments go to every contract in the list. Fill in each one; only a string may be left blank. Shown when `inputMode` is not `mixed` and `callsFrom` is `address-list`. |
| `calls` | `string` | Yes, when shown |  |  | Calls. Add contract calls to batch. Each call has its own network, contract address, ABI, function, and arguments. Shown when `inputMode` is `mixed`. |
| `batchSize` | `number` | No | `100` | min 1, max 500 | Batch Size. Maximum calls per Multicall3 request. Lower values reduce RPC payload size. |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |
| `failOnError` | `boolean` | No | `true` |  | Fail workflow on error. When off, a failed read passes a soft error to the next node instead of failing the run: a failed batch, a problem with the ABI, function or arguments, a bad Argument Sets entry, an empty list (\[\]) or one over the size limits. Only problems that leave the step with nowhere to call still fail the run: a missing or unknown network, unresolved RPC config, a missing or invalid Contract Address, or a Contract Addresses that is blank, not a list or has a bad entry. In Different contracts/functions mode, so does a call that is not an object or has no valid network or address. |

### Outputs

| Output | Description |
| --- | --- |
| `success` | Whether the batch call succeeded. Also true when failOnError is off and a failed batch was softened; `results` is null and `error` is set. A single call reverting is reported in its own `results` entry and is unaffected by that setting. |
| `results` | Array of results in call order, each with \{ success, result, error? \}. Null on a soft-failed (failOnError=false) batch. |
| `totalCalls` | Total number of calls executed |
| `error` | Error message if the entire batch failed. Also set when failOnError is off and a failed batch was softened into success=true. |

## Batch Write Contract

Action type: `web3/batch-write-contract`. Connection: required (`web3`).

Send multiple write calls as a single on-chain transaction via Multicall3. Each call carries its own contract, ABI, and function. Every call executes with msg.sender set to the Multicall3 contract, not your organization wallet: any call whose behavior depends on msg.sender (an approve() sets Multicall3's allowance, not the wallet's; an ownerOnly-style check fails) will not behave like a direct call from your wallet.

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | a chain id | Network. |
| `sendMode` | `string` | No |  | `transaction` | Send as. How the transaction goes out. "transaction" (the default) sends it to the public mempool. "private-relay" is refused at save, and so is usePrivateMempool: true on a network with a private relay. Batch Write Contract can't send through the private relay yet, so this step fails before sending. Set Send as to Normal transaction (sendMode: "transaction"), or split the calls into Write Contract steps to keep them private. |
| `calls` | `string` | Yes |  |  | Calls. Each call carries its own contract address, ABI, and function; args is positional and must match that call's selected function. All calls still run on this action's single selected Network above and broadcast as one signed transaction, with msg.sender set to the Multicall3 contract, not your wallet. Avoid batching msg.sender-gated calls (like approve()) here, since they would grant Multicall3 the allowance or permission, not your organization wallet. |
| `isolateCallFailures` | `string` | No | `true` | `true`, `false` | Isolate Call Failures. When on, one call reverting does not block the others: the transaction still succeeds and the failed call is reported in `results`. When off, any single call reverting reverts the entire batch, and since this transaction races the state read that produced `calls`, a job already worked by someone else can revert the whole batch. |
| `failOnError` | `boolean` | No | `true` |  | Fail workflow on error. When off, a failed batch send (signer/RPC error, or the whole tx reverting) passes a soft error to the next node instead of failing the run. Config/validation problems (bad ABI, missing function, malformed calls JSON) always fail the run regardless of this setting. With Simulate at set to Next block, an RPC that cannot simulate the next block also always fails the run. |
| `gasLimitMultiplier` | `string` | No |  |  | Gas Limit. |
| `priorityFeeGwei` | `string` | No |  |  | Priority Fee (gwei). Tip paid to the block builder, in gwei. Transactions in the same block are ordered by tip, so raise it when racing other senders for the same call. Leave empty to use the network default. Sponsored sends cannot carry a custom tip, so on Write Contract it is locked while the node would be sponsored (Sponsor gas on, unless Simulate at is Next block, the network is not covered, or it sends through a private mempool or a Safe), and cleared when a change locks it. A value saved while locked is not used, and the form warns about it. |
| `maxFeeGwei` | `string` | No |  |  | Max Fee (gwei). Highest total fee per gas you will pay, in gwei (base fee plus tip). Higher fees are lowered to this cap. If it is below the next block's base fee, the step fails without sending, since the transaction could not be included. Leave empty for no cap. Sponsored sends cannot carry a custom fee, so on Write Contract it is locked while the node would be sponsored (Sponsor gas on, unless Simulate at is Next block, the network is not covered, or it sends through a private mempool or a Safe), and cleared when a change locks it. A value saved while locked is not used, and the form warns about it. |
| `simulateAt` | `string` | No | `latest` | `latest`, `next-block` | Simulate at. Next block checks the call as if the next block had already arrived, so a call that unlocks in the next block is treated as unlocked one block sooner. Needs an RPC that can simulate a future block. On a write, gas sponsorship is off, so the paying wallet needs native gas. See the docs before using it on a write. Shown when `sendMode` is not `bundle` and `sendMode` is not `bundle-and-public`. |
| `simulateTimestampOffsetSec` | `number` | No |  | min 1, max 60 | Next block timestamp offset (seconds). Block time in seconds, from 1 to 60. Leave empty to use this network's block time. The next block is assumed one block time after the latest one. On Ethereum, Ethereum Sepolia and Ethereum Hoodi it is the earliest 12-second slot the transaction can still land in, and this value only matters above 12. A value above the real block time makes the check pass early. Shown when the simulation runs at the next block and `sendMode` is not `bundle` and `sendMode` is not `bundle-and-public`. |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `success` | Whether the step completed. True for a real successful broadcast. Also true when failOnError is off and an execution failure (signer/RPC/whole-batch revert) was softened; check `error` to tell them apart. |
| `transactionHash` | The transaction hash of the batch write. Present on a successful broadcast. Absent on a soft-failed (failOnError=false) call, on a revert, and on a pre-broadcast failure. |
| `chainId` | Chain the transaction was broadcast on. |
| `transactionLink` | Explorer link to view the transaction |
| `gasUsed` | Gas cost in wei for the whole batch |
| `gasUsedUnits` | Gas units consumed by the whole batch |
| `effectiveGasPrice` | Effective gas price paid |
| `results` | Per-call outcome in call order: \[\{ success, result, error? \}\], decoded from a pre-broadcast simulation of the same batch this transaction executes. |
| `totalCalls` | Total number of calls in the batch |
| `error` | Error message if the batch failed, or the softened error when failOnError is off |
| `rejection` | Classified revert kind when the batch was rejected on-chain, when it could be determined |
| `simulation` | The predicted block a Next block check (or, on Read Contract, an At a time check) ran against: \{ mode ("next-block" or "time"), baseBlock (the latest block used), assumedBlockNumber, assumedTimestamp, timestampOffsetSec (Next block only), rpcMethod \}. Absent with Latest block, and when the step failed before or without simulating (a settings or RPC support error). |
| `resultsSimulation` | With Next block, the predicted block the per-call check before the send ran against. It differs from simulation when a new block or slot came before the send, which then checked again. |
| `route` | How KeeperHub routed the send on an EVM network: public (the public mempool, through your RPC or the chain's default RPC), private-relay (accepted by the private relay chosen in Send as), sponsored (gas-sponsored), bundle (Write Contract sent as a bundle to block builders), bundle-and-public (sent as a bundle and to the public mempool), skipped-in-flight (Write Contract with Send as Bundle sent nothing because this workflow's earlier bundle could still land, or an earlier run's public copy is not mined yet: KeeperHub checks it every few minutes and stops waiting after a day) or waiting (Write Contract with Send as Bundle sent nothing because its Not before time is still too far ahead, Max Fee held back the targets ahead, or KeeperHub had paused bundle sends, with paused true, or could not check whether they are on, with switchUnread true). Through a Safe, the route of the transaction your wallet sent to the Safe. Absent when nothing was sent (except skipped-in-flight and waiting), or when only the private relay was tried and it never confirmed taking the transaction; more values may be added. |
| `included` | True when the transaction was seen in a block (one confirmation, not final); it may have reverted, so check error too. False when it was sent but is not in a block, and on a skipped-in-flight or waiting bundle step (a paused one included). Absent when route is absent. |
| `broadcast` | When and how the transaction was sent: \{ broadcastAt (ISO time the RPC accepted it), via (primary or fallback RPC), builders? \}. builders is present only with Next block on a network with block builders that take single signed transactions (Ethereum and BNB Chain): \[\{ name, accepted, error? \}\] per builder that was also sent the transaction, accepted true when it answered with the transaction hash or said it already had it, false when it refused or could not be reached, null when its answer was unclear (error "no hash returned" when it answered without a hash, as some builders always do). When the RPC failed but the transaction was found anyway, only builders is set (no broadcast when no builders were sent it). Absent on a failed step, on gas-sponsored or Safe sends, and on Send as Bundle (see builders). |

## Approve ERC20 Token

Action type: `web3/approve-token`. Connection: required (`web3`).

Approve a spender contract to spend ERC20 tokens on behalf of your wallet (required before swaps and DeFi interactions)

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | a chain id | Network. |
| `sendMode` | `string` | No |  | `transaction`, `private-relay` | Send as. How the transaction goes out. "transaction" (the default) sends it to the public mempool. "private-relay" sends it through the network's private relay (Flashbots Protect on Ethereum), only on networks that have one, and is never gas-sponsored. A config with usePrivateMempool: true and no sendMode uses the private relay where the network has one and the public mempool elsewhere, never sponsored. |
| `tokenConfig` | `string` | Yes |  |  | Token. |
| `spenderAddress` | `string` | Yes |  |  | Spender Address. |
| `amount` | `string` | Yes |  |  | Amount. |
| `gasLimitMultiplier` | `string` | No |  |  | Gas Limit. |
| `sponsorGas` | `boolean` | No | `true` |  | Sponsor gas. When on, the transaction goes through gas sponsorship first and falls back to your own wallet if sponsorship is unavailable on this network or your credits are spent. Turn it off to always pay gas from your own wallet. Sponsorship is never used when Send as is not Normal transaction or the node signs through a Safe, and on Write Contract when Simulate at is set to Next block. Shown when the network supports gas sponsorship. |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `success` | Whether the approval succeeded |
| `transactionHash` | The transaction hash of the approval |
| `chainId` | Chain the transaction was broadcast on. Required for on-chain receipt verification: a step that reports a transactionHash without a chainId fails the execution closed. |
| `transactionLink` | Explorer link to view the transaction |
| `gasUsed` | Gas cost in wei |
| `approvedAmount` | The approved amount (human-readable, or "unlimited" for max approval) |
| `spender` | The spender address that was approved |
| `symbol` | The token symbol (e.g., USDC) |
| `executedCall.functionName` | Function that actually executed on the token contract, recovered by tracing the transaction. Identical for sponsored and direct sends. |
| `executedCall.contractAddress` | Address the executed call actually hit |
| `executedCall.args` | Decoded arguments of the executed call, keyed by name |
| `executedCall.from` | Sender of the trace frame that hit the target: the organization's wallet even when a relayer sent the transaction, the Safe when routed through one, or the delegating proxy when the target is an implementation reached by DELEGATECALL |
| `executedCall.sponsored` | Whether the transaction was routed through a gas-sponsorship relayer/wrapper |
| `executedCall.reverted` | Whether the executed call frame reverted |
| `route` | How KeeperHub routed the send on an EVM network: public (the public mempool, through your RPC or the chain's default RPC), private-relay (accepted by the private relay chosen in Send as), sponsored (gas-sponsored), bundle (Write Contract sent as a bundle to block builders), bundle-and-public (sent as a bundle and to the public mempool), skipped-in-flight (Write Contract with Send as Bundle sent nothing because this workflow's earlier bundle could still land, or an earlier run's public copy is not mined yet: KeeperHub checks it every few minutes and stops waiting after a day) or waiting (Write Contract with Send as Bundle sent nothing because its Not before time is still too far ahead, Max Fee held back the targets ahead, or KeeperHub had paused bundle sends, with paused true, or could not check whether they are on, with switchUnread true). Through a Safe, the route of the transaction your wallet sent to the Safe. Absent when nothing was sent (except skipped-in-flight and waiting), or when only the private relay was tried and it never confirmed taking the transaction; more values may be added. |
| `included` | True when the transaction was seen in a block (one confirmation, not final); it may have reverted, so check error too. False when it was sent but is not in a block, and on a skipped-in-flight or waiting bundle step (a paused one included). Absent when route is absent. |
| `error` | Error message if the approval failed |

## Check ERC20 Allowance

Action type: `web3/check-allowance`. Connection: not required.

Check the current ERC20 token spending allowance granted by an owner to a spender

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | a chain id | Network. |
| `tokenConfig` | `string` | Yes |  |  | Token. |
| `ownerAddress` | `string` | Yes |  |  | Owner Address. |
| `spenderAddress` | `string` | Yes |  |  | Spender Address. |
| `failOnError` | `boolean` | No | `true` |  | Fail workflow on error. When off, a failed read passes a soft error to the next node instead of failing the run, so one bad item in a For Each loop does not abort it. This covers the call itself and the ABI, function and arguments you send. Only problems that leave the step with nowhere to call - an invalid address, an unknown network, or unresolved RPC config - still fail the run, matching HTTP Request, which softens every response but refuses to soften an unusable URL. |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `success` | Whether the allowance check succeeded. Also true when failOnError is off and a failed read was softened; the allowance fields are null and `error` is set. |
| `allowance` | Current allowance in human-readable format |
| `allowanceRaw` | Current allowance in raw units (wei string) |
| `symbol` | The token symbol (e.g., USDC) |
| `error` | Error message if the check failed. Also set when failOnError is off and a failed read was softened into success=true. |

## Check Known Approval Exploits

Action type: `web3/check-approval-exploits`. Connection: not required.

Match supplied token and spender pairs against Revoke.cash's public known approval exploit list on the selected chain. This does not discover approvals, read allowances or Permit2 state, or certify safety; not\_listed means only that no match exists in the retrieved list revision.

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | a chain id | Network. |
| `approvalPairs` | `string` | Yes |  |  | Token and Spender Pairs. JSON array with 1 to 100 tokenAddress and spenderAddress pairs. Template references may be used inside the JSON string. Token addresses keep results tied to the approval being checked; exploit matching uses spender address plus the selected chain. |
| `failOnError` | `boolean` | No | `true` |  | Fail workflow on error. When off, a failed read passes a soft error to the next node instead of failing the run, so one bad item in a For Each loop does not abort it. This covers the call itself and the ABI, function and arguments you send. Only problems that leave the step with nowhere to call - an invalid address, an unknown network, or unresolved RPC config - still fail the run, matching HTTP Request, which softens every response but refuses to soften an unusable URL. |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `success` | Whether the lookup completed. Also true when failOnError is off and a failed lookup was softened; lookupStatus remains error and result fields remain null. |
| `lookupStatus` | complete when the full source snapshot was checked, otherwise error |
| `results` | One result per supplied pair with its input index, token, spender, matched or not\_listed status, and every matching incident. Incident amount is historical source data, not the wallet's value at risk. |
| `matchedPairCount` | Number of supplied pairs whose spender matched at least one incident on the selected chain |
| `chainCoverage` | Coverage of the selected chain in the retrieved source revision: chainId, incidentCount, and unique listedAddressCount. Zero counts mean the source has no entries for that chain, so not\_listed provides no chain-specific evidence. |
| `source` | Revoke.cash exploit-list repository, exact commit revision, and retrieval time |
| `coverage` | Explicit limits of the lookup, including that not\_listed is not a safety verdict |
| `error` | Error message when lookupStatus is error, including softened failures |

## Write Contract

Action type: `web3/write-contract`. Connection: required (`web3`).

Write data to a smart contract (state-changing functions)

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `network` | `string` | Yes |  | a chain id | Network. |
| `sendMode` | `string` | No |  | `transaction`, `private-relay`, `bundle`, `bundle-and-public` | Send as. How the transaction goes out. "transaction" (the default) sends it to the public mempool. "private-relay" sends it through the network's private relay (Flashbots Protect on Ethereum), only on networks that have one, and is never gas-sponsored. "bundle" sends it only to the network's block builders for the next 1 to 5 blocks (bundleBlocks), never gas-sponsored and, by builders that follow the bundle rules, never included if it would revert; each builder gets the signed transactions and sees their calldata, so these rules rely on the builders; only on networks with builders, for organizations where bundles are turned on, with your wallet (EOA) connection, and not inside a For Each nested in another For Each. "bundle-and-public" does the same and also sends the first target's transaction to the public mempool, from the first target block (or Not before, when set); only one copy can be mined, a public copy that is mined and reverts is paid for, and anyone can see it and rebroadcast it until the wallet's next transaction. With "bundle", bundleFallback "public" sends the first target's transaction (the lowest tip) publicly when no builder picked it and the call still works. A config with usePrivateMempool: true and no sendMode uses the private relay where the network has one and the public mempool elsewhere, never sponsored. |
| `bundleBlocks` | `number` | No |  | min 1, max 5 | Target blocks. Each block keeps the wallet busy for about 12 seconds more. Shown when `sendMode` is one of `bundle`, `bundle-and-public`. |
| `bundleTipIncreasePercent` | `number` | No |  | min 0, max 100 | Tip increase per block (%). Bundle or Bundle and public only: how much higher the tip is for each later block, compounded, starting from Priority Fee. Later tips stop at the network's tip limit, and the step raises its fee cap to pay them, up to Max Fee (10,000 gwei when empty). A whole number from 0 to 100; empty means 0. Shown when `sendMode` is one of `bundle`, `bundle-and-public`. |
| `bundleBuilders` | `array` | No |  | max 16 | Builders. Includes builders the network adds later. Untick it to pick some, at least one; new builders are then not added. Shown when `sendMode` is one of `bundle`, `bundle-and-public`. |
| `notBefore` | `string` | No |  |  | Not before. Bundle or Bundle and public only, optional: builders that follow the bundle rules never include the bundle in a block before this time; when timing matters, also check block.timestamp in the contract. Unix seconds (such as 1796126400) or an ISO 8601 date with a time zone (such as 2026-12-01T12:00:00Z); a template is read when the run starts (a number, its text, or such a date). A 13-, 16- or 19-digit value is refused (milliseconds, microseconds, nanoseconds), and so is Not before on a network without fixed slots. While the first block that cannot be earlier is more than Send ahead + 1 blocks away, the step sends nothing and the run ends Skipped (Waiting). Empty: sends for the next blocks. Shown when `sendMode` is one of `bundle`, `bundle-and-public`. |
| `sendAheadBlocks` | `number` | No |  | min 0, max 3 | Send ahead (blocks). Bundle or Bundle and public, with Not before only: how many blocks before the first allowed block the step may already send, so the builders hold the bundle when that block starts. A whole number from 0 to 3, no templates; empty means 0. With Target blocks, at most 5. 0 sends nothing until the first allowed block is the next block; above 0, builders hold valid signed transactions that early, and one that breaks the bundle rules could include them before Not before. Shown when `sendMode` is one of `bundle`, `bundle-and-public`. |
| `bundleFallback` | `string` | No |  | `stop`, `public` | If not included. Bundle only: what happens when no builder includes the bundle. "stop" (the default, also when empty) ends the step Not landed. "public" sends the first target block's transaction (the lowest tip) to the public mempool when the call still works: anyone can see its calldata and trade around it before it is mined, and once mined it pays gas (up to Gas Limit x Max Fee), even when it reverts. No templates. Bundle and public ignores it. Shown when `sendMode` is `bundle`. |
| `contractAddress` | `string` | Yes |  |  | Contract Address. |
| `abi` | `string` | Yes |  |  | Contract ABI. |
| `abiFunction` | `string` | Yes |  |  | Function. |
| `ethValue` | `string` | No |  |  | Payable Value. Amount of native token (e.g. ETH, MATIC) to send with this payable function call. Specified in whole units, not wei. Shown when the selected ABI function is payable. |
| `functionArgs` | `string` | No |  |  | Function Arguments. |
| `failOnError` | `boolean` | No | `true` |  | Fail workflow on error. When off, a failed send (signer/RPC error or an on-chain revert) passes a soft error to the next node instead of failing the run. Config/validation problems (bad ABI, missing function, unresolved RPC) always fail the run regardless of this setting. With Simulate at set to Next block, an RPC that cannot simulate the next block also always fails the run. |
| `gasLimitMultiplier` | `string` | No |  |  | Gas Limit. |
| `priorityFeeGwei` | `string` | No |  |  | Priority Fee (gwei). Tip paid to the block builder, in gwei. Transactions in the same block are ordered by tip, so raise it when racing other senders for the same call. Leave empty to use the network default. Sponsored sends cannot carry a custom tip, so on Write Contract it is locked while the node would be sponsored (Sponsor gas on, unless Simulate at is Next block, the network is not covered, or it sends through a private mempool or a Safe), and cleared when a change locks it. A value saved while locked is not used, and the form warns about it. |
| `maxFeeGwei` | `string` | No |  |  | Max Fee (gwei). Highest total fee per gas you will pay, in gwei (base fee plus tip). Higher fees are lowered to this cap. If it is below the next block's base fee, the step fails without sending, since the transaction could not be included. Leave empty for no cap. Sponsored sends cannot carry a custom fee, so on Write Contract it is locked while the node would be sponsored (Sponsor gas on, unless Simulate at is Next block, the network is not covered, or it sends through a private mempool or a Safe), and cleared when a change locks it. A value saved while locked is not used, and the form warns about it. |
| `sponsorGas` | `boolean` | No | `true` |  | Sponsor gas. When on, the transaction goes through gas sponsorship first and falls back to your own wallet if sponsorship is unavailable on this network or your credits are spent. Turn it off to always pay gas from your own wallet. Sponsorship is never used when Send as is not Normal transaction or the node signs through a Safe, and on Write Contract when Simulate at is set to Next block. Shown when the network supports gas sponsorship. |
| `simulateAt` | `string` | No | `latest` | `latest`, `next-block` | Simulate at. Next block checks the call as if the next block had already arrived, so a call that unlocks in the next block is treated as unlocked one block sooner. Needs an RPC that can simulate a future block. On a write, gas sponsorship is off, so the paying wallet needs native gas. See the docs before using it on a write. Shown when `sendMode` is not `bundle` and `sendMode` is not `bundle-and-public`. |
| `simulateTimestampOffsetSec` | `number` | No |  | min 1, max 60 | Next block timestamp offset (seconds). Block time in seconds, from 1 to 60. Leave empty to use this network's block time. The next block is assumed one block time after the latest one. On Ethereum, Ethereum Sepolia and Ethereum Hoodi it is the earliest 12-second slot the transaction can still land in, and this value only matters above 12. A value above the real block time makes the check pass early. Shown when the simulation runs at the next block and `sendMode` is not `bundle` and `sendMode` is not `bundle-and-public`. |
| `rpcConfig` | `string` | No | `auto` |  | RPC endpoint. Which RPC endpoints this node uses on its network. Chain default follows the default endpoint set for the chain in organization settings, or KeeperHub's endpoints when the chain has none. |

### Outputs

| Output | Description |
| --- | --- |
| `success` | Whether the step completed. True for a real successful write. Also true when failOnError is off and an execution failure (signer/RPC/revert) was softened; check `error` to tell the two apart. |
| `transactionHash` | The transaction hash of the write. Present on a successful write, and also on a genuine (non-softened) on-chain revert, since the transaction still reached the chain. Absent on a soft-failed (failOnError=false) call and on a pre-broadcast failure (signer/RPC/config error). |
| `chainId` | Chain the transaction was broadcast on. Required for on-chain receipt verification: a step that reports a transactionHash without a chainId fails the execution closed. |
| `result` | The contract function return value (if any) |
| `executedCall.functionName` | Function that actually executed on the target contract, recovered by tracing the transaction. Identical for sponsored and direct sends. |
| `executedCall.contractAddress` | Address the executed call actually hit |
| `executedCall.args` | Decoded arguments of the executed call, keyed by name |
| `executedCall.from` | Sender of the trace frame that hit the target: the organization's wallet even when a relayer sent the transaction, the Safe when routed through one, or the delegating proxy when the target is an implementation reached by DELEGATECALL |
| `executedCall.sponsored` | Whether the transaction was routed through a gas-sponsorship relayer/wrapper |
| `executedCall.reverted` | Whether the executed call frame reverted |
| `route` | How KeeperHub routed the send on an EVM network: public (the public mempool, through your RPC or the chain's default RPC), private-relay (accepted by the private relay chosen in Send as), sponsored (gas-sponsored), bundle (Write Contract sent as a bundle to block builders), bundle-and-public (sent as a bundle and to the public mempool), skipped-in-flight (Write Contract with Send as Bundle sent nothing because this workflow's earlier bundle could still land, or an earlier run's public copy is not mined yet: KeeperHub checks it every few minutes and stops waiting after a day) or waiting (Write Contract with Send as Bundle sent nothing because its Not before time is still too far ahead, Max Fee held back the targets ahead, or KeeperHub had paused bundle sends, with paused true, or could not check whether they are on, with switchUnread true). Through a Safe, the route of the transaction your wallet sent to the Safe. Absent when nothing was sent (except skipped-in-flight and waiting), or when only the private relay was tried and it never confirmed taking the transaction; more values may be added. |
| `included` | True when the transaction was seen in a block (one confirmation, not final); it may have reverted, so check error too. False when it was sent but is not in a block, and on a skipped-in-flight or waiting bundle step (a paused one included). Absent when route is absent. |
| `includedBlock` | Bundle or Bundle and public only: the block the transaction was included in. Absent when it was not included. |
| `notIncludedReason` | Bundle or Bundle and public only: why the bundle did not land in any of its blocks. not-picked: no builder included it, though the call would still succeed. no-longer-needed: the call would now revert, or would run out of gas at its signed gas limit (raise Gas Limit if it should still run), or (Bundle and public, or the fallback) its signed gas limit is above the network's limit for one transaction (lower Gas Limit or leave it empty), so no builder could include it. not-checked: KeeperHub could not tell whether it landed (the network could not be read in time, this step ran again after sending its bundle, or another transaction not mined yet holds its nonce); it may still land. With it, success is true, included is false, there is no transactionHash, and the run ends Not landed. No gas is paid unless it lands. A bundle that could not be checked can still land within about a day; then the run changes to Success (or, if one of its steps missed on more than one loop-back pass, stays Not landed and lists the transaction and its fee), or to Failed if the call reverted. This step's output is not updated. |
| `pending` | Bundle or Bundle and public only: true when a public copy was sent and is not mined yet. Then success is true, included is false, transactionHash is the public copy's hash and there is no notIncludedReason; the run ends unconfirmed until KeeperHub finds the copy mined (Success, or Failed if it reverted), finds it on no RPC for three checks (Not landed), or a day passes (Failed). This step's output is not updated when the run settles. Branch on included, not on success. |
| `publicCopy` | Bundle or Bundle and public only: the transaction sent to the public mempool (Bundle and public, or the fallback), \{ hash, sentAtBlock?, accepted, error? \}. sentAtBlock is the latest block when it was sent, absent when it was not sent. accepted is true when an RPC took it, null when no answer was clear (it may be in a mempool), false when it was not sent (including when every RPC rejected it, for example for too little balance), with error one of: "this step sends through a private relay", "first allowed block not reached in the window", "no longer needed", "it could not be recorded, so it was not sent", "no public RPC could be reached or every RPC rejected it", "another transaction holds this nonce", "the signed gas limit is above the network's limit for one transaction". The step landed through this copy when transactionHash equals publicCopy.hash. |
| `fallbackSent` | Bundle with If not included set to "public" only: true when the first target's transaction was sent publicly (taken or unclear), false when it was not. A public copy that is mined and reverts is paid for. |
| `fallbackNotSentReason` | Bundle with If not included set to "public" only, with fallbackSent false: why it was not sent, one of no-longer-needed, check-failed, window-ending, max-fee-below-base-fee, not-checked, no-builder-accepted, first-allowed-block-not-reached, no-public-rpc, not-recorded, refused, nonce-used, gas-limit-too-high, organization-halted. check-failed: the call could not be checked; window-ending: less than two slots left; not-checked: the bundle's outcome was still open; no-public-rpc: the network's RPC for this step is a private relay, so there is nowhere public to send it; refused: no public RPC could be reached or every RPC rejected it; nonce-used: another transaction holds this nonce. |
| `targetBlocks` | Bundle or Bundle and public only: the block numbers the bundle was sent for, in order. |
| `targetTipsGwei` | Bundle or Bundle and public only: the maximum priority fee (tip) in gwei of the transaction sent for each target block, in the order of targetBlocks. The tip paid can be lower when the base fee leaves less room under the fee cap. |
| `builders` | Bundle or Bundle and public only: one entry per block builder, \{ name, accepted, error? \}. accepted is true when the builder took the bundle for any target, false when it refused every one, null when its answer was unclear. error is the builder's answer (shortened, links and long hex removed) or a KeeperHub note when there was no usable answer (no answer in time, unreadable answer, ...). |
| `bundleTargetsSkipped` | Bundle or Bundle and public only: blocks no transaction was sent for, \{ block, reason \}, where reason is simulation-failed, target-passed or max-fee-below-projected-base-fee. Absent when none were skipped. |
| `inFlightUntilBlock` | Bundle or Bundle and public only (route "skipped-in-flight"): the block after which the earlier bundle this step waited behind can no longer land. Absent when it waited behind a public copy not mined yet, which has no such block (see inFlightHash). |
| `inFlightHash` | Bundle or Bundle and public only (route "skipped-in-flight"): the hash of the earlier run's public copy this step waited behind, not mined yet. KeeperHub checks it every few minutes and stops waiting after a day. |
| `paused` | Bundle or Bundle and public only: true when KeeperHub had paused bundle sends, so the step sent no transaction and paid no gas. Then route is "waiting", included is false, and the run ends Skipped (skipReason bundle-paused). Absent otherwise. |
| `switchUnread` | Bundle or Bundle and public only: true when KeeperHub could not check whether bundle sends are on, so the step sent no transaction and paid no gas. Then route is "waiting", included is false, and the run ends Skipped (skipReason bundle-switch-unread), billed like any run. Absent otherwise. |
| `notBefore` | Bundle or Bundle and public, with Not before only: the Not before time the step used, in unix seconds (a value past 9999999999 counts as 9999999999). |
| `firstAllowedBlock` | Bundle or Bundle and public, with Not before only: the first block number that cannot have a timestamp before Not before. On route "waiting" it was still more than Send ahead + 1 blocks after latestBlock, so nothing was sent; otherwise the targets start at it (or at the next block, if it has passed). |
| `latestBlock` | Bundle or Bundle and public, with Not before only: the latest block KeeperHub read when it decided to wait or planned the targets. |
| `sendAheadBlocks` | Bundle or Bundle and public, with Not before only: the Send ahead setting the step used (how many blocks before firstAllowedBlock it may send). |
| `error` | Error message if the call failed. Also set when failOnError is off and an execution failure was softened into success=true, e.g. 'Contract call failed: Error(Splitter/kicked-too-soon)'. Match this string in a downstream Condition node (contains/matchesRegex) to filter known errors from ones that should alert. |
| `simulation` | The predicted block a Next block check (or, on Read Contract, an At a time check) ran against: \{ mode ("next-block" or "time"), baseBlock (the latest block used), assumedBlockNumber, assumedTimestamp, timestampOffsetSec (Next block only), rpcMethod \}. Absent with Latest block, and when the step failed before or without simulating (a settings or RPC support error). |
| `broadcast` | When and how the transaction was sent: \{ broadcastAt (ISO time the RPC accepted it), via (primary or fallback RPC), builders? \}. builders is present only with Next block on a network with block builders that take single signed transactions (Ethereum and BNB Chain): \[\{ name, accepted, error? \}\] per builder that was also sent the transaction, accepted true when it answered with the transaction hash or said it already had it, false when it refused or could not be reached, null when its answer was unclear (error "no hash returned" when it answered without a hash, as some builders always do). When the RPC failed but the transaction was found anyway, only builders is set (no broadcast when no builders were sent it). Absent on a failed step, on gas-sponsored or Safe sends, and on Send as Bundle (see builders). |

## Sign Typed Data (EIP-712)

Action type: `web3/sign-typed-data`. Connection: required (`web3`).

Produce an EIP-712 signature over a typed-data payload using the org's Turnkey-backed wallet, for off-chain signed intents. Fund-moving authorizations (permits, transfer authorizations, delegations) are refused on this step.

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `typedData` | `string` | Yes |  |  | EIP-712 Typed Data. |

### Outputs

| Output | Description |
| --- | --- |
| `success` | Whether the signing succeeded |
| `signature` | 65-byte 0x-prefixed secp256k1 signature with Ethereum v+27 parity offset |
| `signer` | EIP-55 checksummed address of the signer (the org's wallet) |
| `error` | Error message if signing failed |
| `code` | Machine-readable error code: VALIDATION \| NO\_WALLET \| POLICY\_BLOCKED \| UPSTREAM \| UNKNOWN |
