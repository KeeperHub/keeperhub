---
title: "Web3 Plugin"
description: "Blockchain operations including balance checks, contract interactions, transfers, calldata decoding, and AI-powered risk assessment."
---

# Web3 Plugin

Interact with EVM-compatible blockchain networks and Solana. Read-only actions work without credentials. Write actions require a connected Turnkey wallet.

## Actions

| Action | Category | Credentials | Description |
|--------|----------|-------------|-------------|
| Get Native Token Balance | Web3 | No | Check ETH/MATIC/etc. balance of any address |
| Get ERC20 Token Balance | Web3 | No | Check ERC20 token balance of any address |
| Get SPL Token Balance | Web3 | No | Check SPL token balance of any Solana address |
| Read Contract | Web3 | No | Call view/pure functions on smart contracts |
| Batch Read Contract | Web3 | No | Batch multiple contract reads into one RPC call via Multicall3, including one function on a list of contracts |
| Get Transaction | Web3 | No | Fetch full transaction details by hash |
| Get Transaction Receipt | Web3 | No | Read a transaction's status, gas, fee and every log it emitted, decoded |
| Get Address Nonce | Web3 | No | Read an address's mined and pending transaction counts |
| Write Contract | Web3 | Wallet | Execute state-changing contract functions |
| Transfer Native Token | Web3 | Wallet | Send native tokens (ETH/MATIC on EVM, SOL on Solana) to a recipient |
| Transfer ERC20 Token | Web3 | Wallet | Send ERC20 tokens to a recipient |
| Transfer SPL Token | Web3 | Wallet | Send SPL tokens on Solana to a recipient |
| Approve ERC20 Token | Web3 | Wallet | Approve a spender contract to spend tokens on your behalf |
| Check ERC20 Allowance | Web3 | No | Check the current token spending allowance granted to a spender |
| Query Contract Events | Web3 | No | Query historical smart contract events across a block range, for one event, for several events across several contracts, or for one event across a list of contracts known at run time, optionally filtered by indexed argument values |
| Query Transaction History | Web3 | No | Query historical transactions by function call with optional argument filtering |
| Sign Typed Data (EIP-712) | Web3 | Wallet | Sign a Snapshot vote with your organization's wallet |
| Decode Calldata | Security | No | Decode raw calldata into human-readable function calls |
| Assess Transaction Risk | Security | No | AI-powered risk scoring with built-in DeFi rules |

---

## Get Native Token Balance

Check the native token balance (ETH, MATIC, etc.) of any address on any supported EVM chain.

**Inputs:** Network, Address

**Outputs:** `success`, `balance` (human-readable), `balanceWei`, `address`, `error`

**When to use:** Monitor wallet balances, trigger refills when balance drops below a threshold, track treasury holdings.

**Example workflow:**
```
Schedule (every hour)
  -> Get Native Token Balance (bot wallet)
  -> Condition: balance < 0.1 ETH
  -> Transfer Native Token (refill from treasury)
  -> Discord: "Bot wallet refilled"
```

---

## Get ERC20 Token Balance

Check the balance of any ERC20 token for a given address on EVM chains. For SPL tokens on Solana, use Get SPL Token Balance.

**Inputs:** Network, Address, Token (select from supported tokens or enter custom contract)

**Outputs:** `success`, `balance.balance`, `balance.symbol`, `balance.decimals`, `balance.name`, `address`, `error`

**When to use:** Track token holdings, monitor protocol positions, alert on balance changes.

---

## Get SPL Token Balance

Check the balance of any SPL token for a given Solana address. Supports Token-2022 mints and program-owned (off-curve) wallet addresses. A wallet with no associated token account for the mint reports a zero balance. Token symbol and name resolve from the mint's on-chain metadata when the token is not in the supported list.

**Inputs:** Network (Solana), Address, Token (select from supported tokens or enter a mint address)

**Outputs:** `success`, `balance.balance`, `balance.symbol`, `balance.decimals`, `balance.name`, `address`, `error`

**When to use:** Track SPL token holdings, monitor treasury balances on Solana, alert on balance changes.

---

## Read Contract

Call view or pure functions on any verified smart contract. Automatically fetches the ABI from block explorers and supports proxy contracts.

