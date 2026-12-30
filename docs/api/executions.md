---
title: "Executions API"
description: "KeeperHub Executions API - monitor workflow execution status and retrieve logs."
---

# Executions API

Monitor and manage workflow executions.

## List Executions

```http
GET /api/workflows/{workflowId}/executions
```

Returns execution history for a workflow.

### Response

```json
[
  {
    "id": "n5lyy066zzplv64gijm0y",
    "workflowId": "2mp0ybcgj03t0ybqlngyb",
    "status": "success",
    "input": {...},
    "output": {...},
    "startedAt": "2024-01-01T00:00:00Z",
    "completedAt": "2024-01-01T00:00:05Z",
    "stepCount": 3,
    "transactionHashes": [
      {
        "hash": "0x111...",
        "nodeId": "approve-token-1",
        "nodeName": "Approve USDC",
        "chainId": 1,
        "network": "mainnet"
      }
    ]
  }
]
```

`stepCount` is the number of distinct steps the run has logged so far, the trigger included, among the entries the [logs](#get-execution-logs) endpoint returns. A step that runs once per loop pass counts once. Unlike `completedSteps`, it also counts failed and still-running steps.

Every run also has `skipReason` and `waiting`. `skipReason` is `null` unless the run is `skipped` for one of these reasons: `"bundle-in-flight"` (a Send as Bundle or Bundle and public step sent nothing because an earlier bundle of the workflow could still land, or its public copy is not mined yet), `"bundle-waiting"` (a Send as Bundle or Bundle and public step's Not before time was still too far ahead, so it sent nothing; the run's other steps still ran), `"bundle-paused"` (KeeperHub had paused bundle sends, so a bundle step sent nothing and paid no gas; such a run also has `errorCode` `"bundle-paused"`), `"bundle-switch-unread"` (KeeperHub could not check whether bundle sends are on, so a bundle step sent nothing; it always counts toward your plan's runs; such a run also has `errorCode` `"bundle-switch-unread"`) or `"while-running"` (skipped because the previous run was still running). A waiting run has `errorCode` `"bundle-waiting"`. On a `"bundle-waiting"` run, `waiting` is `{ notBefore, firstAllowedBlock, latestBlock, sendAheadBlocks }` from that step's output (see [Send ahead with Not before](/plugins/web3#send-ahead-with-not-before)), so back-to-back waiting runs with the same `notBefore` can be shown as one; it is `null` on every other run. More `skipReason` values may be added.

A run's `input` or `output` larger than 1 MiB is returned as `{ "_truncated": true, "originalSize": <bytes>, "preview": "<first 1024 characters>" }` in place of the value.

### Run times

Every run also says how long it waited before it started and how long it then worked. The same fields are on each run of this list (both views), in the [status](#get-execution-status) response, on `execution` in the [logs](#get-execution-logs) response, in [List Runs](/api/analytics#list-runs), and in the MCP tools that wrap them.

```json
{
  "startState": "started",
  "trigger": "schedule",
  "blockNumber": null,
  "sourceAt": "2026-01-01T23:00:00.000Z",
  "pickedUpAt": "2026-01-01T23:00:03.000Z",
  "executionStartedAt": "2026-01-01T23:00:33.000Z",
  "startupMs": 33000,
  "triggerDelayMs": 2000,
  "queueMs": 1000,
  "runnerStartMs": 30000,
  "executionMs": 900,
  "startType": "standard",
  "lowLatencyFallbackReason": "none_free",
  "lowLatencySetting": null
}
```

| Field | Meaning |
|-------|---------|
| `startState` | `started`; `waiting` (not started yet); `never_started` (it ended before its first step); `not_recorded` (no start time, for example a run from before these fields existed); `not_applicable` (a direct execution) |
| `trigger` | What started the run: `schedule`, `block`, `slot` (a Solana block), `missed-slot`, `event` (also a Transfer trigger), `price`, `webhook`, `manual`, `api` (also MCP), or `null` when not known |
| `blockNumber` | The block of a `block` run, or the slot of a `slot` run. `null` for every other run. A row that stands for many refused or skipped blocks has no number, and its `trigger` is always `block` |
| `sourceAt` | When the thing that caused the run happened. See the table below |
| `pickedUpAt` | When KeeperHub took the run from the queue |
| `executionStartedAt` | When the run began to work |
| `startupMs` | The whole wait, from `sourceAt` to `executionStartedAt`. For a run that never started, until it ended. A manual, webhook, API or MCP run has no `sourceAt`, so its wait counts from `startedAt`. For any other run without a usable `sourceAt` it is `null`, as it is while the run waits and when `startState` is `not_recorded` |
| `triggerDelayMs` | The first part of the wait: until the run was created (`startedAt`) |
| `queueMs` | The second part: until the run was picked up. For an `in-process` run, until it started. It never counts past `executionStartedAt`. For a run that never started, `null` when it is not known whether it was picked up |
| `runnerStartMs` | The third part: until its own runner was ready |
| `executionMs` | How long the run worked, including the time it waited for its transactions. `null` until it ends, and when it never started |
| `startType` | `low-latency` (a warm runner), `standard` (a new runner), or `in-process` (no runner of its own). `null` means not known |
| `lowLatencyFallbackReason` | Why a `standard` run did not use Low latency: `none_free` (no warm runner was available), `org_limited` (your organization had used all its Low latency runs for that minute), `not_entitled` (the plan does not include it), `unavailable` (no warm runners at that time), `other`, or `not_requested` (it could have used it, but the setting is off). `null` when it does not apply |
| `lowLatencySetting` | Whether Low latency was on in the version the run belongs to. `null` when the trigger has no such setting, when the run did not come from its trigger, and on older runs. The list endpoints also return `null` once the run has started, because `startType` then says what it used |

`null` always means missing, never 0. `startupMs` or a part can also be `null` when its times are the same or out of order, for example because clocks differ a little, or because the run was created only when it was picked up. A run refused or skipped before it started has no `startupMs` and no parts. A refused run, and the row that counts many skipped blocks, also have no `sourceAt`, `pickedUpAt`, `startType` or `lowLatencySetting`. An expired price signal is `skipped` too, but keeps its times. More values may be added to `trigger`, `startType` and `lowLatencyFallbackReason`.

`status` stays the stored status. A run that has not started can already be `running`; `startState` `waiting` marks it. `duration` also keeps its meaning: for a run that was cancelled or timed out it includes the wait, and `executionMs` does not. Only when `startState` is `not_recorded` is `executionMs` the stored duration, which can then include the wait.

`sourceAt` depends on the trigger. It is `null` when no usable time was available:

| Trigger | `sourceAt` |
|---------|------------|
| Schedule | The time the run was due. A schedule set to "Every N minutes" is checked once a minute, so its runs can wait up to a minute for the check. A preset such as "Every 15 minutes" or a five-field cron expression hardly waits |
| Block | The block's timestamp. The wait therefore includes the time the block needed to reach KeeperHub |
| Block, for a missed slot | The start of the empty slot. The wait includes at least 4 seconds, in which KeeperHub waits for a late block |
| Event, Transfer | The timestamp of the event's block. `null` when the node returns no usable one, as on Avalanche, and when the run started because a value crossed a limit |
| Solana block and event | The block time the node returns, which is an estimate |
| Pyth Price | The publish time of the price |
| Manual, webhook, API, MCP | `null`. The wait counts from `startedAt` |

What the longest part of a slow startup tells you:

- **`triggerDelayMs`:** the block, event or price reached KeeperHub late, or the schedule waited for its check. A cron expression such as `*/5 * * * *` waits less than "Every N minutes". For a Block or Event trigger on your own RPC endpoint, a slow endpoint adds to it. A missed-slot run always has at least 4 seconds here.
- **`queueMs`:** usually KeeperHub was starting many runs at that moment, which is common on the full hour. Move schedules that can run at any time a few minutes away from it.
- **`runnerStartMs`:** for a `standard` run, a new runner had to start. For Schedule, Block, Event, Transfer and Pyth Price triggers you can turn on Low latency in the trigger's settings (`executionPriority` in the [trigger reference](/plugins/reference/triggers)), a paid plan feature. When it was already on, `lowLatencyFallbackReason` says why this run did not use it.

### Summary view and pagination

Add `view=summary` for a lighter, paginated list. Each run omits `input`, `output` and `executionTrace`; read those per run from the [logs](#get-execution-logs) endpoint. The default response grows with the size of every run's output, so prefer this view when you only need status and progress.

| Parameter | Description |
|-----------|-------------|
| `view` | `summary` |
| `limit` | Runs per page, 1 to 100. Default 20. |
| `cursor` | The `nextCursor` value from the previous page. Omit for the first page. |

```json
{
  "executions": [
    {
      "id": "n5lyy066zzplv64gijm0y",
      "workflowId": "2mp0ybcgj03t0ybqlngyb",
      "status": "success",
      "startedAt": "2024-01-01T00:00:00Z",
      "completedAt": "2024-01-01T00:00:05Z",
      "totalSteps": 3,
      "completedSteps": 3,
      "stepCount": 3,
      "transactionHashes": [...],
      "ranVersion": 2,
      "skipReason": null,
      "waiting": null,
      "gasCostWei": null
    }
  ],
  "nextCursor": "WyIyMDI0LTAxLTAxIDAwOjAwOjAwIiwibjVseXkwNjZ6enBsdjY0Z2lqbTB5Il0",
  "total": 46
}
```

Each summary run also has `gasCostWei`: the gas KeeperHub sponsored for the run from gas credits, in wei as a decimal string, or `null` when none was recorded; gas your own wallet paid is not included (Send as Bundle is never sponsored).

`nextCursor` is opaque and `null` on the last page. `total` counts the workflow's runs across all pages; it is exact up to 10,000 and reported as 10,000 for a workflow with more. Summary responses carry an `ETag`; send it back in `If-None-Match` to receive `304 Not Modified` when nothing has changed.

## Get Execution Status

```http
GET /api/workflows/executions/{executionId}/status
```

Returns real-time execution status with progress tracking. The response also has the [run times](#run-times), left out of the example below.

### Response

```json
{
  "status": "success",
  "pollIntervalHint": 0,
  "nodeStatuses": [
    { "nodeId": "node_1", "status": "success" },
    { "nodeId": "node_2", "status": "success" }
  ],
  "progress": {
    "totalSteps": 2,
    "completedSteps": 2,
    "runningSteps": 0,
    "currentNodeId": null,
    "currentNodeName": null,
    "percentage": 100
  },
  "errorContext": null,
  "transactionHashes": [
    {
      "hash": "0x111...",
      "nodeId": "approve-token-1",
      "nodeName": "Approve USDC",
      "chainId": 1,
      "network": "mainnet"
    },
    {
      "hash": "0x222...",
      "nodeId": "write-contract-1",
      "nodeName": "Swap on Uniswap",
      "chainId": 1,
      "network": "mainnet"
    }
  ]
}
```

A `nodeStatuses` entry for a Write Contract step sent with Send as Bundle can also carry `outcome`: `"not-included"` when the step succeeded but its bundle was not included in any of its blocks (its `notIncludedReason` says why), `"skipped-in-flight"` when it sent nothing because an earlier bundle from the workflow could still land, `"landed-late"` when its bundle was missed but its transaction was mined later and the run re-settled (the run's `transactionHashes` then list it), and `"landed-late-reverted"` when that late transaction reverted (the run is then `error`), `"public-pending"` when a Bundle and public step's public copy was sent and is not mined yet (the run is then `unconfirmed`), and `"waiting"` when it sent nothing because its Not before time was still too far ahead, because KeeperHub had paused bundle sends (its output then has `paused: true`), or because KeeperHub could not check whether bundle sends are on (its output then has `switchUnread: true`); the run is then `skipped`, unless another bundle step in it sent a bundle. For a step that ran more than once through a loop back, `"landed-late"` has exceptions (see [Status Values](#status-values)). Once a late revert has made the run `error`, later late landings of its other steps are still recorded (the run's `transactionHashes` and fee) and those steps show `"landed-late"`; the run stays `error`. Its `status` stays `success`; the editor shows such a step as Not included, Skipped, Landed late, Reverted late (in red), Unconfirmed, Waiting, Bundles paused (when KeeperHub had paused bundle sends) or Not sent (when it could not check whether they are on) rather than plain green. More values may be added. The public read-only view carries `outcome` too, but not the run times.

### Status Values

| Status | Description | Terminal |
|--------|-------------|----------|
| `pending` | Execution queued | no |
| `running` | Currently executing | no |
| `unconfirmed` | On-chain writes were submitted but their receipts could not be read conclusively, or the run's outcome could not be read yet. Keep polling | **no** |
| `success` | Completed successfully | yes |
| `error` | Failed with error | yes |
| `system_error` | Failed for an infrastructure reason, or was reaped after going stale | yes |
| `cancelled` | Manually cancelled | yes |
| `skipped` | Refused before it started, skipped behind a run that was still going, or a Send as Bundle or Bundle and public step sent no transaction because an earlier run's bundle (or public copy) could still land, its Not before time was still too far ahead, or KeeperHub had paused bundle sends (the run's other steps still ran, and may have sent transactions; `skipReason` says which). Not a failure. A waiting run counts toward your plan's runs like any other run, and so do skips behind an earlier run's bundle (or public copy), unless KeeperHub's operators had turned "Skip if the previous run is still running" off platform-wide for a workflow that asked for it ([Configuration](/keepers/configuration#skip-if-the-previous-run-is-still-running)); a run skipped because KeeperHub had paused bundle sends does not, unless another of its steps sent a transaction or paid gas ([Billing in the Web3 docs](/plugins/web3#send-as-bundle)) | yes |
| `not_landed` | Finished, but a bundle in it was not seen in its target blocks (for example no block builder picked it up). Neither a success nor a failure, and counts toward your plan's runs. A bundle that could not be checked (`notIncludedReason` `not-checked`) can still land within about a day (less for a workflow that sends very often from one wallet, which keeps a shorter history); then the run changes to `success`, or to `error` if the call reverted. Re-read the run if that matters, and put a deadline in the calldata of calls that must not run late | yes, but see below: it can still change within about a day |

`not_landed` is the only terminal status that can still change: a bundle that could not be checked can still land within about a day; then the run changes to `success` (or, if one of its steps missed on more than one loop-back pass, stays `not_landed` and lists the transaction and its fee), or to `error` if the call reverted (see [Loops in the Web3 docs](/plugins/web3#send-as-bundle)). `pollIntervalHint` is `0` for it, so a poller stops there; re-read the run later if a late landing matters to you. A run can also change while it stays `not_landed`: when one of its bundles is mined late while another is still missing, its `transactionHashes` and `gasUsedWei` gain that transaction and its fee, its `error` reason changes to say a bundle was mined later and paid gas, and the step shows `landed-late` (not for an entry with `loopPass`; for a step with more than one log row, only the missed row (entry has `missedPass`) or the row whose `transactionHash` equals the entry's `hash` or `signedAs`); if that transaction reverted, the run becomes `error` at once.

Treat this list as a lower bound rather than a closed set, and decide terminality from the `pollIntervalHint` response body field (or the `X-Poll-Interval-Hint` response header) rather than from the status string. The server computes that hint from its own terminal set, so it stays correct for statuses added after your client shipped; `0` means terminal. A client that routes an unrecognised status into a failing `default` branch reports a failure for a run that is still settling.

### Transaction Hashes

`transactionHashes` is the full ordered list of on-chain writes recorded by the workflow, in submission order. Single-tx workflows have a one-element array; multi-tx workflows (approve+swap, fan-out transfers, For-Each loops) have N elements. Each entry has:

| Field | Type | Description |
|-------|------|-------------|
| `hash` | string | 0x-prefixed transaction hash |
| `nodeId` | string | Workflow node identifier that produced the hash |
| `nodeName` | string | Human-readable label from the canvas |
| `chainId` | number (optional) | EIP-155 chain id, when emitted by the step |
| `network` | string (optional) | Network slug (e.g. `mainnet`, `arbitrum`) |
| `iterationIndex` | number (optional) | 0-based For-Each loop index; present only for entries produced inside a For-Each iteration |
| `loopPass` | number (optional) | Present only on a Send as Bundle or Bundle and public transaction mined late for a step that missed on more than one loop-back pass: the pass that sent it (0 before the first loop back). The step's `outcome` stays `not-included`; step logs and `nodeStatuses` carry no pass, so it names the step (`nodeId`, `iterationIndex`) but not which of the step's log rows (passes) it belongs to |
| `missedPass` | boolean (optional) | `true` on a Send as Bundle or Bundle and public transaction mined late that KeeperHub matched to its step's one missed pass; it is also set on ordinary one-pass late landings. When the step has more than one log row, only that missed row shows `landed-late` or `landed-late-reverted` from this entry; with more than one log row, without the field the row stays `not-included` |
| `signedAs` | string (optional) | Present when the hash first listed was not found but another transaction the run signed for the same bundle was mined: `hash` is the mined one and `signedAs` the one first listed (the step's logged `transactionHash`) |
| `verified` | boolean (optional) | Whether this hash positively confirmed on-chain. Every entry must be `true` for the execution to settle as `success`, but that alone is not enough |
| `receiptStatus` | string (optional) | `success`, `reverted`, `safe_inner_failure`, `not_found`, or `timeout` |
| `blockNumber` | number (optional) | Block the transaction was mined in, read from the fetched receipt |
| `gasUsed` | string (optional) | Gas used, read from the fetched receipt |
| `verifiedAt` | string (optional) | ISO timestamp of the verification |

The verification fields are populated when the execution reaches a terminal state: every claimed hash is re-fetched from the chain before the run is allowed to settle as `success`. `not_found` and `timeout` mean verification could not reach a definitive answer within its budget, and fail the run closed rather than settling it optimistically — an execution that failed with `timeout` may describe a transaction that later lands.

Prefer these entries over per-step output when you need to know what actually happened. A step's own `transactionHash` in the logs endpoint below is self-reported at the moment the step ran, before any independent check; only the entries here carry `verified` and `receiptStatus`.

An empty array carries one of two meanings: the run produced no on-chain writes, or the execution row was finalized before this field began being populated. The two cases are not distinguished at the response level — if the distinction matters for a historical row, the underlying hashes are reconstructable from per-step logs via the endpoint below. For full per-step input, output, error, and timing detail, also use the logs endpoint below.

## Wait for Receipt

```http
GET /api/workflows/executions/{executionId}/wait?timeoutMs=30000
```

Blocks until the execution reaches a terminal state (`success`, `error`, `system_error`, `cancelled`, `skipped` or `not_landed`) or the timeout elapses, then returns the execution receipt including `transactionHashes`. This replaces the client-side `while (!terminal) { sleep + GET status }` polling loop.

`timeoutMs` is optional (default `25000`, max `60000`). If the execution is still running when the timeout elapses, the response returns with `completed: false` and the current status — re-call to keep waiting.

### Response

```json
{
  "executionId": "n5lyy066zzplv64gijm0y",
  "status": "success",
  "completed": true,
  "transactionHashes": [
    {
      "hash": "0x111...",
      "nodeId": "write-contract-1",
      "nodeName": "Swap on Uniswap",
      "chainId": 1,
      "network": "mainnet"
    }
  ],
  "output": {...},
  "error": null,
  "gasUsedWei": "21000",
  "completedAt": "2024-01-01T00:00:05Z"
}
```

| Field | Type | Description |
|-------|------|-------------|
| `status` | enum | `pending`, `running`, `unconfirmed`, `success`, `error`, `system_error`, `cancelled`, `skipped`, `not_landed` |
| `completed` | boolean | `true` once the execution reached a terminal state; `false` if the wait timed out while still running |
| `transactionHashes` | array | Ordered on-chain writes (same shape as the status endpoint) |
| `output` | object | Workflow output |
| `error` | string \| null | Error message when `status` is `error` or `system_error`. For `skipped` and `not_landed` it is a short reason, not a failure (for example why a bundle step skipped); it changes when a late landing leaves the run `not_landed` with another bundle still missing, and is cleared if a late landing changes the run to `success`. A URL that may hold a key (an RPC endpoint, a query string, a long opaque path segment) shows as `[REDACTED-URL]`, or with `[REDACTED]` in place of the key (`?[REDACTED-QUERY]` for a query string). In an error from a step other than a Web3 step, a block explorer link keeps an EVM address (`0x` + 40 hex) anywhere in its path and a transaction or block hash (`0x` + 64 hex) after `/tx/` or `/block/`; a Web3 step's error replaces every URL, and a link with a query string, a link on an RPC provider's domain and a Solana explorer link (base58 hashes) are replaced whole. Signed transaction bytes show as `[REDACTED-SIGNED-TX]`. The RPC node's reason (balance, nonce, revert) is kept. In the rare case the check itself fails, the whole message reads `[REDACTED-UNCHECKED-TEXT]` |
| `gasUsedWei` | string \| null | Run-total gas in wei |
| `completedAt` | timestamp \| null | When the execution finished, null while running |

## Get Execution Logs

```http
GET /api/workflows/executions/{executionId}/logs
```

Returns detailed per-node logs for an execution along with the execution row itself. Use this when you need per-step input, output, error, gas usage, or other step-specific detail. For the common case of "what hashes did this run produce", read `transactionHashes` on the [status](#get-execution-status) or [list](#list-executions) responses instead — that field is denormalised from these logs and avoids parsing per-step output.

`logs` is ordered by `timestamp` descending (most recent first).

A step's `input`, `output` or `outputRaw` larger than 1 MiB is returned as `{ "_truncated": true, "originalSize": <bytes>, "preview": "<first 1024 characters>" }` in place of the value, and an output keeps its `transactionHash` and `chainId` beside those fields; the same limit applies when the step runs, so a step whose result would exceed it fails with an error naming the size.

`error` is redacted when you read it here, on the execution and on each log entry. An http(s) or ws(s) URL is replaced whole with `[REDACTED-URL]` when it holds a user name or password, a query string, a fragment with a parameter (`#access_token=...`), an RPC provider host or a key-shaped path segment; in a log entry from a `web3/` step every http(s) and ws(s) URL is replaced. In other schemes the user name and password are masked and the host is kept (`postgres://[REDACTED]@host/...`). Other URLs, such as `https://docs.vendor.com/errors#rate-limit`, are returned unchanged.

### Response

```json
{
  "execution": {
    "id": "n5lyy066zzplv64gijm0y",
    "workflowId": "2mp0ybcgj03t0ybqlngyb",
    "userId": "user_789",
    "status": "success",
    "input": {...},
    "output": {...},
    "startedAt": "2024-01-01T00:00:00Z",
    "completedAt": "2024-01-01T00:00:05Z",
    "duration": "5000",
    "transactionHashes": [...]
  },
  "logs": [
    {
      "id": "log_001",
      "executionId": "n5lyy066zzplv64gijm0y",
      "nodeId": "transfer-1",
      "nodeName": "First transfer",
      "nodeType": "web3/transfer-funds",
      "status": "success",
      "input": {...},
      "output": {
        "success": true,
        "transactionHash": "0xca19a1...",
        "gasUsed": "2100000882000",
        "gasUsedUnits": "21000",
        "effectiveGasPrice": "100000042",
        "transactionLink": ""
      },
      "error": null,
      "duration": "1850",
      "startedAt": "2024-01-01T00:00:00Z",
      "completedAt": "2024-01-01T00:00:01Z",
      "iterationIndex": null,
      "forEachNodeId": null,
      "rpcOrigin": "platform",
      "rpcConfigId": null,
      "rpcConfigName": null,
      "rpcFailedOver": false,
      "rpcEndpoints": []
    }
  ]
}
```

### Log entry fields

| Field | Type | Description |
|-------|------|-------------|
| `id` | string | Log row identifier |
| `executionId` | string | Parent execution |
| `nodeId` | string | Workflow node identifier (e.g. `transfer-1`) |
| `nodeName` | string | Human-readable label from the canvas |
| `nodeType` | string | Step type, e.g. `trigger`, `web3/transfer-funds`, `web3/write-contract`, `condition`, `code/run-code` |
| `status` | enum | `pending`, `running`, `success`, `error`, `cancelled` |
| `input` | object | Resolved step input (after template expansion). Sensitive fields are redacted |
| `output` | object | Step return value. Shape depends on `nodeType` — see below |
| `error` | string \| null | Error message if `status === "error"`, redacted the same way as the execution `error` above |
| `duration` | string | Milliseconds the step ran for, as a numeric string |
| `startedAt` | timestamp | When the step started |
| `completedAt` | timestamp | When the step finished (null while running) |
| `iterationIndex` | number \| null | 0-based index when this log row was produced inside a For-Each iteration; `null` for top-level steps |
| `forEachNodeId` | string \| null | Parent For-Each node id when this is a loop iteration row; `null` otherwise |
| `rpcOrigin` | string \| null | Which endpoint served the step's RPC calls: `org` for one of the organization's own endpoints, `platform` for KeeperHub. `null` for steps that made no RPC call |
| `rpcConfigId` | string \| null | The organization endpoint that served the step, when `rpcOrigin` is `org` |
| `rpcConfigName` | string \| null | That endpoint's name; `null` when it has since been removed |
| `rpcFailedOver` | boolean \| null | `true` when one of the step's calls moved from the primary endpoint to the fallback |
| `rpcEndpoints` | array | Every endpoint the step's calls reached, the busiest first: `origin`, `configId`, `configName`, `position` (`primary` or `fallback`), `requests` and `errors`. Empty for steps that made no RPC call or were recorded before this field existed |

### Output shapes by node type

`output` is the step function's return value, so the shape varies. Common conventions:

**Success envelope**: every step's output object includes `success: true` on the happy path, `success: false` with an `error: string` on failures. Step-specific data sits alongside.

**Trigger nodes** (`nodeType: "trigger"`):

```json
{
  "success": true,
  "data": { "triggered": true, "triggeredAt": "2024-01-01T00:00:00Z", "timestamp": 1704067200000 }
}
```

Event triggers additionally include `transactionLink` (block explorer URL for the event tx hash) and `addressLink` (block explorer URL for the event address) when available.

**Web3 write steps** (`web3/transfer-funds`, `web3/transfer-token`, `web3/approve-token`, `web3/write-contract`, sponsored variants):

```json
{
  "success": true,
  "transactionHash": "0x...",
  "gasUsed": "2100000882000",
  "gasUsedUnits": "21000",
  "effectiveGasPrice": "100000042",
  "transactionLink": ""
}
```

`gasUsed` is total gas cost in wei (units × price); `gasUsedUnits` is the gas units; `effectiveGasPrice` is wei per unit. `transactionLink` is a block-explorer URL when configured for the chain, otherwise empty.

**Web3 read steps** (`web3/check-balance`, `web3/check-token-balance`, `web3/check-allowance`, `web3/batch-read-contract`, etc.):

```json
{
  "success": true,
  "data": { /* read result, varies by step */ }
}
```

**Condition / control-flow** (`condition`, `for-each`, `code/run-code`, etc.):

```json
{
  "success": true,
  "data": { /* step result */ }
}
```

For-Each iterations produce one log row per iteration, each with its own `iterationIndex` (`0`, `1`, `2`, ...) and the parent For-Each node id in `forEachNodeId`.

**Errors**:

```json
{
  "success": false,
  "error": "Failed to initialize organization wallet: ..."
}
```

When `output.success === false`, the same message is mirrored to the top-level `error` field on the log row.

### Common consumption patterns

- **Show a run's tx hashes**: read `execution.transactionHashes` on this response, or just hit the [status](#get-execution-status) endpoint. Don't iterate `logs` for this.
- **Debug a failed run**: filter `logs` by `status: "error"`, then read `error` + `input` + `output`.
- **Gas analytics**: sum `output.gasUsed` across `nodeType` matching `web3/*` with `status: "success"`.
- **Per-iteration audit on a For-Each**: filter `logs` by `forEachNodeId === "<your-foreach-node-id>"` and sort by `iterationIndex`.

## Delete Executions

```http
DELETE /api/workflows/{workflowId}/executions
```

Bulk delete execution history for a workflow.
