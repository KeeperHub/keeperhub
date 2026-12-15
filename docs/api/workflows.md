---
title: "Workflows API"
description: "KeeperHub Workflows API - create, read, update, delete, and execute workflows."
---

# Workflows API

Manage workflows programmatically.

## List Workflows

```http
GET /api/workflows
```

Returns workflows for the authenticated user (session) or organization (API key).
Returns every workflow unless `limit` is supplied.

### Query Parameters

| Parameter | Type | Description |
|-----------|------|-------------|
| `projectId` | string | Optional. Filter workflows by project ID |
| `tagId` | string | Optional. Filter workflows by tag ID |
| `key` | string | Optional. Return only the workflow whose key equals this value |
| `keyPrefix` | string | Optional. Return only workflows whose key starts with this value. `%` and `_` match themselves |
| `limit` | number | Optional. Page size, 1 to 200. Omit for the complete list |
| `offset` | number | Optional. Rows to skip, from 0. Requires `limit` |

`limit` must be a whole number from 1 to 200. `offset` must be a whole number of
0 or more, because offset 0 is the first page. Values outside those ranges,
values that are not plain decimal integers (`0x1f4`, `1e2`, `%205`), and `offset`
supplied without `limit` are each rejected with `400 invalid_input`.

A page is never silently shortened. Asking for more than the maximum page size
is rejected rather than trimmed, so a response holding fewer rows than `limit`
always means the end of the list. Page by requesting successive offsets until
that happens.

The body is a bare JSON array whether or not `limit` is supplied.

### Example

```http
GET /api/workflows?projectId=proj_123&tagId=tag_456
```

### Response

```json
[
  {
    "id": "wm3k8nq7xcz2jv4hpbtd5",
    "name": "My Workflow",
    "description": "Monitors ETH balance",
    "key": "acme/eth-balance-monitor",
    "visibility": "private",
    "nodes": [],
    "edges": [],
    "createdAt": "2024-01-01T00:00:00Z",
    "updatedAt": "2024-01-01T00:00:00Z",
    "walletId": "wallet_...",
    "fallbackWalletId": null
  }
]
```