**Inputs:** Network, Contract Address, ABI (auto-fetched), Function, Function Arguments, Simulate at, Next block timestamp offset and Time (optional, in Advanced section; see [Simulate at the next block](#simulate-at-the-next-block) and [Simulate at a time](#simulate-at-a-time))

**Outputs:** `success`, `result` (structured based on ABI outputs), `error`, `simulation` (only when Simulate at is Next block or At a time)

**When to use:** Read on-chain state (prices, positions, governance proposals), check protocol health factors, monitor contract parameters.

**Example workflow:**
```
Schedule (every 5 min)
  -> Read Contract: Aave getLiquidationThreshold()
  -> Condition: health factor < 1.5
  -> Discord: "Liquidation risk alert"
```

### Simulate at a time

Read Contract has a third **Simulate at** choice, **At a time** (`simulateAt: "time"`), to ask "would this call work at time T?", for example whether a call will work once a cooldown ends, so a Condition can act on the answer. Write Contract and Batch Write Contract offer only Latest block and Next block.

Set **Time** (`simulateTime`) to unix seconds, such as `1796126400`, or an ISO 8601 date with a time zone, such as `2026-12-01T12:00:00Z` (a time without a zone is refused with the UTC form to use, and a 13-, 16- or 19-digit number is refused as milliseconds, microseconds or nanoseconds). It can be a template, read when the run starts. The read runs on the latest state with that time as the block time, and the first block number that cannot be earlier than it (on Ethereum one 12-second slot per block from the latest block). On networks without fixed slots it estimates one second per block: there blocks can share a timestamp, so the block number is only an estimate, which is fine for a read but is why Send as Bundle refuses Not before on those networks. Transactions sent before then are not seen. A time not after the latest block's checks the next block instead, as Next block does. `simulation` then has `mode: "time"` and no `timestampOffsetSec`. It needs an RPC that can simulate a future block, as Next block does.

---

## Batch Read Contract

Call one contract function with many argument sets, the same function on a list of contracts (for example `done()` on every spell), or different functions across different contracts, in a single RPC call using Multicall3. Reduces dozens of individual read-contract nodes into one.

No credentials required -- this is a read-only operation using Multicall3 at `0xcA11bde05977b3631167028862bE2a173976CA11`.

### Input Modes

| Mode    | Description                                                                 | Best For                                                              |
| ------- | --------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| Uniform (Same function, multiple args) | One function on a single network: one contract with many arg sets, or the same call on a list of contracts | `balanceOf(addr)` for 50 pools; `done()` on every spell in a list |
| Mixed (Different contracts/functions) | Each call has its own network, contract address, ABI, function, and args    | Heterogeneous reads: `hat()` + `approvals(addr)` on different chains  |

### Inputs

**Uniform Mode:**

| Input           | Required | Description                                                                              |
| --------------- | -------- | ---------------------------------------------------------------------------------------- |
| inputMode       | Yes      | `uniform` (default) or `mixed`                                                           |
| network         | Yes      | EVM chain to execute on                                                                  |
| callsFrom       | No       | Where the calls come from: `rows` (default), `args-list` or `address-list` (see Calls From a List below) |
| contractAddress | Yes, except with `address-list` | Target contract address (`0x...` or template variable)            |
| abi             | Yes      | Contract ABI (auto-fetched from block explorer or pasted manually)                       |
| abiFunction     | Yes      | Function to call (selected from ABI)                                                     |
| argsList        | No       | Argument sets for each call, used with `rows` (see Args List Builder below)              |
| argsFromList    | With `args-list` | Argument Sets: a JSON array, usually a template, one entry per call           |
| contractAddresses | With `address-list` | Contract Addresses: a JSON array, usually a template, one call per address |
| functionArgs    | If the function takes arguments | With `address-list`: the arguments sent to every contract in the list; fill in every one, only a `string` may be left blank |
| abiFetchAddress | No       | With `address-list`: one contract with the same ABI, used only to fetch the ABI          |
| batchSize       | No       | Max calls per Multicall3 request (default: 100, range: 1-500)                            |

**Args List Builder (Uniform Mode):**

The Args List field uses a dynamic builder instead of raw JSON. After selecting a function, the UI shows labeled inputs for each parameter based on the ABI signature. For example, selecting `allowance(address owner, address spender)` shows two labeled inputs per row: "owner (address)" and "spender (address)". Click "Add Arg Set" to add more rows, each representing one call. Template variables like `{{NodeName.value}}` are supported in all inputs.

**Calls From a List (Uniform Mode):**

The rows editor suits a fixed set of calls. When the calls come from an earlier node (a registry read, a database query, an HTTP response), set **Calls From** to a list instead:

- **A list of argument sets** (`args-list`): one contract and function, one call per entry in **Argument Sets**. Each entry is the call's arguments in order, e.g. `["0xabc...", 5]`. For a function with one plain argument (an address, number, string, bool, bytes or bytes32), an entry can also be the bare value, e.g. `"0xabc..."`. Arguments are read as in Read Contract: a tuple is an object keyed by its member names, e.g. `{"token": "0xabc...", "amount": 5}`, or its members given flat, in order (except a tuple whose first member is itself a tuple, which must be an object).
- **A list of contract addresses** (`address-list`): one function, called on every address in **Contract Addresses** with the same **Function Arguments** (fill in every argument the function takes; only a `string` may be left blank, and is sent as an empty string). Arguments as the editor stores them (one value per argument, an empty string for a field you never typed in) are read one value per argument, so an untouched tuple is sent blank. When there are more values than arguments, a tuple is read as its members given in order; if an empty string in a tuple's place could also mean that tuple left blank and the two readings make different calls, the step asks for the tuple as an object. Contract Address is not used; to fetch the ABI, enter any one contract with the same ABI in **Fetch ABI From** (it is not called), or tick Use manual ABI and paste it.

Both lists take a JSON array typed in the field or, more often, a reference to an array from an earlier node, e.g. `{{@registry:Read Contract.result}}` for a function that returns an array. Prefer one reference to the whole array over references mixed into a typed list. Results keep the list's order, duplicates included, so another list of names lines up with them by position.

The list is checked before any call is made, and the step fails when:

- the list is blank (a reference that resolved to nothing) or an empty array, is a single value or not a JSON array, has more than 5,000 entries, or is larger than 1 MB
- Function Arguments is larger than 1 MB, or leaves an argument blank that is not a `string`
- an entry is not a valid address (an address in Contract Addresses is 0x and 40 hex characters), has the wrong number of arguments, or is not a plain value where one is expected (the message names the entry, counted from 1)
- an address argument has spaces around it (an address in Contract Address or Contract Addresses is trimmed; one passed as an argument is not)
- a tuple is given as an array of its members, as text or as a plain value instead of an object keyed by member name, or the function takes a tuple whose members have no names (such a function cannot be called from a list)
- an argument cannot be encoded for the function: a `bool` that is not `true` or `false`, a `bytes32` that is not 0x hex of that length (turn text into `bytes32` with the Encode / Decode node first), a number that is not a whole number written in digits (no commas or `1e18` notation) or does not fit its type (a `uint` cannot be negative), or a fixed-size array such as `uint256[3]` with the wrong number of items
- a number above 9,007,199,254,740,991 (or below its negative) is given without quotes: it may have lost digits on the way, so write it in quotes or have the earlier node send it as text
- the function declares more than 1,000 parameters and tuple members in all
- one call's arguments would encode to more than about 64 KB, the calls hold more than 50,000 values in all (Function Arguments, sent to every address, counts once), or the encoded calls add up to more than 10 MB

With Fail workflow on error off, these failures, like a failed batch, are passed to the next node as `success: true` with `results` null and `error` set. Only problems that leave the step with nowhere to call still fail the run, as in Read Contract: a missing or unknown network, an RPC configuration that cannot be resolved, a network the step cannot read on (Solana), a missing or invalid Contract Address, or a Contract Addresses that is blank, not a list, has more than 5,000 entries, is larger than 1 MB or has an entry that is not a valid address. In Different contracts/functions mode, so does a call that is not an object or has no valid network or address. An empty Contract Addresses list (`[]`) is passed on like the failures above. A list typed into Contract Addresses is checked when the workflow is saved, except for checksums, which are checked when the step runs.

Encode / Decode returns a one-entry array as a plain string, not a list. If the list may hold a single entry, take it from a source that always returns an array.

To use another Batch Read Contract's `results` as a list, map them to their `result` values first (for example with a Code node): each entry of `results` is an object, not an address or a value.

A list from a source you do not control (a webhook body, an HTTP response) decides which contracts are called. Calls are read-only and cannot spend, but any contract in the list can make its own call fail, or the whole batch (for example by using up all the gas), or return the values it chooses. Filter such a list, or check it against an allow-list, before it reaches Batch Read Contract.

**Mixed Mode:**

| Input     | Required | Description                                                                                    |
| --------- | -------- | ---------------------------------------------------------------------------------------------- |
| inputMode | Yes      | Must be `mixed`                                                                                |
| calls     | Yes      | List of call objects, each with its own network, contract address, ABI, function, and arguments |
| batchSize | No       | Max calls per Multicall3 request per network (default: 100, range: 1-500)                      |

Each call in mixed mode is fully self-contained with:
- **Network** -- can mix calls across different chains (grouped and batched per network)
- **Contract Address** -- with address book integration for saved addresses
- **ABI** -- auto-fetched from block explorer per contract
- **Function** -- selected from the contract's ABI
- **Arguments** -- auto-populated input fields based on function signature

### Outputs

| Output     | Description                                                                  |
| ---------- | ---------------------------------------------------------------------------- |
| success    | Whether the batch operation succeeded overall                                |
| results    | Array of `{ success, result, error? }` in original call order                |
| totalCalls | Total number of calls executed                                               |
| error      | Error message if the entire batch failed (validation, RPC, or encoding error)|

Each entry in `results` has:
- `success` -- whether this specific call succeeded
- `result` -- decoded return value (structured with named fields when ABI provides output names)
- `error` -- revert reason if the call failed (decoded from revert data when possible)

### Partial Failure Handling

Uses Multicall3's `aggregate3` with `allowFailure: true`. If one call reverts, the others still return successfully. Each result has its own `success` flag. Revert reasons are decoded when possible (custom errors, `Error(string)` pattern, or raw bytes).

### Cross-Chain Execution (Mixed Mode)

When mixed mode calls target different networks, calls are automatically grouped by network. Each network group is executed in parallel via `Promise.all`, and results are merged back in the original call order. This means you can batch reads across Ethereum, Polygon, and Arbitrum in a single node with minimal latency overhead.

### Batch Size

The `batchSize` parameter (default: 100, max: 500) controls how many calls are included in each Multicall3 RPC request. If you have 250 calls with a batch size of 100, the node sends 3 sequential RPC requests (100 + 100 + 50). Lower values reduce payload size and are useful when RPC providers have response size limits. Maximum total calls per execution is 5000.

### Result Structure

Return values are structured based on ABI output definitions:

- **Single unnamed output**: Returns the value directly (e.g., `"1000000000000000000"`)
- **Single named output**: Returns `{ outputName: value }` (e.g., `{ "balance": "1000000000000000000" }`)
- **Multiple outputs**: Returns an object with all named fields (e.g., `{ "reserve0": "...", "reserve1": "...", "blockTimestamp": "..." }`)
- **BigInt values**: Serialized as strings to preserve precision

---

## Example Workflows

### DEX Pool Liquidity Monitor (Uniform Mode)

Monitor a token's balance across multiple DEX pool contracts. One function (`balanceOf`), many addresses. Each arg set shows a labeled "account (address)" input.

```
Schedule (every 5 min)
  -> Batch Read Contract:
       inputMode: uniform
       network: ethereum
       contractAddress: 0x9f8F72aA9304c8B593d555F12eF6589cC3A579A2 (MKR)
       function: balanceOf(address)
       argsList:
         Call 1: account = 0xPool1
         Call 2: account = 0xPool2
         Call 3: account = 0xPool3
         ...
         Call 14: account = 0xPool14
  -> Aggregate:
       operation: sum
       inputMode: array
       arrayInput: {{@batch:Batch Read Contract.results}}
       fieldPath: result.balance
  -> Condition: {{@total:Aggregate.result}} < 1000000000000000000000
  -> Discord: "Low MKR liquidity: {{@total:Aggregate.result}} across {{@batch:Batch Read Contract.totalCalls}} pools"
```

### Registry Lookup (Argument Sets from a List)

Look up the address of every key a registry lists, without adding a row per key. A key added to the registry is picked up on the next run.

```
Schedule (every hour)
  -> Read Contract (node id: registry):
       network: ethereum
       contractAddress: 0xRegistry
       function: list()            (returns bytes32[])
  -> Batch Read Contract:
       inputMode: uniform
       network: ethereum
       callsFrom: args-list
       contractAddress: 0xRegistry
       function: getAddress(bytes32)
       argsFromList: {{@registry:Read Contract.result}}
```

If `list()` names its output (for example `keys`), the list is `{{@registry:Read Contract.result.keys}}`. `getAddress` takes one argument, so each key in the list is used as it is. `results[i]` is the address of the key at position `i` of the list.

### Multi-Contract Governance Dashboard (Mixed Mode)

Read different parameters from multiple governance contracts on the same chain.

```
Schedule (every hour)
  -> Batch Read Contract:
       inputMode: mixed
       calls: [
         { network: "ethereum", contractAddress: "0xGovA", abiFunction: "hat", args: [] },
         { network: "ethereum", contractAddress: "0xGovA", abiFunction: "approvals", args: ["0xSpell1"] },
         { network: "ethereum", contractAddress: "0xGovB", abiFunction: "proposalCount", args: [] },
         { network: "ethereum", contractAddress: "0xGovB", abiFunction: "state", args: [42] }
       ]
  -> Discord: "hat={{@batch.results[0].result}}, approvals={{@batch.results[1].result}}, proposals={{@batch.results[2].result}}"
```

### Cross-Chain Balance Check (Mixed Mode)

Check the same token's balance on multiple chains in a single node.

```
Schedule (every 15 min)
  -> Batch Read Contract:
       inputMode: mixed
       calls: [
         { network: "ethereum", contractAddress: "0xUSDC_ETH", abiFunction: "balanceOf", args: ["0xTreasury"], abi: "..." },
         { network: "polygon", contractAddress: "0xUSDC_POLY", abiFunction: "balanceOf", args: ["0xTreasury"], abi: "..." },
         { network: "arbitrum", contractAddress: "0xUSDC_ARB", abiFunction: "balanceOf", args: ["0xTreasury"], abi: "..." }
       ]
  -> Aggregate:
       operation: sum
       inputMode: array
       arrayInput: {{@batch:Batch Read Contract.results}}
       fieldPath: result
  -> Discord: "Total USDC across 3 chains: {{@total:Aggregate.result}}"
```

### Keeper Network Job Scanner (Uniform Mode)

Check which jobs are workable across a keeper network using a single batched read. Each arg set shows a labeled "keeper (address)" input.

```
Schedule (every block)
  -> Batch Read Contract:
       inputMode: uniform
       network: ethereum
       contractAddress: 0xKeeperRegistry
       function: workable(address)
       argsList:
         Call 1: keeper = 0xJob1
         Call 2: keeper = 0xJob2
         Call 3: keeper = 0xJob3
         Call 4: keeper = 0xJob4
  -> Condition: any result.success && result.result == true
  -> Write Contract: execute the workable job
```

### Uniswap V2 Pair Reserves (Address List)

Read reserves from multiple Uniswap V2 pairs. Every pair has the same `getReserves()` function, so set Calls From to a list of contract addresses: one call per pair, in the list's order. `getReserves()` takes no parameters, so Function Arguments stays empty. Returns `(reserve0, reserve1, blockTimestampLast)` per call.

```
Schedule (every 5 min)
  -> Batch Read Contract:
       inputMode: uniform
       network: ethereum
       callsFrom: address-list
       contractAddresses: ["0xPair1", "0xPair2", "0xPair3"]
       abiFetchAddress: 0xPair1   (only used to fetch the ABI)
       function: getReserves()
  -> Discord: "Pair reserves: {{@batch:Batch Read Contract.results}}"
```

### Multi-Param Function: Allowance Check (Uniform Mode)

Check token allowances for multiple owner/spender pairs. The `allowance(address,address)` function has two parameters, so each arg set shows labeled inputs for both "owner" and "spender".

```
Schedule (every hour)
  -> Batch Read Contract:
       inputMode: uniform
       network: ethereum
       contractAddress: 0xUSDC
       function: allowance(address,address)
       argsList:
         Call 1: owner = 0xTreasury, spender = 0xRouter
         Call 2: owner = 0xTreasury, spender = 0xBridge
         Call 3: owner = 0xVault,    spender = 0xRouter
  -> Condition: any result where result < threshold
  -> Discord: "Low allowance detected"
```

### Balances for a Dynamic Wallet List (Argument Sets)

Use a database query to get the current list of wallets, then batch-read their balances. The query returns the wallets as one JSON array, which becomes the Argument Sets list. `balanceOf` takes one argument, so each wallet address is used as it is.

```
Schedule (daily)
  -> Database Query: SELECT COALESCE(json_agg(address), '[]'::json) AS wallets FROM monitored_wallets
  -> Batch Read Contract:
       inputMode: uniform
       network: ethereum
       callsFrom: args-list
       contractAddress: 0xUSDC
       function: balanceOf(address)
       argsFromList: {{@db:Database Query.rows[0].wallets}}
  -> Aggregate:
       operation: sum
       inputMode: array
       arrayInput: {{@batch:Batch Read Contract.results}}
       fieldPath: result
  -> Discord: "Total USDC across {{@batch:Batch Read Contract.totalCalls}} wallets: {{@total:Aggregate.result}}"
```

A wallet added to the table is read on the next run, with no change to the workflow. An empty table gives an empty list, which fails the step; turn Fail workflow on error off to pass it on as a soft error instead.

### Partial Failure Detection

Handle calls where some succeed and some revert, such as checking allowances on contracts that may not implement the interface.

```
Schedule (every hour)
  -> Batch Read Contract:
       inputMode: mixed
       calls: [
         { network: "ethereum", contractAddress: "0xTokenA", abiFunction: "allowance", args: ["0xOwner", "0xSpender"], abi: "..." },
         { network: "ethereum", contractAddress: "0xTokenB", abiFunction: "allowance", args: ["0xOwner", "0xSpender"], abi: "..." },
         { network: "ethereum", contractAddress: "0xNonERC20", abiFunction: "allowance", args: ["0xOwner", "0xSpender"], abi: "..." }
       ]
  -> Condition: any result where success == false
  -> Discord: "Failed calls: {{failed results with error messages}}"
```

---

## Get Transaction

Fetch full transaction details by hash via `eth_getTransactionByHash`. Returns sender, recipient, value, calldata, nonce, gas, and block explorer links.

**Inputs:** Network, Transaction Hash

**Outputs:** `success`, `hash`, `from`, `to`, `value` (ETH), `input` (calldata), `nonce`, `gasLimit`, `blockNumber`, `transactionLink`, `fromLink`, `toLink`, `error`

**When to use:** Enrich event-triggered workflows with full transaction context, inspect pending transactions, feed transaction data into Decode Calldata or Assess Risk steps.

**Example workflow:**
```
Event (new transaction on monitored contract)
  -> Get Transaction: {{Trigger.transactionHash}}
  -> Decode Calldata: {{GetTransaction.input}}
  -> Assess Transaction Risk: calldata={{GetTransaction.input}}, value={{GetTransaction.value}}
  -> Condition: riskScore >= 51
  -> Discord: "HIGH RISK TX from {{GetTransaction.from}}: {{AssessRisk.reasoning}}"
```

---

## Get Transaction Receipt

Read a transaction's receipt on an EVM network via `eth_getTransactionReceipt`: whether it succeeded or reverted, the gas it used, the fee it paid, and every log it emitted, decoded where the event is known.

**Inputs:**
- Network, Transaction Hash (required). Both accept references, e.g. `{{Trigger.transactionHash}}`
- Contract ABIs (optional): a JSON array like `[{"address": "0x...", "abi": [...]}]` for contracts whose events you want decoded with your own ABI
- Look up unknown events (default on): decode the remaining logs with the block explorer ABI of the emitting contract, then with public event signatures. Turn it off to decode only with your ABIs and the built-in events
- Emitting Addresses (optional): keep only logs from these contracts
- Events (optional): keep only logs whose event name (e.g. `Transfer`) or topic0 hash is listed
- Max Logs (default 500, at most 2000)
- Fail workflow on error (default on)

**Outputs:** `success`, `status` (`success` or `reverted`), `hash`, `blockNumber`, `blockHash`, `transactionIndex`, `from`, `to`, `contractAddress` (for a deployment), `gasUsed`, `effectiveGasPrice` (wei), `fee` (wei), `logCount`, `truncated`, `logs`, `eventsByName`, `error`

Each entry in `logs` has `logIndex`, `address`, `topics`, `data` and `removed` exactly as the chain returned them, plus `decoded` (`eventName`, `signature`, `args`, or null when no source could decode it) and `decodingSource`.

**How logs are decoded.** Each log is tried against these sources in order, and `decodingSource` says which one matched:

| Source | `decodingSource` | Covers |
| ------ | ---------------- | ------ |
| Your ABI for the emitting contract | `user` | Anything you supply in Contract ABIs |
| Built-in events | `known` | ERC-20 and ERC-721 `Transfer` and `Approval`, `ApprovalForAll`, ERC-4626 `Deposit` and `Withdraw`, and Safe events such as `ExecutionSuccess`, `ExecutionFailure`, `AddedOwner` and `ChangedThreshold` |
| Block explorer ABI | `explorer` | Verified contracts, including proxies, on networks with an explorer. Up to 20 contracts per run |
| Public event signatures | `4byte` | Events registered on 4byte.directory. Parameter names are unknown, so args are named `arg0`, `arg1`, ... |

A log that no source decodes is still returned with its raw `topics` and `data`. An indexed `string`, `bytes` or array parameter is stored on chain only as a hash, so its arg holds that hash.

Decoded args use the same format as the Event trigger's `args`: whole numbers as decimal strings, booleans as booleans, addresses as checksummed strings, and structs as objects keyed by field name. A value reads the same whether it came from the trigger or from this step.

**Reverted transactions** do not fail the step. They return `status: "reverted"`, an empty `logs` list and `logCount` of 0, so a Condition can branch on `status`.

**Filters and the cap.** The filters are applied to every log in the receipt; `logCount` is how many matched. When more match than Max Logs, the first ones by log index are returned and `truncated` is true. A transaction with thousands of logs (a batch liquidation or an airdrop) is the usual reason to set a filter.

`eventsByName` maps each decoded event name to the log indexes it appears at, e.g. `{ "Transfer": [3, 5] }`, which makes conditions such as "this transaction emitted a Transfer" a simple lookup.

If the receipt is not available yet (some providers serve a log a moment before its receipt), the step retries briefly before reporting that it was not found.

### Read every log of the triggering transaction

An Event trigger hands the workflow the one log that matched. To check what else the same transaction did, add Get Transaction Receipt right after the trigger with Transaction Hash set to `{{Trigger.transactionHash}}` on the trigger's network.

```
Event (ExecutionSuccess on a Safe)
  -> Get Transaction Receipt: transactionHash={{Trigger.transactionHash}}, events=Transfer
  -> Condition: {{GetTransactionReceipt.logCount}} > 0
  -> Discord: "Safe transaction {{Trigger.transactionHash}} moved tokens in {{GetTransactionReceipt.logCount}} transfer(s)"
```

The same pattern answers questions such as which markets a vault reallocation touched (filter on the vault's event names), or whether an expected event is missing (check `eventsByName` for its name).

---

## Get Address Nonce

Read the transaction count (nonce) of any address on EVM chains via `eth_getTransactionCount`. Every run reads both the mined count and the pending count in one step, so a single node can tell when transactions from a wallet are waiting in the mempool and not being mined.

**Inputs:** Network, Address, Block Tag (`latest` or `pending`, defaults to `latest`)

**Outputs:** `success`, `nonce` (count at the selected block tag), `blockTag`, `address`, `latestNonce` (mined transactions), `pendingNonce` (mined plus mempool transactions), `pendingCount` (`pendingNonce` minus `latestNonce`, never negative), `error`

**When to use:** Watch a keeper or bot wallet for stuck transactions, confirm a submitted transaction was mined before sending the next one, or compare the nonce against your own records to spot transactions that were mined but did not have the expected effect.

**Example workflow:**
```
Schedule (every 5 min)
  -> Get Address Nonce (keeper wallet)
  -> Condition: pendingCount > 0
  -> Discord: "{{GetAddressNonce.pendingCount}} transaction(s) waiting from {{GetAddressNonce.address}}"
```

---

## Query Contract Events

Query historical smart contract events (logs) across a block range with automatic batching. Supports any EVM-compatible chain. The step internally batches queries in 2,000-block chunks to stay within RPC provider limits.

One node can watch a single event on one contract, several events across several contracts on the same network, or one event across a list of contracts that is only known at run time.

**Query modes:**

| Mode | Description | Best For |
| ---- | ----------- | -------- |
| Single event (default) | One contract, one event, optional indexed argument filter | Watching one event, such as `Transfer` on a token |
| Multiple events or contracts | A list of contract and event pairs on one network, each with its own ABI and optional filter, returned as one merged list | Watching a set of permission or emergency events across related contracts from one node |
| One event, many contracts | One event and one ABI on a list of contract addresses, usually from an earlier node | Watching the same event on every contract in a list that changes between runs |

**Inputs:**
- Query Mode (default: Single event)
- Network (required) -- an EVM network. A Solana network fails the step, and stops the run even with Fail workflow on error off
- Contract Address (required)
- Contract ABI (required, auto-fetched from block explorer)
- Event Name (required, selected from ABI)
- Filter by Indexed Arguments (optional) -- a value for any indexed parameter of the event. Omit a parameter to match any value for it; a parameter given an empty value fails the step. One value per parameter: `eth_getLogs` also accepts a list of alternatives per topic, but that OR form is not supported here
- Events (required in Multiple mode): up to 20 entries, each with its own Contract Address, Contract ABI (auto-fetched from block explorer), Event and optional Filter by Indexed Arguments. In Multiple mode these replace the single Contract Address, Contract ABI, Event Name and filter fields above.
- Contract Addresses (required in One event, many contracts mode): a JSON array of addresses, or a reference to an array from an earlier node such as `{{@filter:Filter Array.values}}`. Up to 5,000 addresses. Contract ABI, Event Name and Filter by Indexed Arguments apply to every address in the list, and Contract Address is not used
- Fetch ABI From (optional, One event, many contracts mode): one contract with the same ABI, used only to fetch the ABI; it is not queried unless it is in the list. Alternatively tick Use manual ABI and paste the ABI
- Block Lookback -- number of blocks to scan back from To Block (default: 6500, ~1 day on Ethereum). Ignored if From Block is set
- From Block -- explicit start block (overrides Block Lookback)
- To Block -- end block number (default: latest)

**Outputs:** `success`, `events` (array of decoded event objects with `blockNumber`, `transactionHash`, `logIndex`, `args`), `fromBlock`, `toBlock`, `eventCount`, `error`

In Multiple and One event, many contracts modes each event also carries `contractAddress` and `eventName`, and `events` is one list ordered by block number, then log index, across every entry.

**How it works:**

1. Resolves the block range from inputs (either explicit From/To or lookback from latest)
2. Compiles any indexed argument filter into log topics, failing the step on a filter that could never match
3. Splits the range into 2,000-block batches to avoid RPC provider limits
4. Queries each batch via `eth_getLogs` and decodes events using the ABI
5. Concatenates all results and returns the full event list

**Filtering by indexed arguments**

The filter is applied by the RPC node, not after the fact, so a narrow filter changes what the query costs rather than only what it returns. On a busy contract that can be the difference between a query that completes and one that times out or hits the provider's response limit.

Only indexed parameters can be filtered. Whether a parameter is indexed is fixed by the contract, so the configuration panel lists the ones available and disables the rest.

Two limits are worth knowing before you rely on it:

- An indexed `string` or `bytes` is stored as a hash of its contents rather than the contents. Filtering one matches the whole value exactly; there is no partial or prefix matching, and the original value cannot be read back out of the log.
- An indexed array or tuple cannot be filtered at all, for the same reason: its topic is a hash of the encoded contents. Those parameters are shown but disabled, and filtering them in a later node is the way to do it.

A filter naming a parameter that is not indexed, or a value that does not fit its type, fails the step before any query runs rather than scanning the range and returning nothing.

**Querying one event on a list of contracts**

Set Query Mode to One event, many contracts and set Contract Addresses to the list. The list is checked before any query runs, and the step fails when it is blank, is a single value or text rather than a JSON array, has more than 5,000 entries, is larger than 1 MB, or has an entry that is not a valid address (the message names the entry, counted from 1; an address is 0x and 40 hex characters, and one in mixed case must have a valid checksum). Contract Addresses is checked the same way as in Batch Read Contract. These failures stop the run even with Fail workflow on error off. An empty list, `[]`, fails the step like any other query error: with Fail workflow on error off the run continues, and the node's `events` is null with `error` set, so an empty list is never mistaken for a range with no events. A list typed into the field is checked when the workflow is saved, except for checksums, which are checked when the step runs. An address listed more than once is queried once, so no event is returned twice. The addresses are queried in groups over one shared block range, and a latest To Block ends 5 blocks behind the latest block as in Multiple mode.

**Querying multiple events or contracts**

Set Query Mode to Multiple events or contracts and add one entry per contract and event pair. Each entry has its own contract address, ABI and event, and can carry its own indexed argument filter. Every entry runs on the node's network over one shared block range, so `fromBlock`, `toBlock` and `eventCount` describe the whole node.

The node makes as few `eth_getLogs` calls as the entries allow:

- Entries without a filter on the same contract share one call, and contracts watching the same set of events share one call through a list of addresses.
- An entry with a filter gets a call of its own, because its filter narrows topics that the other entries leave open.

Watching ten event types across three related contracts without filters takes at most three calls per 2,000-block batch, not one per contract and event pair. A log that two entries both match, such as a `Transfer` filtered on `from` in one entry and on `to` in another, is returned once.

Every entry is checked before any query runs. An invalid address, an ABI that does not parse, an event missing from its ABI, or a filter that could never match fails the step with a message naming the entry, for example `Event 3 (RoleGranted): ...`. One node holds at most 20 entries.

When To Block is empty or `latest`, a Multiple query ends 5 blocks behind the latest block. The calls for different entries can reach different nodes behind the same RPC provider, and a fixed end block lets every call cover exactly the same range. Block Lookback counts back from that end block, so a schedule whose lookback matches its interval still covers every block, and the most recent blocks are picked up on the next run.

**When to use:** Index historical events, monitor contract activity over time, aggregate on-chain data for analytics, trigger downstream actions based on past events, and watch one address, pool or token ID on a contract busy enough that an unfiltered scan is impractical. Use Multiple mode to watch a set of related events across several contracts from one node instead of one node per contract and event.

**Example workflow -- DEX Swap Monitor:**
```
Schedule (every hour)
  -> Query Contract Events: Uniswap Router, event "Swap", Block Lookback 300
  -> Condition: eventCount > 0
  -> Discord: "{{QueryEvents.eventCount}} swaps in the last hour"
```

**Example workflow -- Governance Vote Tracker:**
```
Schedule (daily)
  -> Query Contract Events: Governor contract, event "VoteCast", Block Lookback 7200
  -> SendGrid: "{{QueryEvents.eventCount}} votes cast today"
```

**Example workflow -- Treasury Deposit Watch:**
```
Schedule (every 15 minutes)
  -> Query Contract Events: USDC, event "Transfer", to = treasury address, Block Lookback 75
  -> Condition: eventCount > 0
  -> Discord: "{{QueryEvents.eventCount}} incoming transfers"
```
Without the `to` filter this query fetches every USDC transfer in the window and the node is doing the filtering; with it, the RPC returns only the treasury's.

**Example workflow (Protocol Emergency Watch):**
```
Schedule (every 15 minutes)
  -> Query Contract Events: Multiple events or contracts, Block Lookback 75
       Vault: "Paused", "Unpaused", "RoleGranted", "RoleRevoked"
       Price oracle: "Paused", "Unpaused"
       Governance token: "OwnershipTransferred"
  -> Condition: eventCount > 0
  -> Discord: "{{QueryEvents.eventCount}} admin events across the protocol"
```
One node replaces seven, and downstream nodes read one list in which each event names its contract and event.

---

## Query Transaction History

Query historical transactions sent to a contract address, filtered by function call and optionally by argument values. Uses block explorer APIs (Etherscan/Blockscout) to find transactions, then decodes their calldata using the provided ABI. Useful when the target contract does not emit events for certain function calls.

**Inputs:**

| Input | Required | Description |
|-------|----------|-------------|
| Network | Yes | EVM chain to query |
| Contract Address | Yes | Target contract address |
| ABI | Yes | Contract ABI (auto-fetched from block explorer) |
| Function | Yes | Function name to filter by (selected from ABI) |
| Function Arguments | No | Argument values to match. Empty args act as wildcards -- leave all empty to return all calls to the selected function |
| Block Lookback | No | Number of blocks to scan back from To Block (default: 6500). Ignored if From Block is set |
| From Block | No | Explicit start block (overrides Block Lookback) |
| To Block | No | End block number (default: latest) |

**Outputs:** `success`, `transactions` (array of decoded transaction objects), `fromBlock`, `toBlock`, `totalFetched`, `matchCount`, `contractAddressLink`, `error`

Each transaction in the `transactions` array contains:
- `hash` -- transaction hash
- `from` -- sender address
- `to` -- contract address
- `value` -- ETH value sent
- `blockNumber` -- block number
- `timestamp` -- block timestamp
- `functionName` -- decoded function name
- `functionSignature` -- full function signature
- `args` -- decoded named arguments as key-value pairs
- `transactionLink` -- block explorer link

**How it works:**

1. Resolves the block range from inputs (either explicit From/To or lookback from latest)
2. Fetches all transactions to the contract via block explorer API (Etherscan `txlist` or Blockscout equivalent)
3. Decodes each transaction's calldata using the provided ABI
4. Filters to only transactions calling the selected function
5. If argument values are provided, matches decoded args against filter values (case-insensitive, empty = wildcard)

**When to use:** Query on-chain activity for contracts that don't emit events for certain operations, audit historical function calls, monitor specific contract interactions over a block range.

**Example workflow -- Monitor specific function calls:**
```
Schedule (every hour)
  -> Query Transaction History: contract 0xVault, function "deposit", Block Lookback 300
  -> Condition: matchCount > 0
  -> Discord: "{{QueryTx.matchCount}} deposits in the last hour"
```

**Example workflow -- Filter by argument value:**
```
Schedule (every 15 min)
  -> Query Transaction History: contract 0xEngine, function "lock", args: ["", "0xSpecificUrn"]
  -> Condition: matchCount > 0
  -> SendGrid: "{{QueryTx.matchCount}} lock() calls to urn 0xSpecificUrn"
```

---

## Write Contract

Execute state-changing functions on smart contracts using your Turnkey wallet. Requires a connected wallet.

**Inputs:** Network, Send as (only on networks with a private relay or block builders; see [Send as](#send-as)), the bundle settings Target blocks, Builders, Tip increase per block, Not before, Send ahead and If not included (only with Send as Bundle or Bundle and public; see [Send as Bundle](#send-as-bundle)), Contract Address, ABI (auto-fetched), Function, Function Arguments, Fail workflow on error (optional, on by default), Gas Limit, Priority Fee, Max Fee, Sponsor gas, Simulate at and Next block timestamp offset (optional, in Advanced section; Sponsor gas only on networks gas sponsorship covers; Simulate at is hidden with Send as Bundle or Bundle and public)

**Outputs:** `success`, `transactionHash`, `transactionLink`, `gasUsed` (total gas cost in wei), `result`, `route`, `included`, `error`, `simulation` (only when Simulate at is Next block), `broadcast` (when and how the transaction was sent; see [Broadcast](#broadcast))

- `route`: how KeeperHub routed the send. `public` is the public mempool, through your RPC or the chain's default RPC. `private-relay` means the private relay chosen in [Send as](#send-as) accepted it. `sponsored` is a gas-sponsored send. On Write Contract sent as a bundle it is `bundle`, `bundle-and-public`, `skipped-in-flight` or `waiting` (see [Bundle outputs](#bundle-outputs)). Through a Safe, it is the route of the transaction your wallet sent to the Safe. More values may be added.
- `included`: `true` when the transaction was seen in a block (one confirmation, not final). It may have reverted, so check `error` too. `false` when it was sent but is not in a block, and on a bundle step skipped in flight or waiting.

Both fields are absent when nothing was sent (except a bundle step skipped in flight or waiting), and when only the private relay was tried and it never confirmed taking the transaction (the step then fails with the transaction hash, as it may still land). So `included` absent with `error` set and no `transactionHash` means KeeperHub found no sign the transaction was sent. Every EVM write action reports them (Write Contract, Batch Write Contract, Transfer Native Token, Transfer ERC20 Token, Approve ERC20 Token and protocol writes); a Solana transfer does not.

### Bundle outputs

Write Contract has more outputs that are only set on a step sent as a bundle to block builders (see [Send as Bundle](#send-as-bundle)).

- `route` is `bundle` when the bundle was sent, and `bundle-and-public` for Send as Bundle and public (whichever copy landed). It is `skipped-in-flight` when the step sent nothing because an earlier bundle from the same workflow could still land; then `included` is `false` and `inFlightUntilBlock` is the block after which that earlier bundle can no longer land (absent when it waits behind a public copy, which has no such block; `inFlightHash` then names that copy). It is `waiting` when the step sent nothing because its Not before time is still too far ahead, or Max Fee held back the targets ahead (see [Send ahead with Not before](#send-ahead-with-not-before)); then `included` is `false`. It is `waiting` with `paused: true` too when KeeperHub has paused bundle sends (see Limits in [Send as Bundle](#send-as-bundle)). Branch on `route` to tell a skip from a miss.
- `notBefore`, `firstAllowedBlock`, `latestBlock`, `sendAheadBlocks`: only with Not before set. `notBefore` is the time the step used, in unix seconds; `firstAllowedBlock` the first block number that cannot have an earlier timestamp; `latestBlock` the latest block KeeperHub read when it decided to wait or planned the targets; `sendAheadBlocks` the Send ahead setting used.
- `includedBlock`: the block the transaction was included in.
- `notIncludedReason`: why the bundle did not land in any of its blocks. With it, `success` is `true`, `included` is `false`, there is no `transactionHash`, and the run ends Not landed. No gas is paid unless it lands.
  - `not-picked`: no builder included it, though the call would still succeed (for example the tip was too low).
  - `no-longer-needed`: the call would now revert, or would run out of gas at its signed gas limit (raise Gas Limit if it should still run), or (Bundle and public, or the fallback) its signed gas limit is above the network's limit for one transaction (lower Gas Limit or leave it empty), so no builder could include it.
  - `not-checked`: KeeperHub could not tell whether it landed (the network could not be read in time, the chain did not move past the first miss before the window ended, the step ran again after sending its bundle, or another transaction not mined yet holds its nonce). Only this value may still land, and only with the first three causes; with `not-picked` or `no-longer-needed` the miss is decided, though their signed transactions stay valid until the nonce is used, so in rare cases they are still mined (which is why their value stays held, below).
  - A bundle that could not be checked can still land within about a day; then the run changes to Success, or to Failed if the call reverted. The step's output is not updated. The value its call sends counts toward the organization's daily spending cap for that UTC day, even if it never lands.
  - With `not-picked` or `no-longer-needed`, and when the step fails because no block builder accepted the bundle (each builder still read it), the value its call sends keeps counting toward the daily spending cap while its signed transactions can still be mined: until another transaction from the wallet on that network uses their nonce, or the UTC day ends, whichever comes first. The same holds when the run stopped after sending its bundle; when KeeperHub resumes that same run's step (for example after a restart), it is not charged a second time. Bundles sent at the same nonce (a workflow that misses again and again) count once, as the largest, since only one of them can be mined; once one is mined, only the step that sent it counts, even within one For Each. A retry at the cap edge, such as the next run's bundle at that same nonce, is refused until the earlier bundle's nonce is used or the day ends, because its value is reserved before it joins that nonce. A send refused by the cap meanwhile names the amount held, the wallet and the network; any transaction from that wallet on that network frees it (for example a Normal transaction with no value, sent once the bundle step has finished). If a bundle lands late, its value is counted once. When the step fails because another transaction used the bundle's nonce, its value stops counting, since that nonce is used.
- `targetBlocks`: the blocks the bundle was sent for, in order.
- `targetTipsGwei`: the maximum priority fee (tip) in gwei for each target block. The tip paid can be lower when the base fee leaves less room under the fee cap.
- `builders`: one entry per block builder, `{ name, accepted, error? }`. `accepted` is `true` when the builder took the bundle for any target, `false` when it refused every one, `null` when its answer was unclear: a redirect (never followed), or an HTTP error with no JSON-RPC error in it, such as a page from a CDN or firewall in front of the builder. Either way the host read the bundle, so it may still send it. A builder that answers that it is rate limiting (HTTP 429, JSON-RPC code -32005, or an error such as "too many requests") is `null` too, with `error` `rate limited`. A rate-limited builder may still have forwarded the bundle, so the step keeps the nonce and watches the target blocks as for any unclear answer; it ends at once as "no builder accepted" (the nonce is released) only when every builder refused it or was not sent it. A builder KeeperHub skipped because its own request rate to that builder was used up is `false`, with `error` `not sent: over the request rate for this builder` (nothing was sent to it). `error` is the builder's answer, shortened, or a KeeperHub note when there was no usable answer (no answer in time, unreadable answer, redirect not followed, ...).
- `bundleTargetsSkipped`: blocks no transaction was sent for, `{ block, reason }`, where `reason` is `simulation-failed`, `target-passed` or `max-fee-below-projected-base-fee`.
- `publicCopy`: the transaction sent to the public mempool (Bundle and public, or the fallback), `{ hash, sentAtBlock?, accepted, error? }`. `sentAtBlock` is the latest block when it was sent, absent when it was not sent. `accepted` is `true` when an RPC took it, `null` when no answer was clear (it may be in a mempool), `false` when it was not sent, with `error` one of: `this step sends through a private relay`, `first allowed block not reached in the window`, `no longer needed`, `it could not be recorded, so it was not sent`, `no public RPC could be reached or every RPC rejected it`, `another transaction holds this nonce`, or `the signed gas limit is above the network's limit for one transaction` (it could never be mined, so it is not sent; lower Gas Limit or leave it empty). When the network's RPC rejected it outright (too little balance, gas too low, a gas limit above the network's limit for one transaction, or an invalid sender), `accepted` is `false` with the `no public RPC could be reached or every RPC rejected it` error; an unclear answer (no answer in time, or an error that does not say whether it was taken) leaves `accepted` `null`, and the run waits as for a pending copy. The step landed through the public copy when `transactionHash` equals `publicCopy.hash`; otherwise a builder included one of its bundles.
- `pending`: `true` when a public copy was sent and is not mined yet. See [Bundle and public](#bundle-and-public).
- `inFlightHash`: on a step skipped in flight, the hash of the earlier run's public copy it waited behind.
- `fallbackSent`, `fallbackNotSentReason`: only with If not included set to Send publicly if still needed. See [If not included](#if-not-included).

Before anything is signed, a bundle step fails (nothing sent, nothing paid) when the wallet cannot hold Gas Limit x the fee cap it signs plus the value (that cap is raised to cover the most the last target block's base fee can reach plus its tip, up to Max Fee, or with Max Fee empty up to 10,000 gwei; at 5 blocks and 100% the last tip is 16 times the first; see Tip increase per block in [Send as Bundle](#send-as-bundle)), when an earlier transaction from the wallet is still waiting to be mined, when the priority fee is 0, when preparing the bundle took more than 40 seconds (a slow RPC or signer, including every read made while the step holds the wallet), when the organization has sent its hourly number of bundles (see Limits in [Send as Bundle](#send-as-bundle)), or when the run has too little time left before its time limit (see Run time limit in [Send as Bundle](#send-as-bundle)). A bundle step cannot run inside a For Each that is itself inside another For Each yet; a single For Each works.

A wallet sends one bundle at a time on each network. A bundle step holds its wallet on that network until its outcome is decided, at most about three minutes. Other KeeperHub sends from that wallet on that network (any workflow, or the API) wait for it instead of failing, and are served in the order they started waiting. While a bundle step holds the wallet, at most <N> runs or writes (3 by default; a self-hosted operator can change it) can wait for it on that network, and at most 1 run per workflow (writes through the API never count as a workflow's run). The next run or write fails at once, before anything is signed or sent, with "Wallet is busy: <wallet> already has <N> runs or writes waiting to send on chain <chainId> while a bundle step holds it, so nothing was sent. A wallet sends one transaction at a time, a bundle step holds it until its bundle lands or its blocks pass, and at most one run of each workflow waits behind it. Send less often from this wallet, or spread the writes over more wallets; for a Block trigger, turn on "Skip if the previous run is still running"." Another run of a workflow that already has one waiting fails the same way, with "Wallet is busy: a run of this workflow already waits to send from <wallet> on chain <chainId> while a bundle step holds it, so nothing was sent." followed by the same advice. When <N> is 0, no run or write may wait: it fails with "Wallet is busy: no run or write may wait to send from <wallet> on chain <chainId> while a bundle step holds it, so nothing was sent." and the same advice without "and at most one run of each workflow waits behind it". Behind a normal send there is no such limit: a send waits its turn, up to 120 seconds. Behind a bundle step a queued run waits up to the longest hold of each bundle step ahead of it (about three minutes each), and up to 120 seconds for each normal send ahead of it, so <N> queued runs can all send after full-window bundles; a bundle step's own run time limit still applies. A run that waited that long fails with "Wallet is saturated". A transaction sent from the wallet outside KeeperHub does not wait: if it uses the bundle's nonce, the step fails, because the bundle can no longer be included. The step fails only once KeeperHub finds that transaction on chain; until then it reports `not-checked`.

When a run is retried after a crash, a step that already sent its bundle never signs a second one: it reports the landed transaction, the miss it already decided, or `not-checked`, before the step's other checks (only its ABI, arguments and network are read first), whatever changed since: bundles turned off for the organization, its builders or settings, KeeperHub's bundle setup, the stablecoin limits, its Web3 Connection, or the network's RPC (without an RPC it returns the miss it decided, or `not-checked`); a failed Web3 Connection read does not stop it either. It takes the wallet from the bundle it recorded; only when another run has since reused that nonce does it read the wallet, and if that read fails, nothing is signed again. A step never signs again even when KeeperHub lost track of its bundle (for example after a restart): it reports `not-checked`. KeeperHub keeps looking for that bundle on chain for about a day; if it is mined, the run changes to Success (or Failed if the call reverted), else it stays Not landed. Once its blocks have passed, such a bundle does not hold back later runs, and while its nonce is unused a later bundle from the wallet takes that same nonce, so only one of them can be mined. Before running the workflow again by hand, check on chain whether the call already ran. Not landed runs do not count as failures, so they never alert as failed runs; a workflow whose bundles keep missing gets its own alert (see [Failure Alerts API](/api/failure-alerts)).

If the action's config sets `strict: false` (see [Chains API](/api/chains)), a relay that refuses the transaction makes it go out publicly, and `route` is `public`. A transaction the relay accepted and later dropped is not sent again publicly.

A write that was sent but has no receipt within the wait (up to 10 minutes) fails the run whatever `Fail workflow on error` says: it may still be mined, so do not send it again on this alone. Its node output shows `included: false`; use workflow failure alerts (see [Failure Alerts API](/api/failure-alerts)) to hear about it. A next step only sees `included: false` when another transaction with the same nonce replaced it and `Fail workflow on error` is off.

A Condition that compares an absent field fails the run. Put `exists` on the field as the first clause of an AND group, then compare with **equals** against the value you expect, for example `route` equals `public` or `included` equals `false`. Avoid **not equals** on `route`: values added later would match it. See [Runtime resolution](/workflows/templating#runtime-resolution).

**When to use:** Execute DeFi operations (harvest, compound, rebalance), respond to on-chain events, automate protocol maintenance.

**Note:** The `gasUsed` output represents the total transaction cost in wei (gas units × effective gas price), not just the number of gas units consumed.

### Send as

**Send as**, right under Network, picks how the transaction goes out. It is listed only on networks that offer more than a normal send, such as Ethereum with its private relay.

| Send as | What it does |
|---------|--------------|
| Normal transaction (default) | Sent to the public mempool. Can be sponsored. A reverted send still pays gas. |
| Private relay (Flashbots Protect) | Hidden from the public mempool until it lands and not included if it would revert, so a failed send costs no gas. Builders include it when they choose; there is no target block. Never sponsored. |
| Bundle to block builders | Write Contract only. Sent only to the builders on the list, for the next 1 to 5 blocks. Builders that follow the bundle rules never include it if it would revert, so a send that fails or misses those blocks costs no gas, unless its signed transaction is mined later, or If not included sends it publicly (a public copy that reverts is paid for). Each builder sees the calldata (see [What builders can do](#what-builders-can-do)). Never sponsored. See [Send as Bundle](#send-as-bundle). |
| Bundle and public | Write Contract only. Sent to the block builders and to the public mempool too, from the first target block (or Not before, when set), so it can also land in a block no listed builder builds. Only one copy can be mined (one nonce). If the public copy is mined and reverts, your wallet pays its gas. Never sponsored. See [Bundle and public](#bundle-and-public). |

The same field is on Transfer Native Token, Transfer ERC20 Token, Approve ERC20 Token and every protocol action that writes. Batch Write Contract does not offer Private relay yet: its per-call check needs `eth_call`, which Flashbots Protect refuses. A Batch Write Contract step saved with the old "(Flashbots)" network keeps that setting and runs as it did before Send as: on a network with a private relay it sends through the relay, and its per-call `eth_call` check goes there too. On a relay that refuses `eth_call`, such as Flashbots Protect, every run fails before anything is sent, unless the action's config sets `strict: false` and Simulate at is Latest: the check is then retried on the network's regular RPC (which sees your calldata), and the transaction itself still goes through the relay. At Next block the relay's refusal is never retried elsewhere, so the step fails before sending, `strict: false` included. The editor shows a warning with a one-click switch to Normal transaction (on a templated network it warns that the step fails on a network whose relay refuses `eth_call`); with `strict: false` at Latest it shows a note that the check runs on the regular RPC instead. On a network without a relay it sends publicly, as it always did. On a network with a relay, when Simulate at or `strict` comes from a template, the editor warns instead of showing that note: the step fails before sending if the template resolves to Next block, or `strict` to anything but `false`. To keep such calls private, split them into Write Contract steps. Switching a step from Write Contract to Batch Write Contract sets Send as back to Normal transaction, and the editor says so under Network.

What Flashbots Protect does with a private relay send: it is not sent to the public mempool, so it cannot be front-run or sandwiched from there. Protect shares limited hints (such as the contract, function and event logs) with searchers, who can back-run it, and refunds from that go to your wallet. A transaction not included within about 25 blocks is dropped.

- **Sponsor gas:** only a normal send can be sponsored. Picking Private relay, Bundle or Bundle and public turns Sponsor gas off, and turning Sponsor gas back on sets Send as to Normal transaction. The editor says so each time, with an Undo.
- **Changing network:** a network without the chosen route sets Send as back to Normal transaction. The editor says so, with an Undo that brings back the network and Send as. An old "(Flashbots)" step keeps its setting: it uses the relay wherever the network has one.
- **On the canvas:** a write node sent through the private relay shows a PRIVATE badge, one sent as a bundle a BUNDLE badge, and one sent as Bundle and public a BUNDLE + PUBLIC badge; Normal sends show none. A step that Send as can stop before sending (an old Batch Write Contract on a network with a relay, unless `strict: false` with Simulate at Latest, both set literally, which shows PRIVATE (a templated `strict` or Simulate at does not); Private relay chosen on a network without one, a `sendMode` KeeperHub does not know, or Bundle or Bundle and public on a network without builders that take bundles, in an organization where bundles are not turned on, through a Safe or on a step other than Write Contract) shows a warning marker instead; open it for the one-click switch to Normal transaction. An old "(Flashbots)" step on a network without a relay sends publicly and shows neither.
- **Pre-send check:** Flashbots Protect does not allow `eth_call`, so with Simulate at set to Latest the revert check runs as `eth_estimateGas` on the relay, with your Gas Limit as its gas when one is set, all at one block. The editor's gas estimate under Gas Limit also runs on the relay. Nothing is sent to a public RPC for the check, unless the action's config sets `strict: false` (see below).
- **No relay, no send:** a step set to Private relay whose network has no relay at run time (for example a network set by a template, including one that resolves to Solana) fails before anything is sent (with `strict: false` it sends publicly instead; see below). The editor shows a warning on such a step, with a one-click switch to Normal transaction. A relay that serves another network is refused too, `strict: false` included.
- **Waiting for it to land:** the step waits up to 10 minutes for the transaction to be included, longer than Protect keeps it. If no receipt is found by then, the step fails with the transaction hash, and the run is held as unconfirmed until the transaction is found on chain or treated as dropped. This fails the run even with Fail workflow on error off, so the next steps do not run on an unknown outcome.
- **Token lookups:** Transfer ERC20 Token and Approve ERC20 Token read the token's decimals, symbol and your balance with `eth_call`, so through the private relay those reads go to the network's regular RPC. The trace of the mined transaction is read there too. The transaction, its check and its send stay on the relay.
- **`strict: false`** (API only): when a call to the relay fails for a reason other than a revert (the relay is down, or refuses a method), that call is retried on the network's regular RPC, calldata included, so the send itself can then go to the public mempool; the next call tries the relay again. A step on a network without a relay then sends publicly (its `route` output is `public`). A revert is never retried elsewhere, and neither is a next-block simulation the relay refuses (see [Simulate at the next block](#simulate-at-the-next-block)): that fails the step.
- **Earlier workflows:** a step saved with the old "Ethereum (Flashbots)" network entry opens as Ethereum with Send as set to Private relay, and sends exactly as before; Sponsor gas shows as off, since a private relay send is never sponsored. The editor tells you once per step in each browser; the saved config is not changed. If that step's network has no relay (it was moved by a template, or the network lost its relay), it sends to the public mempool as it always did, unsponsored (its `route` output is `public`); the editor says so, with a one-click switch to Normal transaction (which can then be sponsored). The same holds for a config whose `usePrivateMempool` holds any other truthy value (such as the text "false" or `1`): Private relay on a network with a relay, the public mempool elsewhere. `0`, an empty text and `null` read as Normal transaction.

Through the API, Send as is the `sendMode` key (see [Direct-API field names](#direct-api-field-names)).

### Send as Bundle

**Send as: Bundle to block builders** sends a Write Contract call straight to the network's block builders with `eth_sendBundle`, for each of the next few blocks, instead of to the public mempool. It is offered only on Write Contract, on networks with block builders (today Ethereum; `GET /api/chains` lists them as `bundleBuilders`), and only for organizations where bundles are turned on (`bundleSendEnabled` in `GET /api/features`; they are being turned on gradually).

**When to use it:** for calls that race other senders for the same block, such as a keeper job that anyone can run once it unlocks, or a call that only pays off if it lands before someone else's. A builder that follows the bundle rules never includes a transaction that would revert, so a losing or failed send costs nothing, unless a missed bundle's signed transaction is mined later (see below). Builders are trusted with your signed transactions: see [What builders can do](#what-builders-can-do). For a call that only has to land eventually, Normal transaction or Private relay is simpler: they do not hold your wallet while waiting.

**Settings** (in a box under Send as, for Bundle and for Bundle and public):

| Setting | API `config` field | What it does |
|---------|--------------------|--------------|
| Target blocks | `bundleBlocks` | How many blocks to try, starting with the next one: a whole number from 1 to 5, default 3. One transaction is signed for each block, all at the same nonce, so at most one can land. Each block adds about 12 seconds while the wallet waits for the outcome. |
| Builders | `bundleBuilders` | Which of the network's builders get the bundle, as a list of names. Left out, or an empty list `[]` (the default), every builder gets it, including builders added later; in the editor, untick All builders to pick some, at least one. A name the network does not list is refused at save; if the network later stops listing a picked builder, runs send to the ones it still lists and fail only when none are left. A bundle can land only in blocks built by a builder that got it; unticking a builder gives up its blocks, unless another ticked name reaches the same builder. For the best chance of inclusion, keep All builders. Untick a builder only for a reason of your own, and check the share you give up (see Builder shares below). |
| Not before | `notBefore` | Optional. Builders that follow the bundle rules never include it in a block before this time (when timing matters, check `block.timestamp` in the contract too; see [What builders can do](#what-builders-can-do)): unix seconds, such as `1796126400`, or an ISO 8601 date with a time zone, such as `2026-12-01T12:00:00Z`. Can be a template, read when the run starts (a number, its text, such as a `uint256` from Read Contract, or such a date). Empty: the step sends for the next blocks. See [Send ahead with Not before](#send-ahead-with-not-before). |
| Send ahead (blocks) | `sendAheadBlocks` | Only with Not before set: how many blocks before the first allowed block the step may already send, so the builders hold the bundle when that block starts. A whole number from 0 to 3, default 0, no templates. Send ahead + Target blocks can be at most 5. 0 sends nothing until the first allowed block is the next block; above 0, builders hold valid signed transactions that many blocks earlier (see [What builders can do](#what-builders-can-do)). |
| Tip increase per block (%) | `bundleTipIncreasePercent` | How much higher the tip is for each later block, compounded: a whole number from 0 to 100, default 0. The first block's tip is Priority Fee in Advanced (or the network's default). A later block's tip stops at the network's tip limit (the highest tip KeeperHub picks there, 500 gwei on Ethereum unless configured; `GET /api/chains` lists it as `tipLimitGwei`; a higher Priority Fee you set is kept, and later tips do not rise above it). The step raises its fee cap to the room for the base fee (the estimate's, or the most the last target block's base fee can reach, if higher) plus the highest tip, but never above Max Fee, or with Max Fee empty above 10,000 gwei (the most Max Fee can be set to). Every tip is paid in full while the base fee stays within the fee cap's room; with Max Fee set, a tip is paid only up to what it leaves above the base fee. The wallet must hold Gas Limit x that cap plus the value: with Max Fee empty, 5 blocks at 100% raise the last tip to 16x the first. Raise it, or Priority Fee (and Max Fee, if set), when bundles keep missing because a higher bid won. |
| If not included | `bundleFallback` | Bundle only: Stop (`stop`, the default) or Send publicly if still needed (`public`). Shown only with Send as Bundle; Bundle and public accepts and ignores it. With Send publicly, the editor notes that the public copy is visible in the mempool and, once mined, pays gas even if it reverts. See [If not included](#if-not-included). |

**Builder shares:** the editor shows each builder's share of blocks beside its name and sorts the builders by it, largest first (`bundleBuilderShares` in `GET /api/chains`). The sample is about 600 blocks: every 12th block of the 24 hours (7,200 blocks) up to the last finalized block when the job ran (about 03:17 UTC). The rest are blocks that validators built themselves, blocks from other builders, and blocks that could not be matched to a listed builder. A builder recognised only by the name it writes into its blocks (today BTCS, which has no fee recipient of its own) gets no share and shows as not measured, since any builder can write that name. Flashbots and beaverbuild forward bundles into BuilderNet, so they share its figure: BuilderNet's row shows it and their rows read "via BuilderNet" (if BuilderNet is not listed, the first of them shows it and the other reads "via" and its name). BuilderNet's blocks stay reachable while any of the three is ticked. Under the picker, the editor shows the date (UTC) the shares were measured, marks them as possibly out of date after 2 days and hides them after 30 days. The share is for information only: it is not a chance of inclusion and does not change which builders get the bundle.

Gas Limit in Advanced caps the simulation run for each target block; when it is set, no gas estimate is made.

**How a bundle step runs:**

1. Each target block is checked on its own, as if that block had arrived (this replaces Simulate at, which is hidden and ignored with Bundle). A block whose check fails, that has already passed, or whose base fee could rise above the fee cap gets no transaction (`bundleTargetsSkipped`). If the check fails for every block, the step fails with the revert message and nothing is sent. On a block trigger, the step first waits (about two seconds at most) for the RPC to reach the block that triggered the run, so every target block comes after it; an RPC that does not reach it in time fails the step before anything is sent.
2. One transaction per remaining block is signed at the wallet's next nonce, and the bundle for each block goes to every chosen builder.
3. The step watches the chain until the last target block has passed. If one of the transactions is included, the step succeeds with its `transactionHash`, `includedBlock` and the usual outputs, and the run ends Success (or Failed if the call reverted on chain).
4. If none is included, the step still succeeds, with `included: false`, a `notIncludedReason` and no `transactionHash`, so later steps run and can branch on `included`. The run ends **Not landed**. No gas is paid, unless a transaction of the bundle is mined later (see below).

`notIncludedReason` is one of:

- `not-picked`: no builder included it, though the call would still succeed. A higher tip may help, or the blocks went to builders not on the list.
- `no-longer-needed`: the call would now revert, or would run out of gas at its signed gas limit (raise Gas Limit if it should still run), or (Bundle and public, or the fallback) its signed gas limit is above the network's limit for one transaction (lower Gas Limit or leave it empty), so no builder could include it. Most often someone else made the call first; normal when racing other keepers.
- `not-checked`: KeeperHub could not tell whether it landed (the network could not be read in time, the step ran again after sending its bundle, another transaction not mined yet holds its nonce, or only your own RPC shows the nonce used: whether a bundle landed or lost its nonce is always confirmed on KeeperHub's own RPCs). It may still land.

**Not landed and late landings.** A Not landed run is neither a success nor a failure: it does not count toward failure alerts and does not reset them. A workflow whose last runs all ended Not landed (as many as its failure-alert threshold) gets its own warning alert, sent to PagerDuty as a `warning`; it never turns the workflow off. A bundle that could not be checked can still land within about a day; then the run changes to Success (or, if one of its steps missed on more than one loop-back pass, stays Not landed and lists the transaction and its fee), or to Failed if the call reverted (see Loops below), so Not landed is not always the run's last status. The step's output is not updated, but the Runs panel, the canvas and the status endpoint then show the step as Landed late, or Reverted late when its call reverted (except as in Loops below). Once a late revert has made the run Failed, later late landings of its other steps are still recorded (transaction hash and fee) and those steps show Landed late; the run stays Failed. When two runs signed the very same transaction (same call, gas and fees, at the same nonce), its landing counts for one run only: the other stays Not landed, so the landing and its gas are not counted twice. When one bundle of a run is mined late while another of its bundles is still missing, the run stays Not landed, lists that transaction and its fee, that step shows Landed late (except as in Loops below), and the run's reason says some of its bundles were mined later and paid gas; if that late transaction reverted, the run changes to Failed at once.

**A missed bundle's transactions stay valid.** KeeperHub never sends the signed transactions of a missed bundle publicly (unless If not included says so), but they stay valid until something else is mined at that nonce, and every builder that got them holds them. In the rare case a builder includes one later, the call runs late. For calls that must not run late, put a deadline in the calldata (for example a `deadline` argument the contract checks), so a late copy reverts instead.

**One bundle at a time per wallet.** A bundle step holds its wallet on that network until its outcome is decided, at most about three minutes. Other KeeperHub sends from that wallet on that network, from any workflow or the API, wait for it (up to about three minutes per bundle step ahead, at most 3 at a time and 1 per workflow; see [Bundle outputs](#bundle-outputs)) instead of failing. A run whose workflow's earlier bundle could still land sends nothing for that step (`route: "skipped-in-flight"`) and ends Skipped; its other steps still run. A wallet used only for bundle workflows avoids slowing down your other sends. When you pick Bundle or Bundle and public on a workflow whose trigger is a Block trigger, the editor turns on the trigger's "Skip if the previous run is still running", so blocks that fire while a bundle holds the wallet do not start runs; it says so, with an Undo. Picking a non-bundle mode for that step again (or turning Sponsor gas on) turns the switch back off, unless you changed it since or another step of the workflow still sends as Bundle or Bundle and public; then the last of those steps to leave the bundle modes puts it back. Dismiss only hides the notice. Saving does not require it.

**Billing.** Not landed runs count toward your plan's runs like any run, and so do runs Skipped because an earlier bundle (or public copy) was in flight. A waiting run counts toward your plan's runs like any other run; to run fewer, see the Schedule advice under [Send ahead with Not before](#send-ahead-with-not-before). A run Skipped because KeeperHub had paused bundle sends (see Limits below) does not count when it sent no transaction and paid no gas, and none of its other steps that ran (succeeded, failed with "Fail workflow on error" off, or were left running) acted or cost something (the trigger, Condition, Math, data steps, For Each, Collect and State Get never count; reads at hosts KeeperHub picks, such as Read Contract, balances, Query Transactions or a protocol's read actions, do not count either, unless your organization has an RPC endpoint of its own in [RPC endpoints](/users-teams-orgs/rpc-endpoints), on any network: then every read counts, since one may go to its server; chain writes, transfers, orders, payments, messages, webhooks, HTTP requests, AI calls such as Assess Risk, code, every Database Query, and every Blockscout, Predge or EVM Chain step, each of which can call a URL you set, always count); gas paid for the transaction that fired an on-chain trigger is not the run's, and a run whose sends KeeperHub could not read is counted. A pay-as-you-go charge taken when such a free run started is not kept: it stops counting toward your daily and period spend caps and your pay-as-you-go usage, and it becomes credit that pays your organization's next pay-as-you-go charge of the same amount on the same network, so that charge moves no USDC. KeeperHub does not send the USDC back to a wallet. The run the credit pays counts toward your spend caps, usage and plan runs like any charged run; if the caps refuse it, the credit waits for the next one. Your charge history keeps the original charge with its transaction and its amount struck through, marked "Refunded as credit toward a later charge" (then "Refunded as credit, used by a later charge"), and shows the run it paid as "Paid by credit" with the amount, so the amounts not struck through add up to what your runs cost; an owed credit is not in that total until a later charge uses it. If a run paid by credit also ends free this way, its charge is credited again, to the run after it, and it still shows "Paid by credit". A credit that is not used yet (for example after the price per run changed) stays owed to your organization. When KeeperHub's operators turn "Skip if the previous run is still running" off for the whole platform, a Block workflow that asked to skip starts a run every block; such a run that only ends Skipped because an earlier bundle (or public copy) was in flight, or fails with "Wallet is busy", under the same conditions, does not count either, never counts toward or resets failure alerts, and its pay-as-you-go charge becomes credit the same way (see [Skip if the previous run is still running](/keepers/configuration#skip-if-the-previous-run-is-still-running)). A run Skipped because KeeperHub could not check whether bundle sends are on (`skipReason` `bundle-switch-unread`; the bundle step shows Not sent) sends nothing either, but counts like any run and keeps its charge. A run that stays billable keeps its charge. Marketplace calls never run a bundle step (a listed workflow with Write Contract hands the caller calldata instead of running), so no marketplace payment is involved. A bundle that does not land pays no gas.

**Loops.** A bundle step works at the top level of a workflow and inside a For Each. Inside a For Each that is itself inside another For Each it is refused at save and at run time. It also works after or inside a loop back (a connection back to an earlier step): each pass sends its own bundle. When one pass of such a step missed and its bundle is mined later, the run changes as for any late landing, with that transaction and its fee, even if the step's other passes landed on time. A pass landed on time when one of its transactions was mined while the run ran, even if the call reverted; a pass that failed with a transaction that was never mined did not. When the step missed on more than one pass, KeeperHub cannot tell which miss a late transaction belongs to: the run lists that transaction and its fee, the step still shows Not included and its tooltip says one of its passes paid gas, and the run stays Not landed, or changes to Failed if that transaction reverted. A step's rows do not record their pass, so on a step that ran more than one pass a late transaction changes the label of only the row it is known to belong to: the row of its one missed pass, or of a pass whose own public copy was mined later, shows Landed late (or Reverted late). With more than one missed pass, those rows show Landed late once the run is Success, and Not included otherwise. Without the step's send record, the run stays Not landed and lists nothing. A pass whose bundle could not be checked can still land, so a loop that retries when `included` is false can run the call twice.

**Run time limit.** Runs started by a Schedule, Block, Blockchain Event, Transfer or Pyth Price trigger run in their own job with a time limit: 10 minutes on the hosted platform; on a self-hosted setup the operator sets it (5 minutes by default). A bundle step can hold its wallet for up to about 3 minutes, so it checks the time left first: it needs about 3 minutes 20 seconds left when it starts, and about 2 minutes 40 seconds when it sends (only the wait for its blocks is left then). With less, the step fails with nothing sent, and the message says to put fewer bundle steps (or bundle loop iterations) in one run, move the step earlier in the run, or use Normal transaction. As a rule of thumb, count about 3 minutes 20 seconds per bundle step: a 10-minute run fits at most three bundle steps (or For Each iterations that send bundles) that each wait their full window, fewer when other steps take time, and a 5-minute run fits one. A step that waited for a wallet busy with another send can be refused the same way, with a message that says so. On the hosted platform, runs started by hand (the Run button, the API, or the MCP `execute_workflow` and `call_workflow` tools) and runs started by a webhook execute in the app, as in a local development or test setup. For their bundle steps they count as stopped 10 minutes after the run started (on a self-hosted setup, the operator's job time limit when one is set on the app), so the same check applies; nothing else in such a run is stopped. In practice they fit about two bundle steps (or For Each iterations that send bundles).

**Limits.** An organization can make 120 bundle sends an hour (a rolling hour; a self-hosted operator can change it). Each run of a bundle step that sends a bundle counts once, whatever its number of target blocks. Past that, a bundle step sends nothing and fails with "This step is set to Send as: Bundle (sendMode: "bundle"), but this organization made <N> bundle sends in the last hour (each run of a bundle step that sends counts once, whatever its number of blocks), and the limit is <L> an hour, so nothing was sent. Later runs send again once the hour's count is under <L>, or set Send as to Normal transaction (sendMode: "transaction")." It is checked before the step takes the wallet and again just before signing, so runs that waited for the wallet meanwhile do not all go over it. When KeeperHub can only estimate the count, the message says "about <N>". The limit is a guard against overload, not a precise count, and never affects billing: sends that check at the same moment can each go a little over it (about one per network), and after a burst of sends at one nonce the estimate can hold back new sends for about 25 minutes.

When KeeperHub has paused bundle sends (for example during a builder incident), a bundle step signs and sends nothing and pays no gas. It is checked before the step takes the wallet and again just before signing, so a run that waited for the wallet does not send either. The step succeeds with `route: "waiting"`, `included: false` and `paused: true`, and the run ends Skipped with "Skipped: KeeperHub had paused bundle sends, so the bundle step sent no transaction and paid no gas. Runs send again once KeeperHub turns bundle sends back on." (`skipReason` `bundle-paused`); the step shows Bundles paused. A paused run does not count toward failure alerts and pages nobody, and does not count toward your plan's runs unless it sent a transaction, paid gas, or another of its steps acted or cost something (see Billing above). Both checks come after the replay and in-flight checks, so a step that already sent its bundle still returns its result, and bundles already sent keep settling. KeeperHub also limits how fast it sends to each builder; a builder skipped for that shows in `builders` (see [Bundle outputs](#bundle-outputs)).

BuilderNet pays its gas-fee refunds to the address that signs the bundle request. For bundles sent through KeeperHub that is your organization's bundle signing key, which KeeperHub holds (see [What builders can do](#what-builders-can-do)), not your wallet, so these refunds are not paid to your wallet yet.

#### What builders can do

A bundle is sent as fully signed, valid transactions. Every builder that gets it, and anyone it passes the bundle to, sees the calldata and holds transactions it could send on its own. What this page promises about bundles (never included if the call would revert, never in a block before Not before, a miss costs no gas, never sent publicly) holds only for builders that follow the bundle rules. A builder that breaks them could include a transaction outside its bundle or in an earlier block, pass it on or make it public, or put its own transactions around it (front-run or sandwich it). Even a builder that follows the rules decides the order of the block: it may place other transactions before your bundle in the same block. A bundle transaction mined although it reverts (a builder broke the rules, or the signed transaction was mined outside the bundle) costs the wallet its gas: the step fails with "The bundle's transaction (<hash>) was mined in block <N> and reverted: a block builder broke the bundle rules by including it, or the signed transaction was passed on and mined outside the bundle. <revert reason>. The wallet paid its gas: <fee> (<units> gas units)." (only "<units> gas units" when the fee could not be read), keeps `gasUsed` and `gasUsedUnits`, and the run ends Failed.

- When the call must not run before a time, check it in the contract too (`require(block.timestamp >= T)`). The block numbers KeeperHub targets and `minTimestamp` protect only against builders that follow the rules.
- Send ahead 0 (the default) sends nothing until the first allowed block is the next block, so no builder holds the transactions before then. Each block of Send ahead above 0 hands them over one slot (12 seconds) earlier.
- Put a deadline in the calldata for calls that must not run late, keep minimum-output (slippage) checks in calls that trade, and do not rely on a bundle to keep calldata secret.
- KeeperHub signs your organization's bundle requests to builders with a key of its own, not shared with other organizations, so a builder can tell that your organization's bundles, from any of its wallets, come from the same sender.
- KeeperHub sends only to the builders listed for the network. Untick any you do not want to trust (see Builders above); each one you untick gives up its blocks.

#### Bundle and public

**Send as: Bundle and public** (`sendMode: "bundle-and-public"`) sends the same bundles as Bundle, and once the first target block is next, the transaction signed for it also goes to the public mempool (your RPC or the network's default RPC, never a private relay). Every copy has the same nonce, so only one can be mined. It goes out even when no builder accepts the bundle; the step fails with "No block builder accepted" only when the public copy was not sent either (if it was not sent because the call would now revert, would run out of gas at its signed gas limit, or has a signed gas limit above the network's limit for one transaction, the step ends Not landed with `no-longer-needed` instead).

The public copy is visible to everyone: anyone can read its calldata, copy the call or trade around it (front-run or sandwich it) before it is mined. It also stays valid until the wallet's next transaction is mined: it can be mined after KeeperHub stops watching it, and anyone can send it to the network again. A builder bundle is not in the public mempool, but every builder that gets it sees the same calldata and holds the signed transactions (see [What builders can do](#what-builders-can-do)).

- Just before it goes out, the call is checked once more for the next block, with the signed Gas Limit. If it would now revert or run out of gas at its signed gas limit, no public copy is sent (`publicCopy.error` is `no longer needed`); the bundles still cover the step. Nor is one sent with a signed gas limit above the network's limit for one transaction (`publicCopy.error` is `the signed gas limit is above the network's limit for one transaction`; lower Gas Limit or leave it empty). No builder can include it either, so the step ends Not landed at once (`notIncludedReason` `no-longer-needed`). A check that cannot be read does not stop it.
- Once a public copy is out, the step watches for it until its window ends (about two minutes), not only until the last target block: a public copy can be mined after the targets.
- **Never early, by time.** With Not before set, the public copy goes out only when the latest block is the one before the first allowed block and the next slot is not before Not before. Any block that can include it comes at least one slot later, so it is never mined in a block whose timestamp is before Not before. The block number is not guaranteed: if that latest block is replaced by a reorg, the copy can land in the replacement, one block number before the first allowed block (with a later time). Check `block.timestamp`, not `block.number`, in your contract. Without Not before, the copy goes out once the latest block reaches the first target block minus one.
- If the first allowed block is not reached a slot before the window ends, no public copy is sent (`publicCopy.error` is `first allowed block not reached in the window`) and the step ends as Bundle would.
- If an RPC answers that another transaction holds the nonce (`publicCopy.error` is `another transaction holds this nonce`), no public copy is out. When a builder accepted the bundle, it may still land, so the step watches its target blocks as Bundle would; when none did, the step checks the nonce at once. If the nonce is used, it ends one of the three ways described under [If not included](#if-not-included) for `nonce-used`. If the other transaction is not mined yet, the run ends Not landed with `not-checked`; the nonce is settled later.

**A mined public copy that reverts is paid for.** A builder that follows the bundle rules never includes a reverting bundle, but a public copy can be mined and revert, for example when another keeper's transaction makes the call first in the same block. The step then fails, the run ends Failed (it counts toward failure alerts), and the step output has `gasUsed` and `gasUsedUnits`. When the call also reverts after that block, the error says another transaction most likely made the call first; otherwise it says the public copy was mined and reverted, so the wallet paid its gas. These messages are used when the copy is mined while the step watches, and when the step runs again after a crash (then without the check after that block, so it says the public copy was mined and reverted). A copy mined later settles the run with the general "reverted on-chain" message, which then adds that the wallet paid its gas.

**A public copy not mined in time.** When the window ends with the public copy still unmined, the step succeeds with `included: false`, `pending: true`, `transactionHash` set to the public copy's hash and no `notIncludedReason`, so later steps run. Branch on `included`, not on `success`. The run ends **unconfirmed** (the Runs panel shows the run and the step as Unconfirmed, with the copy's hash, and adds "no RPC confirmed taking it" when no RPC answered clearly; Analytics counts it as Running) and is settled later: Success once the copy is mined, Failed if it reverted (the wallet paid its gas), Not landed when no RPC knows the copy for three checks in a row (it is treated as dropped) or another transaction from the wallet used its nonce first (no gas is paid for the copy), or Failed after a day if it is still not mined. A run that also has another transaction not confirmed yet does not end Not landed this way: the general check of sent transactions settles it, at the latest as Failed after a day. Until then it neither counts toward failure alerts nor resets them. The step's output is not updated when the run settles; the Runs panel, the canvas and the status endpoint show the step as Landed late, Reverted late or Not included, and the Runs panel says why a copy that was not mined ended (dropped, its nonce used by another transaction, or not mined within a day).

**A stuck public copy.** A public copy most often stays in the mempool without being mined because its fee cap (Max Fee, or the cap the step worked out) is below the base fee. It clears once the base fee falls back under the cap, or once the nodes drop it from their mempools. A higher Max Fee, or an empty one, makes this less likely. While a public copy is pending:

- Later runs of the same workflow skip their bundle step (`route: "skipped-in-flight"`, with `inFlightHash` set to the copy's hash and no `inFlightUntilBlock`) for up to a day.
- A bundle step of another workflow on the same wallet fails before sending, naming the pending copy and its hash, because a bundle cannot land behind it.
- Other sends from the wallet on that network, Normal transactions included, queue behind it: they are not mined until the copy is mined or dropped.
- A later send at the same nonce replaces a pooled copy only when its fee cap and its tip are each at least 10% higher; otherwise RPCs answer "replacement transaction underpriced" until the copy is mined or dropped.

KeeperHub checks pending copies every few minutes. One that neither the network's RPC nor its fallback knows for three checks in a row (and no other RPC has) is treated as dropped: its nonce is used again and its run ends Not landed. A copy whose send got no clear answer (`accepted` `null`) and that no node took ends the same way. A copy the network's RPC rejected outright (for example for too little balance) is never pending: with Bundle and public the step goes on as Bundle would (it fails with "No block builder accepted" when no builder took the bundle either), and with Send publicly if still needed the step fails with an external error (`refused`, see [If not included](#if-not-included)). On a network with no fallback RPC, the network's RPC alone decides; while the network's RPC is down and KeeperHub uses the fallback, a "not found" does not count, since only one RPC answered. A copy sent through one of your organization's own RPC endpoints is checked on that RPC too, when a run of yours that reads through it starts a send from the wallet: three clear "not known" answers at least a minute apart release its nonce the same way. Such an answer counts only while the latest base fee, read on KeeperHub's own RPCs, is not above the copy's signed fee cap (above it, nodes may keep the copy parked; if KeeperHub's RPCs cannot be read, no answer counts), and, for a copy your RPC took, only from 30 blocks after it was sent. Such a copy whose send got no clear answer, and that neither your RPC nor KeeperHub's has seen, stops holding the nonce 10 minutes after it was sent; one that only your RPC has seen stops holding it 1 hour after it was sent. Before releasing a copy, KeeperHub checks its own RPCs: if they see the copy, it is kept until it is mined, its nonce is used, or 7 days have passed since it was sent (its run still ends Failed after a day, as below); if they cannot be read, it waits for a later check; otherwise its run ends Not landed as dropped. A day after it was sent, such a copy is released unless KeeperHub's RPCs see it, whatever your RPC answers: KeeperHub's RPCs that cannot be read then count as not seeing it (for example when the network is no longer served by KeeperHub), and the wallet's transaction count is then read on your RPC. 7 days after it was sent, it is released even while KeeperHub's RPCs still see it pending. Its run ends Failed, like any copy not mined within a day (see below), not Not landed. Nothing is released while the wallet's transaction count cannot be read. A released copy that your RPC, a private or protect-style RPC, or another node still holds can still be mined, and your RPC may still show it pending: this is a deliberate trade-off, so that one stuck copy cannot hold the wallet's nonce for good. Only one transaction can land at a nonce, so the next send from that wallet may then fail, or replace it. If it is mined after its run ended Not landed, a later run that makes the same call (a re-run, or a keeper's next run) can run it a second time, so keep such calls idempotent or deadline-bound. A copy released within the day and later mined anyway settles its run from the chain; one released at the day does not, and its run stays Failed. After a day KeeperHub stops waiting for any copy: its run ends Failed (it never appeared on chain), the nonce is used again (for a copy sent through your own RPC that KeeperHub's RPCs still see pending, 7 days after it was sent), and a later send at that nonce replaces the copy if it is still in a mempool and the send's fees are high enough (each at least 10% higher, as above). KeeperHub never replaces a stuck copy with a higher fee itself.

#### If not included

**If not included** (`bundleFallback`, Bundle only) decides what happens when no builder includes the bundle:

- **Stop** (`stop`, the default): the step ends Not landed, as described above.
- **Send publicly if still needed** (`public`): after the last target block, the call is checked once for the next block. If it would still work, the transaction signed for the first target block (the lowest tip) goes to the public mempool, where anyone can see its calldata and trade around it (front-run or sandwich it) before it is mined. Once mined it pays gas like any transaction, at that tip and up to its gas limit x its fee cap, even if it reverts. It is not sent when the call would now revert, would run out of gas at its signed gas limit, or has a signed gas limit above the network's limit for one transaction (lower Gas Limit or leave it empty; `notIncludedReason` is `no-longer-needed`), when the check (or the next block's base fee) cannot be read before the last two slots of the window, when less than two slots of the window are left, when its fee cap is below the next block's base fee, when the outcome is still undecided, or when no builder accepted the bundle (the step then fails as it does with Stop). A public copy that is mined and reverts is paid for.

`fallbackSent` is `true` once the public copy reached an RPC (taken, or no clear answer). It is `false` when it was not sent, with `fallbackNotSentReason`: `no-longer-needed`, `check-failed`, `window-ending`, `max-fee-below-base-fee`, `not-checked`, `no-builder-accepted`, `first-allowed-block-not-reached`, `no-public-rpc`, `not-recorded`, `refused`, `nonce-used` or `gas-limit-too-high` (`no-public-rpc`: the network's RPC for this step is a private relay, so there is nowhere public to send it; `gas-limit-too-high`: the signed gas limit is above the network's limit for one transaction, so it could never be mined; lower Gas Limit or leave it empty); the Runs panel adds the reason to the Not landed run. Branch on `notIncludedReason`; `fallbackNotSentReason` only explains why no copy went out. When the check cannot be read (`check-failed`), `notIncludedReason` is `not-checked`, never `not-picked`. A copy that is not sent frees the nonce only once a later block confirms the miss (except with `no-builder-accepted`, which frees it at once, and `nonce-used`, which goes through the check of which transaction used it); if the window ends first, the run ends Not landed with `not-checked`, the nonce stays held, and `fallbackNotSentReason` still says why the copy was not sent (for example `window-ending`). If the bundle turns out to have landed meanwhile, the step succeeds with no fallback fields. When no public RPC could be reached or every RPC rejected the copy (`refused`), the step fails with an external error once a later block confirms the miss. When another transaction holds the nonce (`nonce-used`), the step checks which transaction used it and ends one of three ways: Success when it was one of this step's own copies (that one landed); an error ("Another transaction from this wallet ... used the bundle's nonce"), which counts toward failure alerts though no gas was paid for the step; or Not landed with `not-checked` when the chain could not be read in time. A copy that went out is watched as with Bundle and public: it lands (Success), is mined and reverts (Failed, gas paid), or is still pending when the window ends (unconfirmed).

The fallback goes out only with two slots (about 24 seconds) of the bundle's window left. The window is about 132 seconds from the send, whatever the settings; the check runs once the chain is three blocks past the last target. With Target blocks 5, or Send ahead and Target blocks adding up to 5, the last target can be about 60 seconds in, so about 72 seconds are left after it and about 12 seconds to spare at the check: a missed slot or slow reads can end it as `window-ending`. Fewer blocks leave more room.

In the editor, If not included is shown only with Send as Bundle. Switching between Bundle and Bundle and public keeps every bundle setting (Bundle and public ignores If not included). Switching to Normal transaction or Private relay, turning Sponsor gas on, or a network change that sets Normal transaction clears Not before, Send ahead and If not included, and the editor names what it cleared, with an Undo.

While KeeperHub is being upgraded, a run taken by an older version ignores If not included and stops, and fails a Bundle and public step before sending anything.

#### Send ahead with Not before

Some calls only work from a known time: a cooldown that ends, an auction that starts, a keeper job that can run once an hour. A run starts after a block, so by the time it sends, the next block may still be too early, and the first block that could take the call goes to someone else. **Not before** fixes the time; **Send ahead** lets the step hand its bundle to the builders a few blocks before that time, so they already hold it when the first allowed block is built.

**Example.** A keeper job `work()` can be called once an hour, and the contract has `nextWorkTime()`:

```
Block Trigger (Ethereum, every block, "Skip if the previous run is still running" on)
  -> Read Contract: nextWorkTime()
  -> Write Contract: work(), Send as Bundle, Target blocks 3,
       Not before {{Read Contract.result}}, Send ahead 0, Tip increase 20%
```

Most runs send nothing and end Skipped (waiting). About 12 seconds before the unlock, a run finds that the first allowed block is the next one: it checks that block and the next two at their expected times, signs three transactions (tips 1x, 1.2x and 1.44x of Priority Fee) and sends the bundles. It then holds the wallet until the chain passes the last of them; blocks that fire meanwhile are skipped (the trigger option, or `skipped-in-flight`).

**How it works.**

- KeeperHub works out the **first allowed block**: the first block number that cannot have a timestamp before Not before. On Ethereum every block comes at least one 12-second slot after its parent, so it counts slots from the latest block's parent (not the latest block itself, so a latest block that is replaced by a reorg cannot make it early). It uses block timestamps only, never KeeperHub's clock. Not before needs fixed slots: on a network without them (Arbitrum, BSC and others, where blocks can share a timestamp) it is refused at save and at run time with "Not before is not supported on this network."
- While the first allowed block is more than Send ahead + 1 blocks after the latest block, the step sends nothing: `route` is `waiting`, with `firstAllowedBlock` and `latestBlock`, and the run ends **Skipped**. This check comes after the replay and in-flight checks and before the gas-balance, run-time and wallet checks, so a waiting step reads one block and its parent and does not touch the wallet. It does not check the wallet's gas balance or simulate the call either, so fund the wallet and test the call before you rely on it (run it with Not before empty, or check it with Read Contract at **At a time**). A waiting run at the daily value cap fails on the cap check first: the cap is checked before the step starts, as for any write, so an organization at its cap sees the step fail instead of wait. A step that does end waiting gives its reserved value back.
- Otherwise the targets are the first allowed block (or the next block, if it has already passed) and the blocks after it, Target blocks in all. The first target gets Priority Fee and later ones the tip increase; the fee cap still covers the base fee each block can reach, counted from the latest block. Each target is checked at its own block number and expected time. With Send ahead + Target blocks at most 5, the last target is never more than 5 blocks after the latest block, so the wallet hold and run time limit above are unchanged.
- The first allowed block is worked out again after the step takes the wallet, from the newer latest block; if it is still too far ahead then, the step ends waiting too.
- Every bundle carries `minTimestamp` set to Not before while Not before is still after the latest block's time, so a builder that honours it never includes it earlier. Both this and the block numbers protect only against builders that follow the bundle rules; see [What builders can do](#what-builders-can-do).
- Not before is inclusive: a block whose timestamp is exactly Not before counts as allowed. If the contract needs a time strictly after T (`block.timestamp > T`), set Not before to T + 1.
- With Send as Bundle, Max Fee is checked only on the run that sends; waiting runs do not fail on a base-fee spike, so set a cap with headroom for the unlock. A run that sends ahead checks each target against the most its base fee can reach; when Max Fee leaves out every target and the first allowed block is still more than one block away, the step ends waiting and a later run, closer to it, tries again. At the next block, where the base fee is known exactly, a Max Fee below it fails the step with nothing sent (softened when Fail workflow on error is off). If Not before moves with each run (for example, set from the trigger time), a Max Fee below the projected base fee keeps the step waiting on every run; the run output lists the targets skipped for Max Fee. Raise Max Fee.

**Sometimes one slot later.** The first allowed block arrives one slot (12 seconds) after Not before when a slot is missed before that block, or when a slot was missed between the latest block's parent and the latest block (the count starts from the parent). A bot that sends on time alone can then take the first slot. A bundle step does not aim earlier to avoid this.

**What the timing covers.** Not before holds only for builders that follow the bundle rules: they build the block they were sent the bundle for and do not pass it on (see [What builders can do](#what-builders-can-do)). Keep the time check in your contract too (`require(block.timestamp >= T)`): a reverting call is dropped by builders that keep to the rules, so it costs nothing. A reorg deeper than the latest block could in theory move the count; this is rare.

**Later steps still run.** A waiting step succeeds, so the steps after it run on every waiting run. Branch on its outputs: act on a sent bundle only when `route` is `bundle` and `included` is `true`.

**Waiting runs.** A waiting run ends Skipped (unless another bundle step in the run sent a bundle; then that bundle's outcome shows). It does not count toward failure alerts or reset them. A waiting run counts toward your plan's runs like any other run. Its reason names the waiting step only, and the run's other steps still ran. The runs list gives each waiting run `skipReason: "bundle-waiting"` with its Not before and first allowed block (see [List Executions](/api/executions#list-executions)), so back-to-back waiting runs for the same Not before can be shown as one row. The Runs panel and Analytics keep a waiting run whose other steps sent transactions or paid gas on its own row, so its transactions stay reachable.

**Run-time Not before values.** A value read when the run starts must be unix seconds from 1000000000 to 9999999999 (2001-09-09 to 2286-11-20), whether it came from a template or not; otherwise the step fails and sends nothing:

- 0, often a time a contract has not set yet: "Not before (notBefore) resolved to 0, which usually means the time is not set yet, so nothing was sent."
- Another number below 1000000000, such as a duration (3600) or a block number: "Not before (notBefore) resolved to 3600, which looks like a duration or block number, not a unix time, so nothing was sent."
- A number past 9999999999 (the year 2286), such as the largest `uint256` or an amount wired in by mistake: "Not before (notBefore) resolved to 10000000000, which is past the year 2286 and is not a unix time (an amount, or a 'never' value such as the largest uint256), so nothing was sent."
- A date before 2001-09-09 or after 2286-11-20: "Not before (notBefore) resolved to 2000-12-31T23:59:59Z, which is before 2001-09-09 or after 2286-11-20, so nothing was sent."
- A value that looks like milliseconds, microseconds or nanoseconds (13, 16 or 19 digits), or a template that resolves to an empty value ("Not before (notBefore) resolved to an empty value, so nothing was sent.").

These checks come after the replay and in-flight checks, so a step that already sent its bundle still returns that result, and a run behind another run's bundle still ends skipped in flight. If the time can be unset (0) or set to a "never" value, put a Condition before the step that checks both bounds, such as `{{Read Contract.result}} > 0 && {{Read Contract.result}} < 9999999999`, so those runs stop there instead of failing on every block.

**Schedule advice for every-block keepers.** A Block Trigger at every block starts one run per block, about 7,200 a day, and nearly all of them end waiting. Each waiting run counts toward your plan. A Block Interval of up to Send ahead + 1 still reaches the first allowed block on time: at the default Send ahead 0 that is every block; Send ahead 2 with Interval 3 runs about a third as often, but hands builders the signed transactions two blocks earlier (see [What builders can do](#what-builders-can-do)). A larger interval can send up to Interval - (Send ahead + 1) blocks late. A Read Contract + Condition in front keeps runs from waiting, but each run still counts. Keep "Skip if the previous run is still running" on, so blocks that fire while a bundle holds the wallet do not start runs. With Send ahead 0 the run that sends starts one block before the first allowed block, so it has about one slot (12 seconds) to start, check and send; a warm runner pool keeps the start of each run short. Each block of Send ahead adds 12 seconds of slack.

**Refused before anything is sent** (at save, by `validate_workflow`, and at run time), for Bundle and for Bundle and public, each with a message that names the editor setting and the API value:

- any step other than Write Contract (Batch Write Contract, transfers, approve, protocol actions), and the direct-execution API (`/api/execute/*`): bundles only run in a workflow's Write Contract step;
- a Safe or Roles connection (`web3Connection` `"safe:..."`): use your wallet (EOA) connection; a default connection that your organization routes through a Safe is refused when the step runs;
- a network without block builders, and an organization where bundles are not turned on (a step saved as a bundle before keeps saving, even when its settings or network change, so turning bundles off never blocks unrelated edits, but its runs are refused; a copy of the workflow is refused, see below);
- `notBefore` that is neither unix seconds (from 1000000000 to 9999999999 when typed in) nor an ISO 8601 date with a time zone (offsets up to 14 hours), or that looks like milliseconds, microseconds or nanoseconds (13, 16 or 19 digits); a template is read when the run starts;
- `notBefore` on a network without fixed slots (only beacon chains such as Ethereum have them);
- `sendAheadBlocks` outside 0 to 3 or a template, and, with `notBefore` set, `sendAheadBlocks` + `bundleBlocks` above 5;
- `notBefore`, `sendAheadBlocks` or `bundleFallback` on a step whose Send as is neither Bundle nor Bundle and public (it would ignore them; the editor clears them when Send as changes);
- `bundleFallback` other than `stop` or `public`, or a template;
- `bundleBlocks` outside 1 to 5, `bundleTipIncreasePercent` outside 0 to 100, a template in either, and a `bundleBuilders` name the network does not list (at run time, and by `validate_workflow` or a copy for a step unchanged since it was saved, only when it lists none of them: otherwise the bundle goes to the listed ones and the others are reported in `unknownBuilders`);
- a bundle step inside a For Each nested in another For Each;
- a `bundleBuilders` name that is not lowercase letters, digits and hyphens (starting with a letter or digit) or is longer than 32 characters: "Builders (bundleBuilders) must be a list of up to 16 builder names (lowercase letters, digits and hyphens, starting with a letter or digit, up to 32 characters each), with no templates."

A copy (Duplicate, Use template, the MCP `deploy_template` tool) checks every bundle step as new, even one unchanged since it was saved: where bundles are not turned on, the network has no builders or lists none of the step's builders, the step uses a Safe connection, or its settings are out of range, the whole copy is refused and nothing is copied (see [Duplicate Workflow](/api/workflows#duplicate-workflow)). To copy it, set Send as to Normal transaction on that step in the original first (or ask its author to), or ask KeeperHub to turn bundles on for your organization (if that is the reason).

Other checks before anything is signed (wallet balance, a waiting transaction, a zero priority fee) are listed under [Bundle outputs](#bundle-outputs).

### Gas settings

The Advanced section has three optional gas settings. Leave them empty to use the network defaults.

| Setting | What it does | With Sponsor gas on |
|---------|--------------|---------------------|
| [Gas Limit](/wallet-management/gas#gas-limit-override) | Fixed gas limit, used instead of the estimate. With Simulate at set to Latest the estimate is skipped and the pre-send check uses your limit; with Next block the estimate always runs, with your limit. Either way a limit above the network's limit, or one the check shows is too low, fails before sending. Not applied through a Safe | Not applied to a sponsored transaction; the sponsor sets its own limit |
| [Priority Fee (gwei)](/wallet-management/gas#priority-fee) | Tip paid to the block builder; a higher tip puts the transaction ahead of others in the same block | Disabled. Turn off Sponsor gas to set it |
| [Max Fee (gwei)](/wallet-management/gas#max-fee) | Ceiling on the total fee per gas; a cap below the next block's base fee fails the step before sending (with Send as Bundle, only on a run about to send for the next block: for a run that waits or sends ahead, see [Send ahead with Not before](#send-ahead-with-not-before)) | Disabled. Turn off Sponsor gas to set it |

Sponsored transactions cannot carry a custom priority fee or max fee, so those two fields stay visible but disabled while the node would be sponsored. They become editable once the node pays its own gas: Sponsor gas off, Simulate at set to Next block, a network that gas sponsorship does not cover, Send as set to Private relay, or a Safe. Any change that disables them, such as turning Sponsor gas on or setting Simulate at back to Latest block, clears them, and the editor says so. A value saved while they are disabled, for example through the API, is not used, and the editor shows a warning with a **Clear** button. With either one set, make sure the sending wallet holds enough of the network's native token to pay for gas. See [Custom gas settings and sponsorship](/wallet-management/gas#custom-gas-settings-and-sponsorship) for the full rules.

### Simulate at the next block

Before it sends, Write Contract simulates the call against the latest block, and estimates its gas there unless Gas Limit is set. It skips the send if the simulation reverts. A time-locked call (for example `require(block.timestamp >= lastRun + interval)`) therefore only passes once the first valid block already exists, so the transaction lands one block after it, or later.

Set **Simulate at** to **Next block** to run the simulation as if the next block had already arrived: block number + 1, and the next block's predicted timestamp. The call then usually passes while the first valid block is still being built. The same setting is on Read Contract, where it answers the read as of the next block, and on Batch Write Contract.

**What it changes.** Only the decision to send and the gas estimate use the predicted block. The signed transaction, its fees and its nonce are set as for any write (see [Gas Management](/wallet-management/gas)). The latest block is read when the step runs, not when the run was triggered, and every call is made against that block. Only the block number and timestamp are predicted: the state, other pending transactions and the base fee are the latest block's. It works the same for writes sent from your wallet, a Safe or a Safe role.

**Block-triggered runs.** The RPC a step uses can lag the block trigger: the run starts for block N while the RPC still answers N-1. When a Block trigger started the run and the step uses the same network (whatever its Send as, and a step saved with the old "Ethereum (Flashbots)" network counts as Ethereum), the check waits for the RPC to reach block N, reading its latest block again for up to about 2 seconds, and then predicts from block N or a later one. If the RPC is still behind, the check is retried and fails over to the fallback RPC like any temporary RPC error, about 8 seconds in all (less on a network with no fallback RPC); if the RPC never catches up, the step fails as a temporary RPC error (softened when Fail workflow on error is off), and the next run tries again. Nothing is sent while the check waits. A missed-slot run (see [Also run when a slot is missed](/keepers/configuration#also-run-when-a-slot-is-missed)) reports the block before the missed slot, which the RPC usually already has, so it rarely waits. Runs started by hand or through the API do not wait, and neither do Block-triggered runs on a self-hosted install whose executor runs with `EXECUTION_MODE=process`: there the check starts from the RPC's latest block as before.

**Predicted time.** On most networks the predicted timestamp is the latest block's timestamp + one block time. Ethereum, Ethereum Sepolia and Ethereum Hoodi keep to fixed 12-second slots, and a missed slot (no block in it) leaves its timestamp unused, so there the step follows the slot clock instead: the predicted timestamp is the earliest slot a transaction sent now can still land in. A slot counts as passed only once it has fully elapsed, because its block can still be published late. Once a missed slot is over, the check therefore moves to the next slot instead of checking a slot that has already passed. The trade-off: for a call valid from slot time U, the check passes as soon as the block for the slot before U is seen; if that block is missed or late, the check passes only once slot U has begun, and the transaction usually lands one slot later. On these networks the block time is the fixed 12 seconds and is not measured. A set offset is only a minimum: the predicted timestamp is never earlier than the latest block's timestamp + the offset, so an offset of 12 or less has no effect. If the RPC's latest block is more than 5 slots (60 seconds) old, which usually means the RPC is lagging, the step fails as a temporary RPC error rather than checking old state. The slot clock uses KeeperHub's server clock; if that clock ran fast, the check could pass a slot or more early.

**Block time.** Leave **Next block timestamp offset (seconds)** empty to use the network's block time, taken as the smallest gap between its last few blocks (at most 60 seconds) and refreshed every 10 minutes:

- Ethereum, Ethereum Sepolia and Ethereum Hoodi use their fixed 12-second slot without measuring, and networks with 2-second blocks (Base, OP, Polygon PoS) use 2.
- On networks where several blocks share one timestamp (Arbitrum and other sub-second networks), the next block's time cannot be predicted and the step fails with a message saying so. Setting the offset to 1 lets it run anyway, but the call can then pass a few blocks early.
- An offset larger than the real block time makes the check pass blocks early, and the transaction then reverts on-chain and spends gas. Leave it empty unless you have a reason to set it.
- If the RPC cannot return enough consecutive recent blocks to measure the block time, the step fails as a temporary RPC error and the next run measures again. Setting the offset skips the measurement.

The prediction only helps with a "not before" condition. A late next block has a later timestamp, so an unlock time still holds, but a deadline (`block.timestamp < deadline`) can pass the check and then fail on-chain.

**Costs and risks.**

- If another transaction changes the state first, or a block lands while yours is being sent, your transaction can revert on-chain. On networks with a private relay (for example Ethereum, through Flashbots Protect), set [Send as](#send-as) to Private relay so a failed prediction costs nothing. The check then runs on the private relay, the same RPC that sends. By default the step fails before sending if the relay is unreachable; if the action's config sets `strict: false` (see [Chains API](/api/chains)), the call falls back to the public RPC, which then sees your calldata. A relay that refuses the next-block check fails the step either way (see below). A private relay does not promise inclusion in the very next block. Elsewhere a lost race or an early send spends gas.
- KeeperHub does not stop a second send. With a trigger that fires every block, the run after the one that sent can still see the job as unworked (your transaction is not mined yet) and send again. Make the Condition before the write read something your transaction changes, or send through the private relay so a duplicate that reverts costs nothing.
- Gas sponsorship is off for a write with this setting, because the sponsor would simulate against the latest block again. Keep native gas in the wallet that pays.
- The extra calls take time. On networks with very short blocks the transaction can still land a block late.

**How the check runs.**

- **Writes** (Write Contract, and Batch Write Contract's send) use `eth_estimateGas` with block overrides: one call gives the revert check, the revert reason and the gas for the success path. This works on Flashbots Protect, which does not allow `eth_call`. With Simulate at set to Latest the pre-send check is an `eth_call` on a normal send and an `eth_estimateGas` through the private relay (see [Send as](#send-as)). If the RPC does not accept block overrides on `eth_estimateGas`, `eth_simulateV1` runs the check instead, and its gas used is taken plus about 27% (for refunds and nested calls) before your Gas Limit Multiplier applies; very deeply nested calls may need a higher multiplier.
- **Reads** (Read Contract, and Batch Write Contract's per-call check before sending) need return data, so they use `eth_simulateV1`, or `eth_call` with block overrides. Read Contract always uses the network's regular RPC, never a private relay. Batch Write Contract does not offer Private relay; only an old "(Flashbots)" step still sends through one, and its check runs there too (see [Send as](#send-as)). Its send reuses the check's prediction while the block it was predicted from is still the latest and, on Ethereum, the predicted slot has not passed; otherwise the send checks again, and the reported `simulation` is the send's. Either way, the send reads the latest block again and repeats the proof that the RPC applies the predicted timestamp. `resultsSimulation` names the predicted block the per-call results were checked against.
- Each check is paired with a proof call showing that the RPC applies the predicted timestamp (on a load-balanced RPC the two are separate requests). If the proof shows the timestamp was not applied, or the RPC rejects the overrides (for a write, after the `eth_simulateV1` fallback), the step fails with "Next-block simulation is not supported by this network's RPC", naming the method, rather than falling back to the latest block. That failure stops the run even with Fail workflow on error off, and the fallback RPC is not tried for it, `strict: false` included. An invalid-params answer (`-32602`) counts as not supported only when its message names the overrides or the method's parameters; a bad or out-of-range block number is treated as temporary. Temporary RPC errors are retried and fail over as usual; if they persist, the step fails like any RPC error (softened when Fail workflow on error is off), and the next run or a re-run tries again.
- To check an RPC without sending, run the write once while the job is still locked: an error ending with "(simulated as of next block N, timestamp T)" means the check works and nothing was sent. To use a different RPC for a network, add it in your organization's [RPC endpoints](/users-teams-orgs/rpc-endpoints).

**Example.** Race a job that unlocks at `lastRun + interval`:

```
Block trigger (every block)
  -> Read Contract "Read lastRun" (id lastRun)      lastRun()
  -> Read Contract "Read interval" (id interval)    interval()
  -> Condition     {{@__system:System.unixTimestamp}} - {{@lastRun:Read lastRun.result}} >= {{@interval:Read interval.result}} - 24
  -> Write Contract    run(), Simulate at: Next block, Network: Ethereum, Send as: Private relay, Fail workflow on error: off
```

The Condition keeps runs far from the unlock from reaching the write: 24 is two 12-second blocks, so use about twice the block time on other networks. It only subtracts, because read results are text and `+` would join them instead of adding. Close to the unlock, the write's check reverts until the run where the next block is the first valid one; its error ends with "(simulated as of next block N, timestamp T)". That run sends. If the job exposes a check such as `workable()`, a single Read Contract with Simulate at set to Next block can replace the two reads and the arithmetic.

**Output.** With Next block set, the step output includes `simulation` once the check has run, also when a failure is softened by Fail workflow on error:

```json
{
  "simulation": {
    "mode": "next-block",
    "baseBlock": 1000000,
    "assumedBlockNumber": 1000001,
    "assumedTimestamp": 1795447751,
    "timestampOffsetSec": 12,
    "rpcMethod": "eth_estimateGas+blockOverrides"
  }
}
```

`baseBlock` is the latest block the check started from. `assumedTimestamp` is the predicted time of the next block and `timestampOffsetSec` the block time used; on Ethereum, after a missed slot or on a slow RPC, `assumedTimestamp` can be more than one block time after `baseBlock`'s timestamp. `rpcMethod` is `eth_estimateGas+blockOverrides`, `eth_simulateV1` or `eth_call+blockOverrides`. Compare `assumedBlockNumber` with the block in the transaction link to see whether the transaction made the predicted block. `simulation` is absent when the step failed before the check ran, for example on an invalid setting or an RPC that does not support it. Batch Write Contract also reports `resultsSimulation`, the predicted block its per-call check ran against; it differs from `simulation` when the send had to check again on a newer block or slot.

**Sending to block builders.** On networks with block builders configured to take single signed transactions, a Write Contract or Batch Write Contract with Next block set also sends the signed transaction straight to those builders, at the same time as it sends it through the network's regular RPC. It is the same signed transaction, so it can only be included once, and it reaches the builders without waiting to spread through the public mempool. A builder that rejects it or does not answer within 2 seconds never fails the step. Each request is signed with an `X-Flashbots-Signature` header from your organization's own searcher key (the same one used for bundles), which some builders require; the key holds no funds and signs nothing else. To builders that report a bundle's status back (today Titan), the same signed transaction also goes as a one-transaction bundle for the next block, so KeeperHub can check later whether the builder got it and why it was not included. This never changes the step's result or its outputs. Writes sent as Private relay, Safe and gas-sponsored writes, and writes with Simulate at set to Latest block are sent through the RPC only. Ethereum and BNB Chain have such builders; other networks have none. A step sent as Bundle never gets this: it sends its bundle with `eth_sendBundle` to the builders that take bundles (see [Send as Bundle](#send-as-bundle)).

#### Broadcast

A successful Write Contract or Batch Write Contract send reports when and how the transaction went out, at either Simulate at setting (not on gas-sponsored or Safe sends):

```json
{
  "broadcast": {
    "broadcastAt": "2026-01-15T10:30:05.412Z",
    "via": "primary",
    "builders": [
      { "name": "titan", "accepted": true },
      { "name": "beaverbuild", "accepted": false, "error": "Unable to decode the transaction." }
    ]
  }
}
```

- **Fields:** `broadcastAt` is when the network's RPC accepted the transaction, and `via` whether that was the primary or the fallback RPC. Compare `broadcastAt` with the timestamp of `assumedBlockNumber`: a transaction sent several seconds before the block but included later reached the block's builder late. `route` says where the send went (`public` or `private-relay`); `broadcast` only adds when, and through which of the two RPCs.
- **`builders`:** each builder the transaction was also sent to (see Sending to block builders above), absent when none were. A builder's `accepted` is `true` when it answered with the transaction's hash (or said it already had it), `false` when it refused it or could not be reached, and `null` when its answer was unclear (no answer within 2 seconds, a server error, an HTTP error with no JSON-RPC error in it, such as a page from a CDN or firewall, a redirect, which is never followed, or an answer naming another hash). A builder that answers without any hash is `null` too, with `error` `no hash returned`: some builders answer every transaction they read this way, so it most likely holds the transaction.
- **When the RPC failed but a builder took it:** if a builder answered with the hash, KeeperHub asks the network's RPC for the transaction up to 3 times, 1 second apart. The step goes on only if the RPC sees it in those few seconds; `broadcast` then has only `builders` and `route` is `public`. Builders do not pass single transactions on to the public mempool, so usually the RPC does not see it, and the step fails with the transaction hash, as it may still be included (`route` is absent, since only the builder may hold it). A builder with an unclear answer also keeps the hash when the RPC could not be reached or said another transaction is waiting with the same nonce ("replacement transaction underpriced"). In both cases, when the RPC said the nonce is already used ("nonce too low") and the network shows another transaction at that nonce, the builder's copy can never be included and the step fails with a nonce conflict; otherwise it keeps the hash.
- **When the RPC gave no clear answer:** if the RPC gave no clear answer, or refused the transaction while another endpoint KeeperHub also sends to took it, and the transaction was found afterwards, `broadcast` has only `builders` when builders were sent the transaction, and is absent otherwise. A failed step has no `broadcast`, and neither has a step sent as Bundle, whose builders are listed in its own `builders` output (see [Bundle outputs](#bundle-outputs)).

### When a write fails

`Fail workflow on error` is on by default, so a write that fails stops the run and the failure is reported on the node.

Turn it off and the failure is softened instead: the workflow continues, and the node reports `success: true` with `error` and `rejection` set. The softened result carries only those three fields, plus `simulation` when Simulate at is Next block and `route` and `included` when the transaction was sent, so `transactionHash`, `transactionLink` and the receipt fields are absent from it. Read `error` to tell a softened failure from a real success, because at the node the two are otherwise identical.

The two halves of a softened failure are reported in different places, which is the part that surprises people:

- **On the node:** `success: true`, `error` set, no `transactionHash`.
- **On the execution:** `status: success`, `transactionHashes: []`, and `errorContext: null`, because that field is only populated for a failed status. The run reads as a success in `/api/analytics/runs` with no hash against it.

Not every failure softens. A failure with no class, or one classified as a third-party dependency, is softened. One classified as this workflow's own configuration or as a platform problem still fails the run whatever the toggle says, and so does a write whose outcome the platform cannot yet determine: a send that is still in flight is never reported as a success.

### Direct-API field names

If you're building this action via the [Workflows API](/api/workflows) rather than the editor, the UI labels above map to these `config` keys — the strict-mode validator will reject the natural-language versions (`function`, `method`, `contract`).

`functionName` and `args` are a trap. The save-time validator accepts them so that workflows persisted before a field rename stay re-savable, but the runtime never translates them to `abiFunction` / `functionArgs`. A workflow built with them saves cleanly and then fails at execution with ``Missing `abiFunction` in the step config``. Send the canonical keys.

| UI label | API `config` field | Shape |
|---|---|---|
| Function | `abiFunction` | plain function name string (e.g. `"release"`). Not `functionName` — see the note above. |
| Function Arguments | `functionArgs` | **JSON-encoded array string** — e.g. `"[\"0xabc…\"]"`. Templates inside the string are resolved before `JSON.parse`, so wrap template tokens in the array's string quotes. |
| Contract ABI | `abi` | JSON-encoded string (same convention as `functionArgs`) |
| Web3 Connection | `web3Connection` | Sender routing: empty or `"default"` (org policy), `"eoa"` (force the Turnkey EOA), or `"safe:<safeWalletId>"`. A copy or import stores `"needs-sender"` where the step's Safe isn't in your organization's wallets (never on Batch Write Contract, which takes no Safe): that step does not run until you pick a sender. An import also keeps any `"needs-sender"` its file holds. A save keeps `"needs-sender"` only on a step that holds it as stored or held it in one of the workflow's saved versions, and refuses any other. Any other value is refused at save, and so is a template: the sender must be a fixed value. Only Write Contract, Batch Write Contract, Approve ERC20 Token, Transfer Native Token (on EVM networks), Transfer ERC20 Token and Robinhood Trade Stock Token read it. On any other action, and on Transfer Native Token on a Solana network, a stored value is dropped on save, and a new value other than empty or `"default"` from an API key or OAuth caller is refused (the editor drops it). `"needs-sender"` is the exception: it stays on such a step and does nothing there, and the same holds on Batch Write Contract, which runs as if no sender were set, so switching the step back to an action that can send from a Safe still needs a sender. Only someone in the editor can set or change a step that sends from the EOA. While a workflow has a step that sends from the EOA, an API key or OAuth caller cannot change it: every node (type, label, config, `enabled`) and edge (source, target, handles) must stay as stored; only node descriptions and positions, and edge ids and labels, may differ. It can send the workflow back exactly as stored, or, in a request of its own that changes nothing else, remove the EOA choice by setting those steps to `"default"` or a Safe (Batch Write Contract takes `"default"` only) or deleting them; later requests are then free. It also cannot turn the workflow on while it is off (`enabled: true`, through PATCH or the MCP tool `update_workflow`), because that restarts its schedule, event, block and webhook triggers; a manual run (`POST /api/workflows/{id}/execute`, or the MCP tool `execute_workflow`) still works while it is off. Nor can it list it (go-live, or the MCP tools `list_workflow` and `update_workflow_listing` at `/api/mcp/workflows/{id}/listing`), change `priceUsdcPerCall`, `inputSchema` or `outputMapping`, or make it more visible. Renaming the workflow, turning it off, sending `enabled: true` while it is already on, unlisting it, making it private, and changing tags or project stay free. Anything else gets `INVALID_FIELD_VALUE`. A same-organization duplicate keeps `"eoa"`, the same as the original. Protocol actions always send from the Default Sender under organization policy, Sign Typed Data always signs with the organization's EOA, and the Solana writes use the organization's Solana wallet. Batch Write Contract sends from the EOA only: it refuses a Safe, and fails if the org's Default Sender is a Safe. In such an org an API or MCP caller cannot make a new Batch Write Contract step run: pick EOA in the editor, or use Write Contract steps. The signing wallet is your org's Turnkey wallet, resolved automatically. |
| Network | `network` | numeric chain id as a string (e.g. `"11155111"`) |
| Send as | `sendMode` | `"transaction"` (default), `"private-relay"` or, on Write Contract only, `"bundle"` or `"bundle-and-public"` (see [Send as Bundle](#send-as-bundle) and [Bundle and public](#bundle-and-public)). `"private-relay"` is refused at save on a network without a private relay (see `usePrivateMempoolRpc` in the [Chains API](/api/chains)). Any other value is refused at save and by direct execution, and a step run with one fails before sending. A config with `usePrivateMempool: true` (any stored truthy value, as before) and no `sendMode` uses the private relay where the network has one and the public mempool elsewhere (never sponsored); new `usePrivateMempool` values must be booleans (`null` counts as unset, as for `sendMode`). A `sendMode` sent alone is saved with `usePrivateMempool` beside it, in agreement. When you send both, they must agree (`true` with `"private-relay"`, `false` with `"transaction"`, `"bundle"` or `"bundle-and-public"`), except on an update that changes only one of them: that one wins and both are saved in agreement. A step already saved with the two in conflict runs as its `sendMode`; a save that leaves its action, network and both keys as they are keeps them as saved, a new network or action is refused until they agree, and the editor shows a warning with a one-click fix. The same key is on Transfer Native Token, Transfer ERC20 Token, Approve ERC20 Token, Batch Write Contract and protocol write actions. On Batch Write Contract only `"transaction"` is accepted for now; `"private-relay"` is refused at save, and so is `usePrivateMempool: true` unless the network is known to have no private relay (a templated network counts as unknown), except on a step already saved that way. Such a step, saved with `usePrivateMempool: true` and no `sendMode`, runs as before: through the relay where the network has one, else publicly (on a relay that refuses `eth_call`, such as Flashbots Protect, it fails before sending unless `strict: false` with Simulate at Latest; see [Send as](#send-as)). |
| Target blocks | `bundleBlocks` | Send as Bundle or Bundle and public only: a whole number from 1 to 5 (or its text), default 3. No templates. |
| Builders | `bundleBuilders` | Send as Bundle or Bundle and public only: an array of builder names from the network's `bundleBuilders` in the [Chains API](/api/chains), up to 16 (lowercase letters, digits and hyphens, starting with a letter or digit, up to 32 characters each), no templates. Left out (or an empty array), every builder gets the bundle. |
| Tip increase per block (%) | `bundleTipIncreasePercent` | Send as Bundle or Bundle and public only: a whole number from 0 to 100 (or its text), default 0. No templates. |
| Not before | `notBefore` | Send as Bundle or Bundle and public only, optional: unix seconds (a number or its text) or an ISO 8601 date with a time zone. Templates allowed. A 13-, 16- or 19-digit value is refused (milliseconds, microseconds, nanoseconds). Only on networks with fixed slots, such as Ethereum. |
| If not included | `bundleFallback` | Send as Bundle only: `"stop"` (default) or `"public"`. No templates. Accepted and ignored with Bundle and public. |
| Send ahead (blocks) | `sendAheadBlocks` | Send as Bundle or Bundle and public, with `notBefore` only: a whole number from 0 to 3 (or its text), default 0. No templates. With `bundleBlocks`, at most 5. |
| Fail workflow on error | `failOnError` | `true` or `false` (or `"true"` / `"false"`), on by default. Off softens a failed write into `success: true` with `error` set. Anything else, a template included, is refused at save, unless the step already holds it (see [On/off toggles](/workflows/templating#onoff-toggles)); a value kept that way runs as off only when it resolves to `false`. |
| Priority Fee (gwei) | `priorityFeeGwei` | plain decimal string in gwei (e.g. `"3"`), optional. Greater than 0, at most 10000, at most 9 decimal places. Templates are allowed. Empty uses the network default. A value that is set but not valid (for example `"abc"`, `"0x5"`, `"1e3"`, `"0"`) fails the step before anything is sent. The editor disables the field while the node would be sponsored. When set, the node is never gas-sponsored and pays gas from the sending wallet. See [Priority Fee](/wallet-management/gas#priority-fee). |
| Max Fee (gwei) | `maxFeeGwei` | plain decimal string in gwei (e.g. `"50"`), optional. Same format rules as `priorityFeeGwei`, and at least the priority fee when both are set. Empty means no cap. Higher fees are lowered to the cap; a cap below the next block's base fee fails the step before anything is sent (softened when `failOnError` is off); with Send as Bundle only a run about to send for the next block checks it, so a run that waits or sends ahead does not fail on it. The editor disables the field while the node would be sponsored. When set, the node is never gas-sponsored and pays gas from the sending wallet. See [Max Fee](/wallet-management/gas#max-fee). |
| Sponsor gas | `sponsorGas` | `true` or `false` (or `"true"` / `"false"`), on by default. Off always pays gas from your own wallet. Anything else, a template included, is refused at save, unless the step already holds it (see [On/off toggles](/workflows/templating#onoff-toggles)); a value kept that way runs as off only when it resolves to `false`. |
| Simulate at | `simulateAt` | `"latest"` (default) or `"next-block"`. See [Simulate at the next block](#simulate-at-the-next-block). |
| Next block timestamp offset (seconds) | `simulateTimestampOffsetSec` | The block time (slot length) used to predict the next block's time: a whole number from 1 to 60. Empty uses the network's block time. On Ethereum, Ethereum Sepolia and Ethereum Hoodi it is only a minimum over the fixed 12-second slot. Read only when `simulateAt` is `"next-block"` (any letter case). Read Contract and Batch Write Contract take the same two keys. |

See the [generic web3 write-contract example](/api/workflows#generic-web3-write-contract-example-manual-trigger) in the Workflows API docs for a full working request body.

---

## Transfer Native Token

Send native tokens from your Turnkey wallet to a recipient address. On EVM networks this sends ETH, MATIC, or the chain's native asset. On Solana networks this sends SOL.

**Inputs:** Network, Send as (only on networks with a private relay; see [Send as](#send-as)), Amount, Recipient Address, Gas Limit, Sponsor gas (optional, in Advanced section; EVM only)

**Outputs:** `success`, `transactionHash`, `transactionLink`, `gasUsed` (total fee in wei on EVM, lamports on Solana), `gasUsedUnits` and `effectiveGasPrice` on Solana (compute-unit metadata), `error`

**When to use:** Refill bot wallets, distribute funds, automate payroll.

**Gas Configuration:** On EVM networks you can optionally set a custom Gas Limit Multiplier in the Advanced section. See [Gas Management](/wallet-management/gas) for details. Solana uses lamport fees and compute units instead of EVM gas limits.

**Note:** On EVM, `gasUsed` is the total transaction cost in wei (gas units x effective gas price). On Solana, `gasUsed` is the total lamport fee (base signature fee plus priority fee from consumed compute units).

---

## Transfer ERC20 Token

Send ERC20 tokens from your Turnkey wallet to a recipient address.

**Inputs:** Network, Send as (only on networks with a private relay; see [Send as](#send-as)), Token, Amount, Recipient Address, Gas Limit, Sponsor gas (optional, in Advanced section)

**Outputs:** `success`, `transactionHash`, `transactionLink`, `gasUsed` (total gas cost in wei), `amount`, `symbol`, `recipient`, `error`

**When to use:** Distribute tokens, move funds between wallets, automate token transfers based on conditions.

**Gas Configuration:** Optionally set a custom Gas Limit Multiplier in the Advanced section to override the chain default. See [Gas Management](/wallet-management/gas) for details.

**Note:** The `gasUsed` output represents the total transaction cost in wei (gas units × effective gas price), not just the number of gas units consumed.

---

## Transfer SPL Token

Send SPL tokens on Solana from your Turnkey wallet to a recipient address. If the recipient does not yet have an associated token account for the mint, KeeperHub creates one and reserves the rent-exempt minimum from your SOL balance.

**Inputs:** Network (Solana mainnet or devnet), Mint address, Amount, Recipient address

**Outputs:** `success`, `transactionHash`, `transactionLink`, `gasUsed` (total lamport fee), `gasUsedUnits`, `effectiveGasPrice`, `amount`, `mint`, `decimals`, `recipient`, `recipientTokenAccount`, `createdRecipientAccount`, `error`

**When to use:** Distribute SPL tokens, automate treasury payouts on Solana, or move tokens between wallets on Solana networks.

---

## Approve ERC20 Token

Grant spending permission to a spender contract, allowing it to transfer ERC20 tokens on behalf of your Turnkey wallet. This is required before using DEX aggregators, DeFi protocols, or any contract that needs to move tokens from your wallet.

**Inputs:** Network, Send as (only on networks with a private relay; see [Send as](#send-as)), Token, Spender Address, Amount, Gas Limit, Sponsor gas (optional, in Advanced section)

**Outputs:** `success`, `transactionHash`, `transactionLink`, `gasUsed` (total gas cost in wei), `approvedAmount` (human-readable or "unlimited"), `spender`, `symbol`, `error`

**When to use:** Enable DeFi interactions (swaps, deposits, lending), automate approval management, set up bot wallets for protocol operations.

**Amount Options:**
- Exact amount (e.g., "100.50") - approve only the specified amount
- "max" or "unlimited" - approve unlimited spending (max uint256)

An approval of a stablecoin above the per-transaction stablecoin limit is refused, whoever the spender is, so "max" works only for other tokens. For a stablecoin, approve the amount the next step spends.

**Gas Configuration:** Optionally set a custom Gas Limit Multiplier in the Advanced section to override the chain default. See [Gas Management](/wallet-management/gas) for details.

**Note:** The `gasUsed` output represents the total transaction cost in wei (gas units × effective gas price), not just the number of gas units consumed.

**Example workflow:**
```
Schedule (daily)
  -> Check ERC20 Allowance: owner={{walletAddress}}, spender={{routerAddress}}
  -> Condition: allowanceRaw < 1000000000
  -> Approve ERC20 Token: spender={{routerAddress}}, amount="max"
  -> Discord: "Router approval refreshed"
```

---

## Sign Typed Data (EIP-712)

Sign a [Snapshot](https://snapshot.box) vote with your organization's wallet. The action only signs: send the signature to Snapshot in a later step. Other kinds of typed data are refused with the code `VALIDATION`. To ask for another kind, contact KeeperHub support.

**Inputs:** EIP-712 Typed Data (JSON with `domain`, `types`, `primaryType`, and `message`)

**Outputs:** `success`, `signature` (65-byte 0x-prefixed signature), `signer` (checksummed signer address), `error`, `code` (`VALIDATION`, `NO_WALLET`, `POLICY_BLOCKED`, `UPSTREAM`, or `UNKNOWN`)

**When to use:** Cast an off-chain governance vote from a workflow.

The vote has to match the format below exactly: the same domain, and the same fields in the same order. All eight message fields are required, but `reason`, `app` and `metadata` may be empty text. Leave out any other field, such as `privacy`.

The type of `choice` depends on the voting system of the proposal:

| Voting system | Type of `choice` | Example |
|---|---|---|
| Single choice, basic | `uint32` | `1` |
| Approval, ranked choice, Copeland | `uint32[]` | `[2, 1]` |
| Weighted, quadratic | `string` | `"{\"1\": 60, \"2\": 40}"` |
| Private (encrypted) | `string` | The choice, encrypted before this step |

For another voting system, change both the type of `choice` in `types` and its value in `message`.

**Example workflow:**

1. **Run Code** builds the vote once, so the signed timestamp and the sent one are the same. `from` is the address of your organization's wallet (EOA), written as the wallet page shows it. A Safe cannot vote this way.

```javascript
return {
  domain: { name: "snapshot", version: "0.1.4" },
  types: {
    Vote: [
      { name: "from", type: "string" },
      { name: "space", type: "string" },
      { name: "timestamp", type: "uint64" },
      { name: "proposal", type: "string" },
      { name: "choice", type: "uint32" },
      { name: "reason", type: "string" },
      { name: "app", type: "string" },
      { name: "metadata", type: "string" },
    ],
  },
  message: {
    from: "0xYourOrganizationWallet",
    space: "example.eth",
    timestamp: Math.floor(Date.now() / 1000),
    proposal: "0xProposalId",
    choice: 1,
    reason: "",
    app: "",
    metadata: "{}",
  },
};
```

2. **Sign Typed Data** signs it:

```
{
  "domain": {{@vote:Run Code.result.domain}},
  "types": {{@vote:Run Code.result.types}},
  "primaryType": "Vote",
  "message": {{@vote:Run Code.result.message}}
}
```

3. **HTTP Request** sends a `POST` to Snapshot's sequencer, `https://seq.snapshot.org`, with the header `{"Content-Type": "application/json"}`. The body leaves out `primaryType`:

```
{
  "address": "{{@sign:Sign Typed Data.signer}}",
  "sig": "{{@sign:Sign Typed Data.signature}}",
  "data": {{@vote:Run Code.result}}
}
```

---

## Check ERC20 Allowance

Check the current ERC20 token spending allowance that an owner has granted to a spender address. This is a read-only operation that does not require credentials.

**Inputs:** Network, Token, Owner Address, Spender Address

**Outputs:** `success`, `allowance` (human-readable), `allowanceRaw` (wei string), `symbol`, `error`

**When to use:** Monitor approval status before operations, audit token permissions, trigger approval renewals when allowance drops below threshold.

**Example workflow:**
```
Schedule (every hour)
  -> Check ERC20 Allowance: owner={{treasuryWallet}}, spender={{dexRouter}}
  -> Condition: allowanceRaw < 100000000000000000000
  -> Approve ERC20 Token: amount="1000"
  -> SendGrid: "DEX router approval renewed to 1000 tokens"
```

---

## Decode Calldata

Decode raw transaction calldata into human-readable function calls with parameter names and values. Uses a cascading strategy: manual ABI, block explorer lookup, 4byte.directory, then selector-only fallback.

**Inputs:** Calldata (hex string), Contract Address (optional), Network (optional), ABI Override (optional, advanced)

**Outputs:** `success`, `selector`, `functionName`, `functionSignature`, `parameters` (array with name/type/value), `decodingSource`, `error`

**When to use:** Analyze pending transactions before execution, audit governance proposals, inspect multisig queue items, feed decoded data into risk assessment.

This is a security-critical action (`maxRetries = 0`). On error, it fails rather than retrying.

**Example workflow:**
```
Webhook (receives pending tx)
  -> Decode Calldata: {{Trigger.calldata}}
  -> Condition: functionName == "transferOwnership"
  -> Discord: "ALERT: Ownership transfer detected"
```

---

## Assess Transaction Risk

AI-powered risk assessment that combines built-in DeFi security rules with OpenAI analysis. Produces a risk score (0-100) and detailed risk factors.

**Inputs:** Transaction Calldata, Contract Address (optional), Transaction Value in ETH (optional), Chain (optional), Sender Address (optional)

**Outputs:** `success`, `riskLevel` (low/medium/high/critical), `riskScore` (0-100), `factors` (array of risk descriptions), `decodedFunction`, `reasoning`, `error`

**How it works:**

1. Auto-decodes calldata internally (no need for a separate Decode Calldata step)
2. Runs built-in rules across 4 categories:
   - **Approval risks** -- Unlimited approvals (MAX_UINT256), setApprovalForAll
   - **Privileged operations** -- transferOwnership, upgradeTo, selfdestruct
   - **Value risks** -- Large ETH transfers (>10 ETH)
   - **Interaction risks** -- Zero address targets, unknown selectors, generic execution patterns
3. Critical rule match short-circuits without AI call
4. Otherwise, enhances assessment with GPT-4o Mini (3s timeout)
5. Combines rule-based and AI findings, taking the higher risk level

**Fail-closed policy:** If the AI call fails or times out, the risk level is elevated (not lowered). This is a security-critical action (`maxRetries = 0`).

**When to use:** Guard transactions before execution, score governance proposals, audit multisig queues, build security monitoring workflows.

**Example workflow -- Transaction Guardian:**
```
Webhook (receives pending tx from multisig)
  -> Assess Transaction Risk: {{Trigger.calldata}}
  -> Condition: riskLevel == "critical" OR riskLevel == "high"
    -> YES: Discord #security-alerts: "HIGH RISK TX: {{AssessRisk.reasoning}}"
    -> NO: Discord #operations: "TX approved ({{AssessRisk.riskLevel}})"
```

**Example workflow -- Approval Monitor:**
```
Schedule (every 15 min)
  -> Read Contract: getApprovalQueue()
  -> Assess Transaction Risk: {{ReadContract.result.calldata}}
  -> Condition: riskScore > 50
  -> SendGrid: "Review required: risk score {{AssessRisk.riskScore}}"
```
