---
title: "Chains API"
description: "KeeperHub Chains API - list supported blockchain networks and fetch contract ABIs."
---

# Chains API

Access supported blockchain networks and contract information.

## List Chains

```http
GET /api/chains
```

Returns all supported blockchain networks. The catalog is public, so this
endpoint answers with or without a credential. To confirm an API key is valid,
call `GET /api/keys` instead. See
[Checking a key works](/api/authentication#checking-a-key-works).

### Query Parameters

| Parameter | Type | Description |
|-----------|------|-------------|
| `includeDisabled` | boolean | Include disabled chains (default: false) |

### Response

Returns a bare JSON array of chain objects. The response is not wrapped in a `data` envelope.

```json
[
  {
    "id": "chain_1",
    "chainId": 1,
    "name": "Ethereum Mainnet",
    "symbol": "ETH",
    "chainType": "evm",
    "explorerUrl": "https://etherscan.io",
    "explorerAddressPath": "/address/",
    "explorerApiUrl": "https://api.etherscan.io",
    "explorerApiType": "etherscan",
    "isTestnet": false,
    "isEnabled": true,
    "usePrivateMempoolRpc": false,
    "bundleBuilders": ["flashbots", "buildernet", "titan"],
    "tipLimitGwei": 500,
    "bundleBuilderOf": {
      "flashbots": "buildernet",
      "buildernet": "buildernet",
      "titan": "titan"
    },
    "bundleBuilderShares": {
      "measuredAt": "2026-11-28T03:20:41.000Z",
      "shares": { "buildernet": 0.24, "titan": 0.5 }
    }
  },
  {
    "id": "chain_2",
    "chainId": 11155111,
    "name": "Sepolia",
    "symbol": "ETH",
    "chainType": "evm",
    "explorerUrl": "https://sepolia.etherscan.io",
    "explorerAddressPath": "/address/",
    "explorerApiUrl": "https://api-sepolia.etherscan.io",
    "explorerApiType": "etherscan",
    "isTestnet": true,
    "isEnabled": true,
    "usePrivateMempoolRpc": false,
    "bundleBuilders": [],
    "tipLimitGwei": 500,
    "bundleBuilderOf": {},
    "bundleBuilderShares": null
  }
]
```

### Response Fields

| Field | Type | Description |
|-------|------|-------------|
| `id` | string | Internal chain identifier |
| `chainId` | number | Numeric EVM chain ID (or Solana network ID) |
| `name` | string | Human-readable chain name |
| `symbol` | string | Native token symbol |
| `chainType` | string | `evm` or `solana` (see below) |
| `explorerUrl` | string \| null | Block explorer base URL |
| `explorerAddressPath` | string \| null | Path segment appended to `explorerUrl` for address links |
| `explorerApiUrl` | string \| null | Explorer API base URL for ABI / verification lookups |
| `explorerApiType` | string \| null | Explorer API family (e.g. `etherscan`, `blockscout`) |
| `isTestnet` | boolean | Whether this chain is a testnet |
| `isEnabled` | boolean | Whether the chain is currently available for workflow execution |
| `usePrivateMempoolRpc` | boolean | Whether this chain offers a configured private relay (Flashbots Protect): `true` only when the relay is switched on and its URL is set. This does not enable private routing by default. |
| `bundleBuilders` | string[] | Names of the block builders that take transaction bundles on this chain, in KeeperHub's order (never their URLs): the builders Send as Bundle can send to. Empty on chains without them. |
| `tipLimitGwei` | number \| null | The highest priority fee (tip), in gwei, that KeeperHub's gas estimate picks on this chain. A bundle step's rising tips stop there too (see [Send as Bundle](/plugins/web3#send-as-bundle)). |
| `bundleBuilderOf` | object | The builder each `bundleBuilders` name reaches, the key to look up in `bundleBuilderShares.shares`: `flashbots` and `beaverbuild` both forward bundles into `buildernet`, so BuilderNet's blocks stay reachable while any of the three is picked. It lists only builders that can get a share, so every builder it names can be looked up in `shares` (missing there only when no measurement covers it yet, such as a builder added since the last one). A name it leaves out reaches no builder that gets a share: one not measured, or one known only by the tag it writes into its blocks (today `btcs`). Empty on chains without builders or whose builders are not measured. |
| `bundleBuilderShares` | object \| null | For information only: the share of blocks each builder built, measured daily. The sample is about 600 blocks: every 12th block of the 24 hours (7,200 blocks) up to the last finalized block when the job ran (about 03:17 UTC). The rest are blocks that validators built themselves, blocks from other builders, and blocks that could not be matched to a listed builder. `measuredAt` is when the daily job measured the shares (ISO 8601). `shares` maps a builder (not a `bundleBuilders` name; see `bundleBuilderOf`) to a fraction from 0 to 1, rounded to 4 decimals. Several names can reach the same builder, so count each builder once. Only builders recognized by their fee recipient get a share: a builder known only by the tag it writes into its blocks (today `btcs`, which has no fee recipient of its own) gets none, since any builder can write that tag. A builder missing from `shares` is not measured. `null` on chains without builders or without a measurement in the last 30 days. It is not a chance of inclusion and does not change which builders get a bundle. A bundle can land only in blocks built by a builder that got it; unticking a builder gives up its blocks, unless another ticked name reaches the same builder. |

RPC endpoint URLs (`defaultPrimaryRpc`, `defaultFallbackRpc`) are not returned by this endpoint. They may embed provider API keys and are read server-side only; To use endpoints of your own, add them in your organization's [RPC endpoints](/users-teams-orgs/rpc-endpoints).

### Private Mempool Capability

`usePrivateMempoolRpc` describes a chain capability, not the route used by a
specific transaction. A `true` value lists Private relay in the Send as field
of workflow write actions (see [Send as](/plugins/web3#send-as)). Choosing it
stores `sendMode: "private-relay"`, together with `usePrivateMempool: true` for
older readers; a save that sends `sendMode` alone gets `usePrivateMempool`
written beside it. Programmatic workflow definitions can send either key; a
config with `usePrivateMempool: true` and no `sendMode` sends through the relay
on a chain that has one and to the public mempool elsewhere (never sponsored),
as it always did. New values of `usePrivateMempool` must be booleans; an older
stored value that is not a boolean (such as the text `"false"`) is read the
same way; `usePrivateMempool: null` counts as unset, as `sendMode: null` does. Any `sendMode` other
than `"transaction"`, `"private-relay"`, `"bundle"` or `"bundle-and-public"` is refused (the two
bundle modes only on Write Contract; see below). When both keys are sent
they must agree (`true` with `"private-relay"`, `false` with `"transaction"`,
`"bundle"` or `"bundle-and-public"`), except on an update that changes only one of them: that key wins, and both are
saved in agreement. To change the route, set `sendMode`. Saving
`"private-relay"` on a chain where this value is `false` is refused.

Private routing is strict by default: when the private RPC is available, its
public fallback is removed, and a step with `sendMode: "private-relay"` on a
chain without a relay fails before anything is sent (for example a network set
by a template). Set
`strict: false` only when falling back to the public mempool is acceptable;
the send itself can then go to the public mempool. See
[Send as](/plugins/web3#send-as) for exactly when it falls back. A relay that
serves another chain is always refused, `strict: false` included. Saving a
workflow again is allowed while a step's network and Send as are unchanged.

Private-mempool writes are not gas sponsored because Turnkey sponsorship uses
its own broadcast path. The direct node-execution API takes `sendMode`,
`usePrivateMempool` and `strict` in a write action's config, runs the same
Send as checks as a workflow save, and answers 400 with the first problem
found. The contract-call and transfer execution endpoints and the MCP execute
tools take no `sendMode` and always send normally.

### Block Builders

`bundleBuilders` lists the chain's block builders that take bundles. A Write
Contract step with Send as Bundle (`sendMode: "bundle"`) or Bundle and public
(`sendMode: "bundle-and-public"`) sends its bundle to them; see [Send as Bundle](/plugins/web3#send-as-bundle). Each builder
KeeperHub knows takes bundles, single signed transactions, or both: a builder
that only takes single transactions is not listed here and never gets a
bundle, and one that only takes bundles never gets the single transaction a
next-block send also sends to builders (see
[Simulate at the next block](/plugins/web3#simulate-at-the-next-block)). The
Ethereum builders listed by default take bundles only. Bundle is offered only where the
list is not empty, and only to organizations where bundles are turned on
(`bundleSendEnabled` in `GET /api/features`). A step's `bundleBuilders` setting
takes names from this list; a name not on it is refused at save. Saving a
bundle step on a chain with an empty list is refused. The direct node-execution
API refuses `"bundle"`: bundles only run in a workflow's Write Contract step.
Every builder that gets a bundle receives its fully signed transactions and
sees their calldata; the bundle rules (no reverting transaction, no block before
Not before) hold only for builders that follow them (see
[What builders can do](/plugins/web3#what-builders-can-do)).

For operators: a chain's builders come from `builderRpcUrls` in its entry of
the chain configuration (the `CHAIN_RPC_CONFIG` environment variable on a
self-hosted install), an object keyed by builder name (lowercase letters,
digits and dashes). Each value is either a plain URL, which takes single
signed transactions only, or `{ "url": "...", "methods": [...] }` with
`"bundle"`, `"raw"` (single signed transactions) or both. URLs must be https,
or http to `localhost` or `127.0.0.1` for local testing. Ethereum has default
builders that take bundles only. An entry under a default builder's name
overrides it in place: with `methods` it replaces it as written; as a plain
URL (or without `methods`) it keeps taking bundles, also takes single
transactions, and the URL is used for both. Where a builder takes single
transactions at another URL than its bundles (Flashbots Protect is not the
Flashbots bundle relay, for example), add that URL under another name, such
as `flashbots-protect`, instead. An empty URL removes a default. Other
entries follow the defaults, in the order configured. List only builders you
trust: each one gets every bundle's signed transactions.

An entry not in this format is skipped, with only a warning in the log of the
chain seed: an uppercase name, http to a host that is not local, or `methods`
naming neither `bundle` nor `raw` (empty, or misspelled). Under a default builder's
name, that also removes the default builder from bundles. Bundles go to at
most the first 16 builders that take them.

Neither this chain capability nor a saved workflow setting confirms that a
specific transaction used a private route. Workflow Write Contract and Batch
Write Contract steps report it in their `route` and `included` outputs; see
[Write Contract](/plugins/web3#write-contract).

### Chain Types

| Type | Description |
|------|-------------|
| `evm` | Ethereum Virtual Machine compatible |
| `solana` | Solana network |

## Chain Identifiers

KeeperHub action and execute endpoints accept either of two equivalent fields for selecting the target chain:

- `chainId` (canonical): the numeric chain ID. Send a number or a stringified number. Examples: `1`, `8453`, `11155111`.
- `network` (deprecated alias): same field, retained for backward compatibility. In addition to numeric chain IDs, it resolves the common chain names below.

Prefer `chainId` in new clients. Both fields produce identical behavior; passing both is treated as `chainId` winning.

### Accepted Chain Names

These string aliases are normalized to the numeric chain ID before routing. Names are case-insensitive.

| Name aliases | chainId | Network |
|---|---|---|
| `mainnet`, `ethereum`, `eth-mainnet`, `ethereum-mainnet` | 1 | Ethereum Mainnet |
| `sepolia`, `eth-sepolia`, `sepolia-testnet` | 11155111 | Ethereum Sepolia |
| `hoodi`, `eth-hoodi`, `hoodi-testnet` | 560048 | Ethereum Hoodi |
| `base`, `base-mainnet` | 8453 | Base |
| `base-sepolia`, `base-testnet` | 84532 | Base Sepolia |
| `tempo`, `tempo-mainnet` | 4217 | Tempo |
| `tempo-testnet` | 42431 | Tempo Testnet |
| `hyperevm`, `hyperevm-mainnet` | 999 | HyperEVM |
| `solana`, `solana-mainnet` | 101 | Solana |
| `solana-devnet`, `solana-testnet` | 103 | Solana Devnet |

Numeric chain IDs (as number or string) are accepted on every chain, including any chain present in `GET /api/chains` that does not appear in the alias table above.

## Fetch Contract ABI

```http
GET /api/chains/{chainId}/abi?address={contractAddress}
```

Fetches the ABI for a verified contract from the block explorer. The `{chainId}` path parameter is the numeric chain ID (e.g., `1`, `8453`, `11155111`), not a chain name and not the internal `id` field from `GET /api/chains`.

### Query Parameters

| Parameter | Type | Description |
|-----------|------|-------------|
| `address` | string | Contract address (required) |

### Response

```json
{
  "success": true,
  "abi": [
    {
      "type": "function",
      "name": "balanceOf",
      "inputs": [{"name": "account", "type": "address"}],
      "outputs": [{"name": "", "type": "uint256"}]
    }
  ],
  "explorerUrl": "https://etherscan.io"
}
```
