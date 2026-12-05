---
title: "Hyperliquid action reference"
description: "Action types, configuration fields and outputs for the Hyperliquid integration."
---

# Hyperliquid action reference

> This page is generated from the plugin registry. Do not edit it by hand.

Read-only wrappers over the Hyperliquid Info REST API for vault operator reporting, validator monitoring, and account state queries.

For guidance and examples see the [Hyperliquid guide](/plugins/hyperliquid).

Set `actionType` in a node's config to the action type shown under each heading. See the [workflow definition](/workflows/definition) page for the node format.

Read actions return the value under `result`: a single unnamed output is `result`, a named one is `result.<name>`, and several outputs are `result.<name>` each. Reference it as `{{@nodeId:Label.result}}`. Integer Solidity types are passed as decimal strings.

| Action | Action type |
| --- | --- |
| Get Clearinghouse State | `hyperliquid/clearinghouse-state` |
| Get Vault Details | `hyperliquid/vault-details` |
| Get Validator Summaries | `hyperliquid/validator-summaries` |
| Get Funding History | `hyperliquid/funding-history` |
| Get Spot Deploy State | `hyperliquid/spot-deploy-state` |
| Get Referral State | `hyperliquid/referral` |
| Get Sub-Accounts | `hyperliquid/sub-accounts` |
| Get Active Asset Data | `hyperliquid/active-asset-data` |

## Get Clearinghouse State

Action type: `hyperliquid/clearinghouse-state`. Connection: not required.

Get a user's perpetuals account summary including open positions, margin details, and account value.

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `user` | `string` | Yes |  |  | User Address. |
| `dex` | `string` | No |  |  | Builder DEX. Leave empty for the standard Hyperliquid perpetuals exchange. Only set for builder-deployed perp DEXes (HIP-3). |

### Outputs

| Output | Description |
| --- | --- |
| `success` | Whether the query succeeded |
| `data` | Clearinghouse state JSON: marginSummary, assetPositions, withdrawable, time |
| `error` | Error message if the query failed |

## Get Vault Details

Action type: `hyperliquid/vault-details`. Connection: not required.

Get vault metadata including name, leader, portfolio history, APR, followers, and equity allocation.

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `vaultAddress` | `string` | Yes |  |  | Vault Address. |
| `user` | `string` | No |  |  | User Address. Optional user address. If provided, the response includes the user's relationship to the vault (e.g. follower equity). |

### Outputs

| Output | Description |
| --- | --- |
| `success` | Whether the query succeeded |
| `data` | Vault details JSON: name, leader, vaultAddress, portfolio, apr, followers, relationship |
| `error` | Error message if the query failed |

## Get Validator Summaries

Action type: `hyperliquid/validator-summaries`. Connection: not required.

Get summaries for all Hyperliquid validators including stake, jailed status, commission, and uptime statistics.

### Inputs

This action takes no configuration fields.

### Outputs

| Output | Description |
| --- | --- |
| `success` | Whether the query succeeded |
| `data` | Array of validator summaries with validator, signer, name, stake, isJailed, isActive, commission, stats |
| `error` | Error message if the query failed |

## Get Funding History

Action type: `hyperliquid/funding-history`. Connection: not required.

Get historical funding rate records for a coin between two timestamps.

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `coin` | `string` | Yes |  |  | Coin. |
| `startTime` | `string` | Yes |  |  | Start Time (ms). |
| `endTime` | `string` | No |  |  | End Time (ms). Optional end of the funding window. Defaults to the latest record if omitted. |

### Outputs

| Output | Description |
| --- | --- |
| `success` | Whether the query succeeded |
| `data` | Array of funding records: coin, fundingRate, premium, time (ms) |
| `error` | Error message if the query failed |

## Get Spot Deploy State

Action type: `hyperliquid/spot-deploy-state`. Connection: not required.

Get spot token deployment auction state and gas auction details for a user.

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `user` | `string` | Yes |  |  | User Address. |

### Outputs

| Output | Description |
| --- | --- |
| `success` | Whether the query succeeded |
| `data` | Spot deploy state JSON: states (token deployments), gasAuction (start, duration, gas params) |
| `error` | Error message if the query failed |

## Get Referral State

Action type: `hyperliquid/referral`. Connection: not required.

Get referral status, cumulative volume, claimed and unclaimed rewards, and referee list for a user.

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `user` | `string` | Yes |  |  | User Address. |

### Outputs

| Output | Description |
| --- | --- |
| `success` | Whether the query succeeded |
| `data` | Referral JSON: referredBy, cumVlm, unclaimedRewards, claimedRewards, builderRewards, referrerState |
| `error` | Error message if the query failed |

## Get Sub-Accounts

Action type: `hyperliquid/sub-accounts`. Connection: not required.

Get all sub-accounts for a master user, including names, addresses, and per-subaccount clearinghouse state.

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `user` | `string` | Yes |  |  | Master Address. |

### Outputs

| Output | Description |
| --- | --- |
| `success` | Whether the query succeeded |
| `data` | Array of sub-accounts with name, subAccountUser, master, and clearinghouseState |
| `error` | Error message if the query failed |

## Get Active Asset Data

Action type: `hyperliquid/active-asset-data`. Connection: not required.

Get a user's active asset context for a coin: leverage settings, max trade sizes, available balance, and mark price.

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `user` | `string` | Yes |  |  | User Address. |
| `coin` | `string` | Yes |  |  | Coin. |

### Outputs

| Output | Description |
| --- | --- |
| `success` | Whether the query succeeded |
| `data` | Active asset data JSON: user, coin, leverage, maxTradeSzs, availableToTrade, markPx |
| `error` | Error message if the query failed |
