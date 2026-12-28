---
title: "MCP Server"
description: "Model Context Protocol server for AI agents to build and manage KeeperHub workflows programmatically."
---

# MCP Server

The KeeperHub MCP server exposes tools over the Model Context Protocol, enabling AI agents to create, execute, and monitor blockchain automation workflows.

## Connect to KeeperHub MCP

### Remote (recommended)

Connect directly to KeeperHub's hosted MCP server. No local process or CLI installation needed.

```bash
claude mcp add --transport http --scope user keeperhub https://app.keeperhub.com/mcp
```

Then run `/mcp` inside Claude Code to complete the OAuth authorization via browser. The consent screen shows the client name and the host that approval sends you to, so check that the host is the app you expect before approving. Access that can change things or send funds also asks for your two-factor codes, or a wallet signature; read-only access does not. Once you approve, the token is stored automatically.

For headless or CI environments where browser auth is not available, pass an API key:

```bash
claude mcp add --transport http --scope user keeperhub https://app.keeperhub.com/mcp \
  --header "Authorization: Bearer kh_your_key_here"
```

### Via Claude Code Plugin

Install the [Claude Code Plugin](/agent/claude-code-plugin) for additional skills and slash commands on top of the MCP tools. The plugin connects to the same remote endpoint.

### Local via kh CLI (deprecated)