`walletId` and `fallbackWalletId` are the [wallet the workflow signs with](#workflow-wallet) and its fallback: the primary and `null` until an owner or admin picks others, and both `null` while the organization has no wallet.

## Get Workflow

```http
GET /api/workflows/{workflowId}
```

Returns a single workflow by ID.

### Response

```json
{
  "id": "wm3k8nq7xcz2jv4hpbtd5",
  "name": "My Workflow",
  "description": "Monitors ETH balance",
  "visibility": "private",
  "nodes": [...],
  "edges": [...],
  "publicTags": [
    {
      "id": "tag_1",
      "name": "DeFi",
      "slug": "defi"
    }
  ],
  "createdAt": "2024-01-01T00:00:00Z",
  "updatedAt": "2024-01-01T00:00:00Z",
  "isOwner": true,
  "walletId": "wallet_...",
  "fallbackWalletId": null
}
```

Public workflows include a `publicTags` array showing all assigned tags. `walletId` and `fallbackWalletId` are given as in [List Workflows](#list-workflows) to members of the workflow's organization, and left out for other viewers.

## Create Workflow

```http
POST /api/workflows/create
```

### Request Body

```json
{
  "name": "New Workflow",
  "description": "Optional description",
  "key": "acme/new-workflow",
  "projectId": "proj_123",
  "nodes": [
    {
      "id": "trigger",
      "type": "trigger",
      "data": {
        "label": "Schedule Trigger",
        "config": { "triggerType": "Schedule", "scheduleCron": "*/30 * * * *" }
      }
    },
    {
      "id": "supply-aave",
      "type": "action",
      "data": {
        "label": "Supply USDC to Aave",
        "config": {
          "actionType": "aave-v3/supply",
          "network": "8453",
          "asset": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
          "amount": "100000000",
          "onBehalfOf": "0x0000000000000000000000000000000000000000"
        }
      }
    }
  ],
  "edges": [
    {
      "id": "trigger->supply-aave",
      "source": "trigger",
      "target": "supply-aave"
    }
  ]
}
```

> **Note on Node Format:** For action nodes, set the outer `type` to `"action"` and place the plugin slug in `config.actionType`. The `data` object contains `label` and `config`; `status` and `position` are optional and auto-assigned by the API if omitted. Trigger nodes use outer `type: "trigger"` with `config.triggerType` set to the Pascal-case trigger name.
>
> The server normalizes the request before persisting it, so the saved node will also include an inner `data.type` field set to the kind discriminator (`"trigger"` or `"action"`). You do not need to send `data.type` yourself; if you do, it must match the outer `type`. As a convenience, sending the plugin slug at the outer `type` (for example `"type": "aave-v3/supply"`) is also accepted, and the server rewrites it into `config.actionType` during normalization.

`name`, `nodes`, and `edges` are required. `description`, `projectId`, `tagId`, and `enabled` are optional. `projectId` assigns the workflow to a [project](/api/projects); `tagId` assigns it to an organization tag for categorization; `enabled` (boolean) controls whether the workflow is active on creation.

### Generic web3 write-contract example (Manual trigger)

Named-protocol actions (`aave-v3/supply`, etc.) hide most of the plumbing behind protocol-aware config keys. When you want to call an arbitrary contract that isn't in the [plugin catalog](/plugins/web3), use the generic `web3/write-contract` action. The trap is that the UI labels ("Function", "Function Arguments") don't line up 1:1 with the API field names, and `functionArgs` is a **JSON-encoded array string**, not a raw array. The full config shape:

```json
{
  "name": "Release escrow on Sepolia",
  "nodes": [
    {
      "id": "trigger-1",
      "type": "trigger",
      "data": {
        "label": "Manual",
        "config": { "triggerType": "Manual" }
      }
    },
    {
      "id": "step-1",
      "type": "action",
      "data": {
        "label": "Release Escrow",
        "config": {
          "actionType": "web3/write-contract",
          "network": "11155111",
          "web3Connection": "default",
          "contractAddress": "0x599869cef2e4c52e2c9074caaf8f9fb0cb191776",
          "abi": "[{\"type\":\"function\",\"name\":\"release\",\"stateMutability\":\"nonpayable\",\"inputs\":[{\"name\":\"depositId\",\"type\":\"bytes32\"}],\"outputs\":[]}]",
          "abiFunction": "release",
          "functionArgs": "[\"{{@trigger-1:Manual.depositId}}\"]"
        }
      }
    }
  ],
  "edges": [
    { "id": "e", "source": "trigger-1", "target": "step-1" }
  ]
}
```

Field-name gotchas the strict validator will reject:

| UI label | API field name | Notes |
|---|---|---|
| Function | `abiFunction` | Not `function`, `method`, or `functionName`. See the note below on `functionName`. |
| Function Arguments | `functionArgs` | A JSON-encoded array **string** (`"[\"0x…\"]"`), not a raw array. Templates inside the string are resolved before `JSON.parse`. |
| Web3 Connection | `web3Connection` | Sender routing: empty or `"default"` (org policy), `"eoa"` (force the Turnkey EOA), or `"safe:<safeWalletId>"`. A copy or import stores `"needs-sender"` where the step's Safe isn't in your organization's wallets (never on Batch Write Contract, which takes no Safe): that step does not run until you pick a sender. An import also keeps any `"needs-sender"` its file holds. A save keeps `"needs-sender"` only on a step that holds it as stored or held it in one of the workflow's saved versions (a restore, or an undo in the editor), and refuses any other with `INVALID_FIELD_VALUE`. Any other value is refused at save, and so is a template: the sender must be a fixed value. Only Write Contract, Batch Write Contract, Approve ERC20 Token, Transfer Native Token (on EVM networks), Transfer ERC20 Token and Robinhood Trade Stock Token read it. On any other action, and on Transfer Native Token on a Solana network, a stored value is dropped on save, and a new value other than empty or `"default"` from an API key or OAuth caller is refused with `INVALID_FIELD_VALUE` (the editor drops it). `"needs-sender"` is the exception: it stays on such a step and does nothing there, and the same holds on Batch Write Contract, which runs as if no sender were set, so switching the step back to an action that can send from a Safe still needs a sender. Only someone in the editor can set or change a step that sends from the EOA: an API key or OAuth caller gets `INVALID_FIELD_VALUE` for `"eoa"` on a new step, or on a stored EOA step whose config differs in any key or whose `enabled` flag changes. While a workflow has a step that sends from the EOA, an API key or OAuth caller cannot change it: every node (type, label, config, `enabled`) and edge (source, target, handles) must stay as stored; only node descriptions and positions, and edge ids and labels, may differ. It can send the workflow back exactly as stored, or, in a request of its own that changes nothing else, remove the EOA choice by setting those steps to `"default"` or a Safe (Batch Write Contract takes `"default"` only) or deleting them; later requests are then free. It also cannot turn the workflow on while it is off (`enabled: true`, through PATCH or the MCP tool `update_workflow`), because that restarts its schedule, event, block and webhook triggers; a manual run (`POST /api/workflows/{id}/execute`, or the MCP tool `execute_workflow`) still works while it is off. Nor can it list it (go-live, or the MCP tools `list_workflow` and `update_workflow_listing` at `/api/mcp/workflows/{id}/listing`), change `priceUsdcPerCall`, `inputSchema` or `outputMapping`, or make it more visible. Renaming the workflow, turning it off, sending `enabled: true` while it is already on, unlisting it, making it private, and changing tags or project stay free. Anything else gets `INVALID_FIELD_VALUE`. A step that sets `web3Connection` must not share its `id` with another step. A same-organization duplicate keeps `"eoa"`, the same as the original. Protocol actions always send from the Default Sender under organization policy, Sign Typed Data always signs with the workflow's wallet (the primary unless the workflow has another), and the Solana writes use the organization's Solana wallet. Batch Write Contract sends from the EOA only: it refuses a Safe, and fails if the org's Default Sender is a Safe. In such an org an API or MCP caller cannot make a new Batch Write Contract step run: pick EOA in the editor, or use Write Contract steps. The signing wallet is your org's Turnkey wallet, resolved automatically. |
| Contract ABI | `abi` | JSON-encoded string, not a raw array — same shape convention as `functionArgs`. |

A warning on `functionName` and `args`: the save-time validator accepts them, because workflows persisted before a field rename still carry that shape and have to stay re-savable. The runtime does not translate them. A workflow that uses `functionName` will therefore save without complaint and then fail at execution with ``Missing `abiFunction` in the step config``. Always send `abiFunction` and `functionArgs`.

Trigger data reference from a downstream action uses the [stored templating format](/workflows/templating): `{{@<nodeId>:<Label>.<field>}}`. Fields on the `input` object are spread into the trigger's output, so `{"input": {"depositId": "0x…"}}` sent to [`POST /api/workflows/{id}/execute`](#execute-workflow) is reachable at `{{@trigger-1:Manual.depositId}}`. Valid `triggerType` values are `Manual`, `Schedule`, `Webhook`, `Event`, `Block`, and `Transfer`; a `Webhook` trigger receives the same treatment on its own `POST /api/workflows/{id}/webhook` URL.

### Response

Returns the created workflow with a default trigger node and an empty action node connected to it.

## Update Workflow

```http
PATCH /api/workflows/{workflowId}
```

### Request Body

```json
{
  "name": "Updated Name",
  "description": "Updated description",
  "key": "acme/updated-name",
  "projectId": "proj_123",
  "tagId": "tag_456",
  "nodes": [...],
  "edges": [...],
  "visibility": "private"
}
```

The `tagId` field assigns the workflow to an organization tag for categorization.

The `key` field is covered under [Workflow Key](#workflow-key).

### Send as checks on save

Create, update, import and the editor's autosave run the same Send as checks; a copy runs them with its own rule (below). A refused save answers `422` with `error: "INVALID_ACTION_CONFIG"`; each entry of `invalidFields` names the node, the `field` and a `message` that gives both the editor label and the API value. For a Write Contract step with `sendMode: "bundle"` or `"bundle-and-public"` (see [Send as Bundle](/plugins/web3#send-as-bundle)) the save is refused when (each message names the step's own mode):

- the step is not Write Contract (`Bundle (sendMode: "bundle") is only available on Write Contract steps`);
- bundles are not turned on for your organization (`bundleSendEnabled` in [Get Organization Features](#get-organization-features)); a step already saved as a bundle keeps saving, even when its settings or network change (its runs are refused);
- `web3Connection` is a Safe (`"safe:..."`);
- `bundleBlocks` is not a whole number from 1 to 5, or `bundleTipIncreasePercent` not one from 0 to 100;
- `notBefore` is neither unix seconds (1000000000 to 9999999999) nor an ISO 8601 date with a time zone, or looks like milliseconds (13 digits; the message gives the seconds to use); a template passes and is read when the run starts;
- `sendAheadBlocks` is not a whole number from 0 to 3, or, with `notBefore` set, `sendAheadBlocks` + `bundleBlocks` is above 5 (the message names both);
- `bundleFallback` is not `"stop"` or `"public"` (no templates); with `"bundle-and-public"` a valid value is accepted and ignored;
- the network has no block builders that take bundles, or `bundleBuilders` names one the network does not list (see `bundleBuilders` in the [Chains API](/api/chains)), or a name that is not lowercase letters, digits and hyphens of up to 32 characters, starting with a letter or digit;
- the step sits inside a For Each that is itself inside another For Each.

`notBefore`, `sendAheadBlocks` or `bundleFallback` on a step whose `sendMode` is neither `"bundle"` nor `"bundle-and-public"` is refused too.

A step whose action, network, Send as keys and bundle settings (`notBefore`, `sendAheadBlocks` and `bundleFallback` included) are unchanged since it was saved passes, except for the nested For Each rule, which is checked on every save. A step saved as a bundle whose settings or network changed is checked again except for the rollout: the Safe connection, the settings and the network's builders.

A copy (duplicate, and so Use template and the MCP `deploy_template` tool) checks every bundle step as new, unchanged or not: the rollout, the Safe connection, the settings and the builders (for `bundleBuilders`, only when the network lists none of the step's builders, since a run sends to the ones still listed). One refused step refuses the whole copy (see [Duplicate Workflow](#duplicate-workflow)).

The MCP `validate_workflow` tool reports the same problems as `invalid-send-mode` errors; it checks bundle steps even when unchanged since they were saved, as a run checks them (for `bundleBuilders`, only when the network lists none of the step's builders, since a run sends to the ones still listed), while other steps saved before pass as they do on save.

## Workflow Key

A workflow can carry an optional `key`, a stable name that external tools use to find it without storing its generated ID. Every workflow response includes `key`, which is `null` when none is set.

- Format: 1 to 128 characters, starting with a lowercase letter or digit, followed by lowercase letters, digits, `.`, `_`, `/` or `-`. Each `/`-separated segment must be non-empty and not `.` or `..`, so `a//b`, `a/./b`, `a/../b` and a trailing `/` are rejected.
- Unique within your organization. Two organizations can use the same key.
- Set it on create or update. On update, omit `key` to leave it unchanged, send a new value to change it, or send `null` to clear it.
- A deleted workflow releases its key for reuse.
- Duplicating, importing or deploying a template never copies a key; the new workflow starts with `key: null`.

A malformed key returns `400` with `INVALID_KEY`. A key already used by another workflow in the organization returns `409`:

```json
{
  "error": "KEY_CONFLICT",
  "message": "Another workflow in this organization already uses this key."
}
```

Use `GET /api/workflows?key=acme/new-workflow` to look a workflow up by its key.

## Workflow Wallet

Every workflow signs with one of the organization's EVM wallets: the primary, unless an owner or admin picks another. A workflow can also have a fallback wallet.

When a workflow has a fallback, Transfer Native Token, Transfer ERC20 Token, Approve ERC20 Token, Write Contract, Batch Write Contract and the protocol actions (which run as Write Contract) check the balance before they send. Transfer ERC20 Token checks the token it sends; the others check only the native value they send and gas, not tokens a contract pulls. Gas counts when the wallet pays it: a send left to gas sponsorship counts it only once the organization's gas credits are used up, and a Send as Bundle step counts the higher fee its rising tips may reach.

When the workflow's wallet is short for a send, the step sends from the fallback instead if the fallback can cover it, and the rest of that run signs with the fallback on that chain. When both wallets are short, nothing is signed and the step fails with an error that starts `Insufficient wallet balance:` and names both wallets and what each holds. If a balance cannot be read, the step signs with the workflow's own wallet. Tempo and Robinhood steps do not check for themselves: they sign with the fallback only once an earlier step of the run moved to it on that chain. Sign Typed Data always signs with the workflow's own wallet. The fallback needs the same onchain permissions as the workflow's wallet (roles, allowances, allowlists): a step that moves to it signs as the fallback. A send whose simulation reverts for a reason other than balance fails as usual and does not try the fallback.

A run uses the wallets set when its first signing step runs, and keeps them for the rest of the run; a later change applies to runs that have not signed yet. Steps that send from a Safe, including default-connection steps the organization's Safe sends for, always sign with the primary wallet, which owns the Safe, and never move to the fallback. On a workflow that signs with another wallet, a step whose Web3 Connection is the default sends from that wallet, not from the organization's default Safe. Direct execution through the API always signs with the primary wallet. The editor's [preflight simulation](/api/direct-execution#workflow-run-preflight-simulation) sends from the wallet a new run would sign with; on a workflow that signs with another wallet, default-connection steps are simulated from that wallet rather than skipped as Safe sends. Each step's log records the wallet it chose (`signingWallet`, see [Get Execution Logs](/api/executions#get-execution-logs)).

The first time a workflow moves to its fallback because a wallet ran short of an asset on a chain, the people and chat methods on the organization's Alerts settings (not PagerDuty) are told, with every workflow that moved and the fallback each one used. While the wallet stays short they are reminded at most once a day, when another send moves, with the latest amounts. They are told again once the wallet covers a checked send of that asset on that chain at least as large as the one it could not cover (only steps of workflows with a fallback are checked). Nothing is sent while the organization's alerts are paused; the first message goes out with the next move after the pause ends. A shortfall with no move for a week is closed without a message, and the next move starts a new one.

### Get the Workflow's Wallet

```http
GET /api/workflows/{workflowId}/wallet
```

Any member of the workflow's organization, with a session, an API key or an MCP OAuth token of that organization. With a session, the workflow must belong to your active organization; otherwise the answer is `404 workflow_not_found`. An organization with no wallet yet answers `409 no_primary`.

```json
{
  "workflowId": "wf_...",
  "walletId": "wallet_...",
  "fallbackWalletId": null,
  "canChange": true,
  "walletChoices": ["wallet_...", "wallet_..."],
  "fallbackChoices": ["wallet_...", "wallet_..."],
  "wallets": [
    {
      "id": "wallet_...",
      "label": "Primary",
      "address": "0x...",
      "isPrimary": true,
      "emailMasked": "wa***@example.com",
      "email": null,
      "canSend": true,
      "createdAt": "2026-01-01T00:00:00.000Z"
    }
  ],
  "planState": "open",
  "safeSender": false
}
```

`canChange` is `true` for owners and admins signed in with a session. Each wallet's `canSend` says whether the app's withdraw dialog offers it; it does not limit which wallet a workflow signs with. `walletChoices` and `fallbackChoices` are the wallet ids each setting may take now; a change can still be refused with `safe_sender`, or with `plan_unknown` while the plan cannot be checked. Off the Enterprise plan, or while the plan cannot be checked, they are only the primary and the wallet already set. The fallback must differ from the chosen wallet, so leave that one out of the fallback list when showing it. `planState` is `open` when any wallet may be chosen, `locked` off the Enterprise plan (or where this installation allows only one wallet), and `unknown` while the plan cannot be checked. `safeSender` is `true` when the organization sends default writes from a Safe on some chain, which is when a change comes with a `notice` (see below).

### Set the Workflow's Wallet

```http
PUT /api/workflows/{workflowId}/wallet
```

**Owners and admins, signed-in session only.** The workflow must belong to your active organization. Needs an authenticator app; wallet accounts also sign a challenge, as when [adding a wallet](/api/organizations#confirm-and-create-the-wallet).

```json
{
  "walletId": "wallet_...",
  "fallbackWalletId": "wallet_...",
  "code": "123456",
  "signature": "0x..."
}
```

- `walletId`: an active wallet of the organization.
- `fallbackWalletId`: another active wallet, or `null` for none.
- `code`, `signature`: as for adding a wallet. A request that changes nothing answers at once with `"changed": false`, without checking them.
- `check`: optional. With `true`, nothing is saved and `code` and `signature` are not checked. The answer is the refusal a save would give before checking them (`mfa_not_enrolled` included), `"changed": false` when the workflow already uses these wallets, or `"changed": true, "checked": true` with any `notice`, so a form can show these before asking for the code.

Returns `{ "workflowId": "wf_...", "walletId": "wallet_...", "fallbackWalletId": "wallet_...", "changed": true }`. When the organization sends from a Safe, the answer also has a `notice` saying what that means for steps on the default Web3 Connection: off the primary they send from the workflow's wallet, not the Safe; on the primary with a fallback they keep sending from the Safe and never use the fallback.

Off the Enterprise plan, a workflow can keep the wallets it has, move to the primary, or drop its fallback, but not take another added wallet.

| Status | `code` | When |
|--------|--------|------|
| 400 | `invalid_body` | `walletId` is missing, or `fallbackWalletId` is neither a wallet id nor `null` |
| 400 | `fallback_same_wallet` | The fallback is the workflow's own wallet |
| 401 | `unauthorized` | Not signed in |
| 403 | `not_manager` | You are not an owner or admin of the organization |
| 403 | `viewer_read_only` | You are a viewer, who cannot change anything |
| 403 | `mfa_pending` | Your session has not finished two-factor sign-in; this comes before any other check of the change |
| 403 | `mfa_not_enrolled` | Set up an authenticator app first |
| 403 | `wallet_locked` | Off the Enterprise plan, or where this installation allows only one wallet, the workflow cannot take that wallet |
| 404 | `workflow_not_found` | No such workflow in your active organization |
| 404 | `wallet_not_found` | A wallet is not an active wallet of the organization |
| 409 | `safe_sender` | A step sends from a Safe, which only the primary wallet signs for; change that step's Web3 Connection first |
| 409 | `no_primary` | The organization has no wallet yet |
| 503 | `plan_unknown` | The plan could not be checked; try again |

The authenticator and signature refusals are the same as for [adding a wallet](/api/organizations#wallet-errors).

## Delete Workflow

```http
DELETE /api/workflows/{workflowId}
```

Returns `409 Conflict` if the workflow has execution history. Use the `force` query parameter to cascade delete all runs and logs:

```http
DELETE /api/workflows/{workflowId}?force=true
```

## Execute Workflow

```http
POST /api/workflows/{workflowId}/execute
```

Manually trigger a workflow execution. The singular form `POST /api/workflow/{workflowId}/execute` is also accepted for backward compatibility.

### Request Body

```json
{
  "input": { "key": "value" }
}
```

The `input` field is optional. It maps to the workflow's trigger input and is passed to the first node of the run. Input fields should be nested under `input`; a body with fields at the top level instead (e.g. `{"amount": "1"}` rather than `{"input": {"amount": "1"}}`) is still accepted and now binds correctly, but the response carries the standard `Deprecation`, `Sunset`, and `Link` headers -- support for the unnested shape will be removed no earlier than the `Sunset` date. Every response decided once the body has been read carries them, idempotent replays included. Responses decided before that point do not, because the shape of the body has not been looked at yet: a 404, an authentication or permission failure, a plan or quota block, the concurrency `429`, and an unexpected `500` all answer without the headers. In the unnested shape every top-level field binds as input, `executionId` included; it is only read as an envelope field alongside a nested `input` -- with one exception. A flat body whose *only* key is `executionId` is indistinguishable from the envelope shape, so it is read as an envelope field and rejected (see [`executionId` is not yours to set](#executionid-is-not-yours-to-set)). Send at least one other field, or nest your data under `input`. A body mixing both shapes, or with `input` set to something other than an object, returns a 400. In either shape a top-level input field named `__proto__` is dropped before the run starts, with no error; fields nested deeper inside your values are left alone. One consequence worth knowing if you send the unnested shape: a flat body cannot carry a field of its own named `input`, because there is no way to tell it from the envelope. If your input data has a field by that name, wrap the whole object -- `{"input": <your object>}`. This differs deliberately from the [webhook trigger](#webhook-trigger) route, which takes the entire request body as the input: a webhook carries an external caller's payload that can't be asked to nest itself under `input`, whereas the execute route uses KeeperHub's own envelope and so can require the nested shape.

### Example

```bash
curl -X POST https://app.keeperhub.com/api/workflows/wm3k8nq7xcz2jv4hpbtd5/execute \
  -H "Authorization: Bearer $KEEPERHUB_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"input": {}}'
```

### Response

```json
{
  "executionId": "k6r4t9yqmn2xwv8jsz0a3",
  "status": "running"
}
```

### `executionId` is not yours to set

The run's id is assigned by KeeperHub and returned to you as `executionId`.
Sending one is reserved for internal dispatch -- the scheduler and the queue
executor, which pre-create the row before routing back through this endpoint.
A request authenticated with an API key or a session is never internal, so a
body carrying the field is refused:

| Status | `code` | Meaning |
| --- | --- | --- |
| 400 | `execution_id_not_allowed` | The body carried an `executionId`. Omit it and read the id from the response. |

This applies to the nested shape, where `executionId` sits alongside `input`
and is read as an envelope field. In the unnested shape it is ordinary input
data and binds like any other key -- except in the one case noted above, where
it is the body's only key and the two shapes cannot be told apart.

## Webhook Trigger

```http
POST /api/workflows/{workflowId}/webhook
```

Trigger a workflow via webhook. Requires API key authentication.

## Duplicate Workflow

```http
POST /api/workflows/{workflowId}/duplicate
```

Creates a copy of an existing workflow. Use template in the app and the MCP `deploy_template` tool call this too.

The copy's steps are checked for your organization with the [Send as checks on save](#send-as-checks-on-save), bundle steps as new ones even when unchanged. A Write Contract step sent as a bundle that your organization cannot use (bundles are not turned on for it, the network has no block builders that take bundles or lists none of the step's builders, a Safe connection, or settings out of range) refuses the whole copy: the answer is `422` with `error: "INVALID_ACTION_CONFIG"`, a `message` that starts "This workflow cannot be copied into your organization.", names each refused step and why, and ends "Nothing was copied.", and the steps in `invalidFields`. No workflow is created. To copy it, set Send as to Normal transaction on that step in the original first (or ask its author to), or ask KeeperHub to turn bundles on for your organization (if that is the reason).

A copy into your organization of another organization's workflow cannot send through that organization's Safe. Each step whose Web3 Connection names a Safe that isn't in your organization's wallets is left with no sender (`web3Connection` is `"needs-sender"`), and the response lists those steps:

```json
{
  "id": "k3n8x2p9q4r7s1t6u0v5w",
  "name": "Treasury Rebalance (Copy)",
  "stepsNeedingSender": [{ "nodeId": "Vb1yQ2r8Lm4", "label": "Swap USDC" }]
}
```

Such a step does not run, and validation reports it, until you pick its sender: set its `web3Connection` to `"default"` (your Default Sender) or `"safe:<id>"` of one of your Safes, or pick one, EOA included, in the step's Web3 Connection field in the editor. It never falls back to another sender on its own. `stepsNeedingSender` is empty when every step has a sender. The copy also drops an `"eoa"` pick, so your own Default Sender applies there. A copy within the same organization keeps every value, `"eoa"` included, and lists the steps that already had no sender. A step whose action does not read a Web3 Connection (a protocol write, for example) loses the value instead, as on save, and is not listed.

Importing a workflow export applies the same rule to every step, whichever organization the export came from, and its response carries the same `stepsNeedingSender` list.

## Download Workflow

```http
GET /api/workflows/{workflowId}/download
```

Download workflow definition as JSON. Connection ids are removed by default so the file can be shared across organizations. Add `?keepConnectionIds=true` to keep them for use inside the same organization; the file then carries a top-level `"connectionIds": "kept"` field.

Importing such a file keeps an id only when it is a connection of the importing organization. Any other id is dropped, and the import response adds `stepsNeedingConnection`, the number of steps that need a connection picked.

## Generate Code

```http
GET /api/workflows/{workflowId}/code
```

Generate SDK code for the workflow.

## Claim Workflow

```http
POST /api/workflows/{workflowId}/claim
```

Claim an anonymous workflow into the authenticated user's organization. Only the original creator of the anonymous workflow can claim it.

## Publish Workflow (Go Live)

```http
PUT /api/workflows/{workflowId}/go-live
```

Publish a workflow to make it publicly visible with metadata and tags.

### Request Body

```json
{
  "name": "Public Workflow Name",
  "publicTagIds": ["tag_1", "tag_2"]
}
```

The `name` is required. `publicTagIds` is an array of public tag IDs to associate with the workflow (maximum 5 tags).

## List Public Workflows

```http
GET /api/workflows/public
```

Returns all public workflows with optional filtering.

### Query Parameters

| Parameter | Type | Description |
|-----------|------|-------------|
| `featured` | boolean | Optional. Filter for featured workflows (`?featured=true`) |
| `featuredProtocol` | string | Optional. Filter for protocol-featured workflows (e.g., `?featuredProtocol=sky`) |
| `tag` | string | Optional. Filter by public tag slug (e.g., "defi", "nft") |

### Response

```json
[
  {
    "id": "wm3k8nq7xcz2jv4hpbtd5",
    "name": "Public Workflow",
    "description": "Description",
    "nodes": [...],
    "edges": [...],
    "publicTags": [
      {
        "id": "tag_1",
        "name": "DeFi",
        "slug": "defi"
      }
    ],
    "createdAt": "2024-01-01T00:00:00Z",
    "updatedAt": "2024-01-01T00:00:00Z"
  }
]
```

## Update Featured Status (Internal)

```http
POST /api/hub/featured
```

Mark a workflow as featured in the hub. Requires internal service authentication (`hub` service). Accepts optional `category`, `protocol`, and `featuredOrder` fields alongside the `workflowId`.

## List Action Schemas

```http
GET /api/mcp/schemas
```

Returns the complete registry of available workflow actions, triggers, and templates. Essential for programmatic workflow generation to discover valid action configurations.

### Response Structure

```json
{
  "version": "1.0.0",
  "actions": {
    "web3/check-balance": {
      "actionType": "web3/check-balance",
      "label": "Check Balance",
      "category": "web3",
      "integration": "web3",
      "requiredFields": { "network": "string (chain ID)", "address": "string" },
      "optionalFields": {},
      "outputFields": { "balance": "..." },
      "requiresCredentials": false,
      "requiredPlan": null,
      "featureEnabled": true
    },
    "Condition": {
      "actionType": "Condition",
      "label": "Condition",
      "category": "System",
      "requiredFields": { "condition": "string (JS expression)" },
      "optionalFields": { "conditionConfig": "object (visual builder state)" },
      "sourceHandles": ["true", "false"],
      "requiredPlan": null,
      "featureEnabled": true
    }
  },
  "triggers": {
    "Schedule": {
      "triggerType": "Schedule",
      "label": "Schedule",
      "requiredFields": { "scheduleCron": "string" },
      "optionalFields": { "scheduleTimezone": "string" }
    },
    "Manual": { "triggerType": "Manual", "label": "Manual", "requiredFields": {} }
  },
  "chains": [...],
  "platform": { "wallet": {...}, "proxyContracts": {...}, "abiHandling": {...} },
  "templateSyntax": { "pattern": "{{@nodeId:Label.field}}" },
  "builtinVariables": {
    "nodeId": "__system",
    "nodeLabel": "System",
    "variables": { "unixTimestamp": {...}, "unixTimestampMs": {...}, "isoTimestamp": {...} }
  },
  "workflowStructure": { "nodeStructure": {...}, "edgeStructure": {...} },
  "tips": ["actionType must match exactly", "..."]
}
```

> **Note on Action Types:** The keys in the `actions` object are the values to use in `config.actionType` when creating workflow nodes.
> - **Plugin actions** use a `{pluginType}/{slug}` format (e.g., `"web3/check-balance"`, `"aave-v3/supply"`).
> - **System actions** use Pascal-case with spaces between words (e.g., `"Condition"`, `"For Each"`, `"HTTP Request"`). System actions do not have a `requiresCredentials` field.
> - **Triggers** are listed under the `triggers` key (not `actions`) and their values map to `config.triggerType` on trigger nodes.
> - The endpoint self-documents the correct node and edge shapes under the `workflowStructure` and `edgeStructure` keys — use these as the source of truth for programmatic workflow generation.

Every action carries a `requiredPlan` field (the plan an organization must be on to run the
action, or `null` when it is not plan-gated) and a `featureEnabled` field (false only when the
gating feature has been rolled back for every plan). Both are the static requirement, never
your organization's plan, so this endpoint stays anonymous and publicly cacheable. Check them
before building a workflow so a `POST /api/workflows/create` that needs a paid plan does not
fail after the fact. To see which plan your organization is on and which features that plan
unlocks, `GET /api/features` returns the org's feature snapshot (plan, enabled feature ids,
and the full registry); it authenticates with the same `Authorization` header as every other
agent route.

Every action also carries `protocolDirectExecution`: when true, pass the action to the MCP
`execute_protocol_action` tool; when false, use an action-specific sibling tool (such as
`execute_transfer` or `execute_contract_call`) or workflow execution.

## Get Organization Features

```http
GET /api/features
```

Returns the calling organization's feature snapshot so a client can render per-plan lock states or preflight a workflow build.

### Response

```json
{
  "plan": "free",
  "enabledFeatureIds": [],
  "features": [
    {
      "id": "action.database-query",
      "name": "Database Query action",
      "description": "Run SQL queries against connected databases inside workflows.",
      "category": "workflow-action",
      "enabled": true,
      "requiredPlan": "pro",
      "actionTypes": ["Database Query"]
    }
  ],
  "billingEnabled": true,
  "bundleSendEnabled": false
}
```

`billingEnabled` is `false` on self-hosted installs where billing is disabled, in which case `plan` is `"enterprise"` and every feature is enabled.

`bundleSendEnabled` is `true` when your organization may save and run Write Contract steps with Send as Bundle (`sendMode: "bundle"`). Bundles are being turned on for organizations gradually, and it is also `false` while the server is not set up to sign bundle requests; while it is `false`, saving a new bundle step (or setting Send as to Bundle on a step) is refused, a step already saved as a bundle keeps saving even when changed, its runs are refused, and a copy of a workflow with a bundle step is refused.