The [`kh` CLI](https://github.com/KeeperHub/cli) can run a local MCP server over stdio via `kh serve --mcp`. This is deprecated in favor of the remote endpoint above and will be removed in a future release.

## Per-Workflow MCP Servers

In addition to the aggregate server at `/mcp`, every listed marketplace workflow is also reachable as its own narrow MCP server at `/mcp/w/<slug>`. The aggregate server exposes the generic `call_workflow(slug, inputs)` dispatcher; the per-workflow form registers a single tool named after the workflow's listed slug, with the workflow's actual input schema and description.

This matters because LLMs select tools from `tools/list` in a single decision step. A typed, named tool with a real input schema is picked in one turn. A generic dispatcher requires a multi-turn discover-then-call dance, costs more tokens, and has lower selection accuracy.

### Install

```bash
claude mcp add --transport http --scope user my-workflow https://app.keeperhub.com/mcp/w/<slug> \
  --header "Authorization: Bearer kh_your_key_here"
```

Replace `<slug>` with the workflow's listed slug (visible on its marketplace page) and `my-workflow` with whatever name you want the server to appear under. The same Bearer-token rules apply — any valid `kh_` API key or OAuth token works.

### What the agent sees

After install, the AI's tool inventory gains exactly one tool: the workflow itself, with its real name as `title`, the workflow's description, and the listed input schema. There is no `search_workflows` step and no `call_workflow` indirection. The LLM picks the tool by name and shape.

### Cross-organization calls

Any valid bearer can call any listed workflow regardless of which organization owns the workflow. Listed workflows are open to all callers by design. Unlisted slugs return 404.

### Paid workflows

Paid listings return an HTTP 402 with an x402 challenge. The MCP transport surfaces this as a tool error with the full challenge body in the response text. To autopay, install the [agentic wallet](/agent/agentic-wallet) — its PreToolUse safety hook intercepts the 402, evaluates the price against your safety thresholds, signs the payment, and retries.

### Compared to the aggregate server

| | Aggregate `keeperhub` MCP | Per-workflow MCP |
|---|---|---|
| URL | `https://app.keeperhub.com/mcp` | `https://app.keeperhub.com/mcp/w/<slug>` |
| Tools | Workflow CRUD, execution, search, `call_workflow`, integrations, templates | Exactly one — the workflow itself |
| Input typing | `call_workflow(slug, inputs: object)` | Workflow's real `inputSchema` |
| Best for | Building, browsing, executing arbitrary workflows in your org | Calling one specific listed workflow |
| Auth | OAuth or `kh_` token | Same |
| Org scoping | Calls scoped to your org | Cross-org calls allowed for listed workflows |

### Removing

```bash
claude mcp remove my-workflow
```

## Authentication

The MCP endpoint supports two authentication methods:

**OAuth 2.1 (browser-based):** When you add the remote MCP server, Claude Code discovers the OAuth metadata at `/.well-known/oauth-authorization-server` and opens a browser for authorization. Tokens are managed automatically (1-hour access tokens, 30-day refresh tokens).

**API keys (headless):** Pass an organization API key (`kh_` prefix) as a Bearer token. Create one at [app.keeperhub.com](https://app.keeperhub.com) under Settings > Developer > API keys > Organisation keys.

## What a Connected Agent May Do

Every agent connected through OAuth appears under Settings > Developer >
Agents, grouped by the person who connected it, with when each session was last
used. Any member can end their own sessions; owners and admins can see and end
everyone's.

What an agent may do is the **lower** of two things:

| | Set by | Applies |
|---|---|---|
| The session's scope | the person, when they approve the client | fixed at that moment |
| The person's limit | an owner or admin | to every agent that person runs |

The limit is checked on every call rather than written into the token, so:

- Lowering a limit takes effect within about a minute. Nothing has to be
  reconnected and no session is ended.
- Reconnecting cannot raise what a limit allows. A fresh approval is recorded
  as asked for, but every call it makes is still held to the limit.
- Raising a limit again restores what the session and the person already had,
  because neither is rewritten when a limit moves.

A call beyond the limit returns `403 insufficient_scope` naming what the
connection is allowed. Reauthorizing does not change it; only an owner or admin
can raise the limit.

Ending a session is different: the session is deleted and its credentials stop
working immediately, so that agent has to be connected again.

Organization API keys (`kh_`) are not agent connections and are managed under
Settings > Developer > API keys.

## Organization Scoping

Each MCP connection is scoped to a single organization. The org is determined by your authentication method:

- **OAuth:** The org active in your browser session when you approve the authorization request.
- **API key:** The org the key was created in (visible on the API Keys page).

All tools operate within this org -- listing workflows, creating workflows, executing, and viewing integrations. There is no way to access another org's resources from the same connection.

Organization settings endpoints apply the same binding: an OAuth token or API key can act only on the organization it belongs to, even when its user is a member of others. Revoking an agent connection requires the `mcp:write` scope.

### Switching Organizations

To work with a different org, re-authenticate:

**OAuth (Claude Code):** Switch your active org at [app.keeperhub.com](https://app.keeperhub.com) using the org switcher, then reconnect the MCP server. In Claude Code, remove and re-add the server:

```bash
claude mcp remove keeperhub
claude mcp add --transport http --scope user keeperhub https://app.keeperhub.com/mcp
```

Complete the OAuth flow again -- the new active org will be captured.

**API key:** Create a separate API key in the target org and update the MCP server configuration with the new key.

### Working with Multiple Organizations

If you regularly work across multiple orgs, add a separate MCP server entry for each:

```json
{
  "mcpServers": {
    "keeperhub-acme": {
      "type": "http",
      "url": "https://app.keeperhub.com/mcp",
      "headers": { "Authorization": "Bearer kh_acme_key" }
    },
    "keeperhub-personal": {
      "type": "http",
      "url": "https://app.keeperhub.com/mcp",
      "headers": { "Authorization": "Bearer kh_personal_key" }
    }
  }
}
```

Each server entry has its own tool namespace, so the AI agent can distinguish which org to target based on the server name.

## Tools Reference

The server registers more than 30 tools. Call `tools_documentation` (or `list_action_schemas`) at runtime for the authoritative, always-current set.

### Workflow Management

| Tool | Description |
|------|-------------|
| `list_workflows` | List all workflows for the organization. Optionally filter by `projectId` or `tagId`. |
| `get_workflow` | Get a single workflow by ID, including nodes, edges, and configuration. |
| `create_workflow` | Create a workflow with nodes and edges. Created disabled by default; pass `enabled=true` to make schedule, event, block, or webhook triggers fire immediately. Pass `idempotency_key` so cold-start retries are safe. |
| `update_workflow` | Update a workflow's name, description, nodes, edges, project/tag assignment, or enabled state. Set `enabled=false` to stop triggers without deleting the workflow. |
| `delete_workflow` | Permanently delete a workflow. This action is irreversible. |
| `validate_workflow` | Check a workflow's structural and Web3-specific correctness before creating or executing it. Send as problems come back as `invalid-send-mode`, including a Send as Bundle step's `notBefore` (unix seconds or an ISO 8601 date with a time zone; 13, 16 or 19 digits are refused; only on networks with fixed slots) and `sendAheadBlocks` (0 to 3, and at most 5 with `bundleBlocks`), and either one set on a step whose `sendMode` is not `"bundle"`; see [Send ahead with Not before](/plugins/web3#send-ahead-with-not-before). |
| `prepare_test_pin_data` | Return the JSON Schema each node expects as pin data, so an agent can construct valid test inputs. |
| `validate_cron` | Validate a cron expression or interval schedule before wiring a schedule trigger. |

#### Cold start and retries

`create_workflow` and `ai_generate_workflow` may return a structured cold-start
error (`code: upstream_cold_start`) when the app is waking from idle (HTTP 502,
503, or 504). The error includes `retryAfterSeconds` and a hint to retry with the
same `idempotency_key`. Wait the suggested interval, then retry once or twice with
bounded backoff. Connection errors and DNS failures are **not** cold-start signals.

Most MCP tool calls use a 55-second client-side fetch timeout. Long-running
execute tools (`execute_workflow`, `execute_transfer`, `execute_contract_call`,
`execute_check_and_execute`, `execute_protocol_action`, `top_up_gas`,
`call_workflow`, `get_direct_execution_status`) disable that cap so on-chain work is not aborted
mid-flight.

### Execution

| Tool | Description |
|------|-------------|
| `execute_workflow` | Trigger a manual execution. Returns an execution ID for status polling. |
| `get_execution` | Get combined status and step-by-step logs for an execution in one response. Replaces the earlier `get_execution_status` + `get_execution_logs` pair. See [Get Execution](/agent/mcp-get-execution) for the full response shape, including `transactionHashes` (receipt objects, not plain hash strings), which fields are numbers versus strings, and the order log entries arrive in. |
| `get_execution_status` | **Deprecated (v1.13)** — status only. Use `get_execution`. |
| `get_execution_logs` | **Deprecated (v1.13)** — logs only. Use `get_execution`. |
| `list_executions` | List workflow and direct executions with cursor pagination, with the [run times](/api/executions#run-times) of each run. Can filter by latency, startup time and execution time. |
| `get_run_times` | Average startup, execution or total time of the workflow runs over a range, with the slowest runs and workflows. See [Get Run Times](/api/analytics#get-run-times). |

### Agent utilities

| Tool | Description |
|------|-------------|
| `get_spending_limits` | Read org daily direct-execution spending caps and usage. |
| `test_notification` | Test an integration (Discord, Slack, etc.) without saving credentials. May send a real test message. |
| `tempo_sign_and_hold` | Sign a Tempo transfer and hold for later broadcast (org owner). Scheduled broadcast and immediate release are both available to OAuth/`mcp:write` callers; interactive browser sessions still require step-up MFA on release. |
| `tempo_cancel_hold` | Cancel a pending held payment. |
| `tempo_release_hold` | Broadcast a held payment now. Org owner only. Interactive sessions require step-up MFA; OAuth and API-key callers may release without MFA. |

### Direct On-Chain Execution

| Tool | Description |
|------|-------------|
| `execute_transfer` | Transfer native or ERC20 tokens to a recipient. Requires a wallet integration. |
| `execute_contract_call` | Call a smart contract function. Returns the result for view/pure calls, or an execution ID for state-changing calls. |
| `execute_check_and_execute` | Read one supported scalar and conditionally execute an action. Solidity integers support every operator; `address` and `bytes1` through `bytes32` support `eq`/`neq`. |
| `top_up_gas` | Convert USDC in the org wallet into native ETH on the same wallet (approve, Uniswap swap with a server-side quoted floor, WETH unwrap; all gas-sponsored). Takes `chain_id` and `amount_usdc`, capped by the per-call stablecoin limit and a daily gas top-up limit per organization. No dry run. The response lists each step so a partial run is explicit. See [Gas Top-Up](/api/direct-execution#gas-top-up). |
| `get_direct_execution_status` | Get the status of a direct execution (transfer or contract call), including the transaction hash and result. |

### Safely preflight direct writes

All three direct execution tools accept an optional `simulate` boolean. Set it
to `true` first to estimate gas and catch a revert without signing or
broadcasting. If the successful tool result has `success: true` and
`wouldRevert: false`, repeat the tool call with the same transaction arguments,
omit `simulate`, and add a unique `idempotency_key`. Then poll
`get_direct_execution_status` with bounded backoff until it returns `completed`
or `failed`.

For example, preflight a Base Sepolia transfer:

```json
{
  "chain_id": "84532",
  "to_address": "0xRecipient",
  "amount": "0.01",
  "simulate": true
}
```

`simulate` must be the JSON boolean `true`, not the string `"true"`. A
simulation never returns a transaction hash because nothing is broadcast. A
revert or invalid simulation is surfaced as an MCP tool error; the error text
includes the REST error JSON when available. Treat any tool error as a hard
stop. View/pure calls and a check whose condition is false return their normal
read/no-action result instead of a simulation envelope.

Simulation is currently EVM-only. Solana transfers on chain IDs `101` and
`103` can still broadcast through `execute_transfer`, but the MCP tool rejects
`simulate: true` for those IDs and their aliases before making an API call. See
[Direct Execution](/api/direct-execution) for response shapes, retry semantics,
and the authoritative safe first-write sequence.

### Protocol Actions (DeFi)

| Tool | Description |
|------|-------------|
| `search_protocol_actions` | Search available protocol actions across supported DeFi protocols. Call this first to discover actions and their parameters. Each result includes `protocolDirectExecution`; when true, use `execute_protocol_action`. When false, use the action-specific sibling tool (such as `execute_transfer` or `execute_contract_call`) or workflow execution. |
| `execute_protocol_action` | Execute a DeFi protocol action. The `actionType` follows `protocol/action-slug` (for example `aave-v3/supply`). |

### AI Generation

| Tool | Description |
|------|-------------|
| `ai_generate_workflow` | Generate a complete workflow from a natural language description. |

### Action Schemas and Plugins

| Tool | Description |
|------|-------------|
| `list_action_schemas` | List available action schemas, triggers, and supported chains. Each chain includes a `status` field (stable, experimental, deprecated). |
| `get_plugin` | Get schema details for a specific plugin or integration type. |
| `search_plugins` | Deprecated. Use `list_action_schemas` instead. |

### Templates

| Tool | Description |
|------|-------------|
| `search_templates` | Search pre-built workflow templates. |
| `deploy_template` | Clone a public template into the organization as a new workflow. Refused with nothing copied when a Send as Bundle step cannot be used by your organization (see [Duplicate Workflow](/api/workflows#duplicate-workflow)). A step that sent through a Safe that isn't in your organization's wallets has no sender in the clone and does not run until you pick one (your Default Sender, your EOA or one of your Safes); `stepsNeedingSender` in the result lists those steps. |
| `get_template` | Deprecated. Use `get_workflow` instead. |

### Marketplace Listings

| Tool | Description |
|------|-------------|
| `search_workflows` | Search listed workflows callable by external agents. Returns slug, description, input schema, and price. |
| `call_workflow` | Invoke a listed workflow. Read workflows execute and return a result; write workflows return unsigned calldata. Paid listings return an x402 challenge (this tool does not auto-pay). |
| `list_workflow` | Publish a workflow to the marketplace catalog. Idempotent. A read workflow with a step that sends or signs from the organization's wallet is refused with `WALLET_STEP_IN_READ_LISTING`, because anyone who calls it would run that step. Refused for API key and OAuth callers while the workflow has a step that sends from the EOA. |
| `unlist_workflow` | Remove a workflow from the catalog. The slug is preserved for re-listing. |
| `update_workflow_listing` | Edit listing metadata (description, tags, category, chain, schemas). Changing the price or schemas is refused for API key and OAuth callers while the workflow has a step that sends from the EOA. |
| `get_workflow_listing` | Read a workflow's public listing metadata by slug. No auth required. |

### Integrations

| Tool | Description |
|------|-------------|
| `list_integrations` | List configured integrations (credentials) for the organization. |
| `get_wallet_integration` | Get details for a wallet integration. Confirms the organization has a wallet configured; write action nodes never carry an integrationId of their own. |

### Documentation

| Tool | Description |
|------|-------------|
| `tools_documentation` | Get documentation for the KeeperHub MCP tools, including examples and best practices. |

## Resources

The server exposes two MCP resources:

| URI | Description |
|-----|-------------|
| `keeperhub://workflows` | List of all workflows |
| `keeperhub://workflows/{id}` | Full workflow configuration |

## Creating a Workflow

A typical workflow creation flow:

1. **Discover actions** -- call `list_action_schemas` with a category to see available action types and their required fields
2. **Build nodes** -- construct trigger and action nodes with the correct `actionType` values
3. **Connect nodes** -- define edges from trigger to actions in execution order
4. **Create** -- call `create_workflow` with nodes and edges (auto-layouts positions)
5. **Test** -- call `execute_workflow` and poll `get_execution`

### Node Structure

```json
{
  "id": "check-balance",
  "type": "action",
  "data": {
    "label": "Check Balance",
    "description": "Check wallet ETH balance",
    "type": "action",
    "config": {
      "actionType": "web3/check-balance",
      "network": "11155111",
      "address": "0x..."
    },
    "status": "idle"
  }
}
```

Trigger nodes use `type: "trigger"` with a `triggerType` in the config (`Manual`, `Schedule`, `Webhook`, `Event`, `Block`).

### Edge Structure

Edges connect nodes and define execution flow:

```json
{
  "id": "edge-1",
  "source": "trigger-1",
  "target": "check-balance"
}
```

For **Condition nodes** and **For Each nodes**, edges require a `sourceHandle` field:

```json
{
  "id": "edge-2",
  "source": "condition-1",
  "target": "send-alert",
  "sourceHandle": "true"
}
```

| Source Node Type | sourceHandle Values |
|------------------|---------------------|
| Condition | `"true"` or `"false"` |
| For Each | `"loop"` or `"done"` |
| Other nodes | Omit field |

### Condition Nodes

Condition nodes have dual output paths with `true` and `false` source handles. Connect downstream nodes to the appropriate handle to create if/else logic in a single Condition node.

Conditions support these operators: `==` (soft equals), `===` (equals), `!=` (soft not equals), `!==` (not equals), `>`, `>=`, `<`, `<=`, `contains`, `startsWith`, `endsWith`, `matchesRegex`, `notMatchesRegex`, `isEmpty`, `isNotEmpty`, `exists`, `doesNotExist`, `isNull`, `isNotNull`, `isUndefined`, `isNotUndefined`.

`matchesRegex` and `notMatchesRegex` take an [RE2](https://github.com/google/re2/wiki/Syntax) pattern: close to JavaScript's syntax, without lookahead, lookbehind, back-references or `\u` escapes. Start it with `(?i)` to ignore case. The pattern must be typed, not a template reference. In a visual rule, `rightOperand` is the pattern exactly as it should run, e.g. `^0x[0-9a-fA-F]{40}$`, with spaces at either end trimmed. A pattern that is one quoted string, or `/.../` with flags or regex syntax inside, is refused; to match a quote, put a backslash before it in the pattern. In JSON, each backslash and quote of the pattern gets one more backslash, e.g. `{ "leftOperand": "{{@n1:Webhook.message}}", "operator": "matchesRegex", "rightOperand": "^\\\"ok\\\"$" }` for the pattern `^\"ok\"$`. In an expression, write `matchesRegex({{@nodeId:Label.field}}, "^0x[0-9a-fA-F]{40}$")` and double each backslash inside the quotes (`"^\\d+$"`); `notMatchesRegex` is a rule operator only, so write `!matchesRegex(...)` for it. A list or object value fails the run; `null` is tested as the text `null`. A missing value fails the run.

Regex limits:

- Per Condition that uses `matchesRegex`: at most 16 calls (the negated form included) and 10,000 characters, each `{{...}}` reference counting as about 4. Other conditions have no length limit.
- Per pattern: up to 512 characters and 1,000 compiled steps. Per tested value: up to 4,096 characters.
- Per workflow, counting enabled Conditions only (their rules when they have them, otherwise their text; not Filter Array), including those on branches a run does not take: at most 32 Conditions that use `matchesRegex`, at most 100,000 characters of them, and their distinct patterns at most 5,000,000 to prepare together (2,000 per character plus 400 per step, roughly 2,000 pattern characters; identical patterns count once). See the limits table in [Creating Workflows](/workflows/creating#operators).
- Matching: 5,000,000 (steps x characters) per Condition check and 10,000,000 per run, loops included. For more items use Filter Array.
- A save is refused, with the reason and node in `invalidFields`, when an enabled Condition that uses `matchesRegex` would fail any run that reaches it (a bad pattern, too many calls, too long, a parse error) or the workflow is over a total. Only the first problem is reported, on one node: for a total length or pattern cost, the Condition with the most. When the cost is reported as "more than N%" (too far over to measure), the named node is only a place to start. The editor shows a workflow total on every regex Condition. Conditions without `matchesRegex` save as before.
- A workflow that runs anyway (one saved before these limits, or a copy) with a regex Condition over 10,000 characters or over a total fails at its start, before any step runs.

Conditions reference previous node outputs using template syntax: `{{@nodeId:Label.field}}`.

## Web3 Action Reference

### Read Actions (no wallet required)

| Action | Required Fields |
|--------|----------------|
| `web3/check-balance` | `network`, `address` |
| `web3/check-token-balance` | `network`, `address`, `tokenConfig` |
| `web3/get-spl-token-balance` | `network`, `address`, `tokenConfig` |
| `web3/read-contract` | `network`, `contractAddress`, `abi`, `abiFunction` |

### Write Actions (require a wallet integration)

| Action | Required Fields |
|--------|----------------|
| `web3/transfer-funds` | `network`, `recipientAddress`, `amount` |
| `web3/transfer-token` | `network`, `recipientAddress`, `tokenConfig`, `amount` |
| `web3/write-contract` | `network`, `contractAddress`, `abi`, `abiFunction` |

`tokenConfig` is a token-select value (which token on which network), not a bare address. Write actions require the organization's wallet integration to be configured; there is no per-action `walletId` field. Use `get_wallet_integration` to confirm the wallet is set up.

The `network` field accepts chain IDs as strings: `"1"` (Ethereum mainnet), `"11155111"` (Sepolia), `"8453"` (Base), `"42161"` (Arbitrum), `"137"` (Polygon).

### `web3Connection` field

`web3/write-contract`, `web3/batch-write-contract`, `web3/approve-token`,
`web3/transfer-funds`, `web3/transfer-token` and `robinhood/trade-stock-token`
take an optional `web3Connection` that selects which of the organization's
signers the transaction is sent from:

| Value | Signer |
|-------|--------|
| omitted, `""`, or `"default"` | Organization policy for that chain: the configured Safe with its active role, the configured Safe owner-signed when no role is active, or the organization EOA when no Safe is active there. All three values are the same branch. |
| `"eoa"` | The Turnkey EOA directly, bypassing the organization's Safe policy. |
| `"safe:<safeWalletId>"` | A specific Safe belonging to the organization, with its Sender toggle on. No MCP tool lists Safe ids: pick a Safe in the editor, or use `"default"`. |
| `"needs-sender"` | None: set by a copy or import on a step whose Safe isn't in the organization's wallets. The step does not run until you set one of the values above. An import keeps any it finds in the file. A save keeps it only on a step that holds it or held it in one of the workflow's saved versions, and refuses it on any other step. On `web3/batch-write-contract`, which takes no Safe, a kept mark does nothing: the step runs as if no sender were set. |

Any other value is refused at save, and so is a template: the sender must be a
fixed value. `web3/batch-write-contract`
sends every call from the EOA, so it refuses `"safe:<safeWalletId>"`, and its
run fails when the organization's Default Sender on that chain is a Safe.
`web3/transfer-funds` reads the field on EVM networks only; on a Solana network
it is treated like the actions below.

No other action reads the field. A value already stored on one is dropped when
the workflow is saved, except `"needs-sender"`, which stays and does nothing
there, so switching the step back to an action or network that reads the field
still needs a sender. A new value other than empty or `"default"` from an API
key or MCP (OAuth) caller is refused with `INVALID_FIELD_VALUE`; the editor
drops it instead:

- protocol write actions (Aave, Lido, Morpho, Uniswap and the rest) always send
  from the Default Sender under organization policy;
- `web3/sign-typed-data` always signs with the organization's EOA;
- the Solana write actions always use the organization's Solana wallet.

Only someone in the editor can set or change a step that sends from the EOA.
An API key or MCP (OAuth) caller that sends `"eoa"` on a new step, or on a
stored EOA step whose config differs in any key (action, network, contract,
function, arguments or any other) or that it enables or disables, gets
`INVALID_FIELD_VALUE`. A step that sets `web3Connection` must not share its
`id` with another step.

While a workflow has a step that sends from the EOA, an API key or MCP caller
cannot change the workflow at all:

- Every node (its type, label, config and `enabled` flag) and every edge (its
  source, target and handles) must stay as stored. Labels are locked because
  template references resolve by label. Only node descriptions and positions,
  and edge ids and labels, may differ.
- It can send the workflow back exactly as stored. Or, in a request of its own
  that changes nothing else, it can remove the EOA choice: set those steps to
  `"default"` or a Safe (`web3/batch-write-contract` takes `"default"` only),
  or delete them. That changes the wallet the steps send from, so ask the user
  before doing it. Once no step sends from the EOA, later requests are free.
- It cannot turn the workflow on while it is off (`enabled: true` on
  `update_workflow`), because that restarts its schedule, event, block and
  webhook triggers. A manual run (`execute_workflow`, or
  `POST /api/workflows/{id}/execute`) still works while it is off.
- It cannot widen who can trigger the workflow or with what: listing it
  (`isListed: true`, the go-live endpoint, or `list_workflow` and
  `update_workflow_listing` at `/api/mcp/workflows/{id}/listing`), changing
  `priceUsdcPerCall`, `inputSchema` or `outputMapping`, or making it more
  visible (private to unlisted or public).
- These stay free: renaming the workflow, turning it off, sending
  `enabled: true` while it is already on, unlisting it, making it private, and
  changing its tags or project.

Anything else gets `INVALID_FIELD_VALUE`, naming the EOA step. Ask the user to
make the change in the editor.

In an organization whose Default Sender is a Safe, an API or MCP caller
therefore cannot make a new `web3/batch-write-contract` step run: pick EOA in
the editor, or use `web3/write-contract` steps.

A copy within the same organization keeps every value, `"eoa"` included, the
same as the original. A workflow copied from another organization, or imported
from a file, drops `"eoa"` and `"default"`, so the new organization's own policy
applies. It keeps a `"safe:<safeWalletId>"` value only where that organization
owns the Safe, on a step that takes a Safe. A step on any other Safe is left
with `"needs-sender"` and does not run until one is set; it never falls back to
the Default Sender. A step that does not read the field loses the Safe and is
not marked.

Leave it unset unless you intend to override organization policy for that
node. There is no other per-node signer field: `integrationId` is a database
integration id and is **not** read by any web3 step, so setting it on a
`web3/*` node has no effect on which wallet signs. `validate_workflow` warns
when it is present on a write node.

### `abiFunction` field

For `web3/read-contract` and `web3/write-contract`, the `abiFunction` field is the function as it appears in the contract's ABI. Pass the plain name for unique functions (`"balanceOf"`) or the full signature for overloaded ones (`"transfer(address,uint256)"`).

## Error Handling

All tools return errors in this format:

```json
{
  "content": [{ "type": "text", "text": "Error: <message>" }],
  "isError": true
}
```

| Code | Meaning |
|------|---------|
| 401 | Invalid or missing API key |
| 404 | Workflow or execution not found |
| 400 | Invalid parameters -- or a dry-run failure; inspect `code`, then `failureKind` and `wouldRevert` (see below) |
| 500 | Server error |

### Actionable dry-run failures

A `400` from `execute_transfer`, `execute_contract_call`, or
`execute_check_and_execute` with `simulate: true` is not always a bad request. Classify
the body in this order:

1. A string `code` together with `wouldRevert: true` is an attributed preflight failure. Attributed
   codes are a closed set: `insufficient_balance` (native shortfall), `insufficient_allowance`, `insufficient_token_balance`,
   `contract_paused`, `contract_not_paused`, `caller_not_authorized`, `reentrancy_blocked`, `role_condition_violation`,
   `safe_signature_invalid`, `safe_insufficient_gas`, `safe_not_authorized`, and `panic` (with the exact panic number
   in `panicCode`, for example `"0x11"`). `caller_not_authorized` is an on-chain revert, not the API auth code `unauthorized`.
   A native shortfall remains `failureKind: "validation"` because preflight did not produce
   a decoded EVM revert; true reverts carry `failureKind: "revert"`.
2. Both `failureKind: "revert"` and `wouldRevert: true` mean the simulated call reverted.
3. Other `failureKind: "validation"` bodies are deterministic simulation failures
   without an attributed code. They can reflect call construction or chain state, and
   the MCP layer leaves them unchanged.

The tools augment the first two cases. A coded failure starts with
`Simulation preflight failed`; a true revert starts with `Simulation reverted`. Both
diagnostics name the stage, reason, machine-readable code when present, sender, and
low-level call target. For an ERC-20 transfer, the call target is the token contract,
not the transfer recipient, which is encoded in calldata. Uncoded validation failures
are left untouched. The original `API call failed: 400 ...` line is kept first, so callers
that match on it are unaffected.

The simulated sender is the organization wallet. If your org routes writes through a
Safe, that is not the account the broadcast spends from -- see
[Known limitation](/api/direct-execution#known-limitation).
