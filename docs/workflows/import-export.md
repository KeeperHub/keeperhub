---
title: "Import/Export"
description: "Move workflows between accounts, share them, and version-control them as JSON."
---

# Import/Export

Workflows are JSON under the hood. KeeperHub lets you export a workflow you've built, edit or share the JSON outside the app, and import it back in (or into a different account). The same format is what the [Hub](/workflows/hub) uses when you duplicate a community template.

Good reasons to use export:

- **Move workflows between accounts.** Build in your dev org, ship to your prod org.
- **Version-control your automations.** Commit the JSON to git, review changes in PRs.
- **Share off-marketplace.** Send a colleague the JSON file directly.
- **Back up before risky edits.** Export, then go wild in the editor knowing you can revert.

## Exporting

Open a workflow, then click the **Download** icon in the top toolbar. The browser saves a `<workflow-slug>.workflow.json` file you can commit, mail, or pass to another KeeperHub user.

The export contains the workflow's name and description, every node and its config, every edge between them, and the integration-binding stubs (without your actual credentials). Run history and ownership are not exported.

### Export modes

The export dialog offers two modes.

- **Default (connection ids removed).** Each node's connection id, and any connection picked in a node's config, is left out. The file is safe to share with anyone and imports into any organization, which then picks its own connections.
- **Keep connection ids.** Tick **Keep connection ids** before exporting. The ids stay in the file and the file gets a top-level `"connectionIds": "kept"` field. Use this for files you apply inside the same organization, for example workflows kept in git and applied with Terraform. Credentials are never part of the file in either mode.

Over the API, add `?keepConnectionIds=true` to `GET /api/workflows/{id}/download` to get the second form.

## Importing

From the [Hub](/workflows/hub) or any workflow list view, click the **Upload** icon next to **New Workflow**, pick the JSON file, and KeeperHub creates a private copy in your account. The slug is auto-suffixed with `(Copy)` if the source name collides, and integration bindings are reset so you can attach your own connections before running.

A file exported with **Keep connection ids** keeps an id only when it is a connection of the organization you import into. Any other id is dropped, exactly as in the default form, and KeeperHub tells you how many steps need a connection picked. An import never binds a connection from another organization.

## What's in the JSON

Every export has the same six top-level keys, plus `connectionIds` when connection ids were kept. The exact limits and the rules an import checks are on the [workflow definition](/workflows/definition#export-file-format) page.

- `version`: schema version of the export format. Currently `1`.
- `exportedAt`: ISO 8601 timestamp of when the export was generated. Required, and validated as a datetime on import.
- `workflow`: the workflow's `name` and `description`.
- `nodes`: array of up to 200 nodes. Each has `id`, `type`, `position` (canvas coordinates), and `data` (`label`, `type`, `config`, and optionally `description`, `status`, `enabled`). No other keys are accepted on a node or its `data`.
- `edges`: array of up to 500 edges connecting nodes by `id`. Conditional branches use `sourceHandle` set to `"true"` or `"false"`, and a For Each uses `"loop"` or `"done"`.
- `integrationBindings`: which connections (Discord, Slack, etc.) the workflow uses, as `{ nodeId, integrationType }` entries. Each `nodeId` must match a node. Empty array if the workflow has no integration nodes.
- `connectionIds` (optional): `"kept"` when the export kept its connection ids. Absent means they were removed.

## Examples

### Wallet balance alert with PagerDuty

A scheduled trigger checks an ETH balance every 10 minutes. If it falls below 1 ETH, a PagerDuty alert fires; otherwise the alert is auto-resolved. This is the canonical conditional pattern: trigger → action → condition → branched actions.

```json
{
  "version": 1,
  "exportedAt": "2026-04-28T01:13:20.004Z",
  "workflow": {
    "name": "Wallet balance below 1 ETH",
    "description": "Monitor a wallet's ETH balance. Triggers a PagerDuty alert when it drops below 1 ETH, resolves when balance is restored."
  },
  "nodes": [
    {
      "id": "trigger",
      "type": "trigger",
      "position": { "x": 100, "y": 250 },
      "data": {
        "type": "trigger",
        "label": "Every 10 Minutes",
        "config": {
          "triggerType": "Schedule",
          "scheduleCron": "*/10 * * * *"
        }
      }
    },
    {
      "id": "check-balance",
      "type": "action",
      "position": { "x": 350, "y": 250 },
      "data": {
        "type": "action",
        "label": "Check Balance",
        "config": {
          "actionType": "web3/check-balance",
          "network": "1",
          "address": "0x0000000000000000000000000000000000000000"
        }
      }
    },
    {
      "id": "condition-low",
      "type": "action",
      "position": { "x": 600, "y": 250 },
      "data": {
        "type": "action",
        "label": "Balance < 1 ETH",
        "config": {
          "actionType": "Condition",
          "condition": "{{@check-balance:Check Balance.balance}} < 1"
        }
      }
    },
    {
      "id": "pd-alert",
      "type": "action",
      "position": { "x": 850, "y": 150 },
      "data": {
        "type": "action",
        "label": "PD Alert",
        "config": {
          "actionType": "webhook/send-webhook",
          "webhookUrl": "https://events.pagerduty.com/v2/enqueue",
          "webhookMethod": "POST",
          "webhookHeaders": "{\"Content-Type\": \"application/json\"}",
          "webhookPayload": "{\"event_action\":\"trigger\",\"routing_key\":\"...\",\"dedup_key\":\"low-balance\",\"payload\":{\"summary\":\"Wallet balance below 1 ETH\",\"severity\":\"critical\",\"...\":\"...\"}}"
        }
      }
    },
    {
      "id": "pd-resolve",
      "type": "action",
      "position": { "x": 850, "y": 350 },
      "data": {
        "type": "action",
        "label": "PD Resolve",
        "config": {
          "actionType": "webhook/send-webhook",
          "webhookUrl": "https://events.pagerduty.com/v2/enqueue",
          "webhookMethod": "POST",
          "webhookPayload": "{\"event_action\":\"resolve\",\"routing_key\":\"...\",\"dedup_key\":\"low-balance\"}"
        }
      }
    }
  ],
  "edges": [
    { "id": "e1", "source": "trigger",        "target": "check-balance" },
    { "id": "e2", "source": "check-balance",  "target": "condition-low" },
    { "id": "e4", "source": "condition-low",  "target": "pd-alert",   "sourceHandle": "true",  "type": "animated" },
    { "id": "e5", "source": "condition-low",  "target": "pd-resolve", "sourceHandle": "false", "type": "animated" }
  ],
  "integrationBindings": []
}
```

The `webhookPayload` strings have been trimmed for readability; in a real export they hold the full PagerDuty payload verbatim. Notice the two edges out of `condition-low`: one with `sourceHandle: "true"` (alert) and one with `"false"` (resolve). That's how condition nodes encode if/else branches.

### Scheduled contract call

A daily scheduled trigger calls a contract's `harvest` function through `web3/write-contract`. There is no condition node because the call is unconditional. The generic write action takes the contract in `contractAddress`, the ABI as a JSON string in `abi`, the function name in `abiFunction`, and the arguments as a JSON-encoded array string in `functionArgs`.

```json
{
  "version": 1,
  "exportedAt": "2026-01-01T12:00:00.000Z",
  "workflow": {
    "name": "Daily harvest",
    "description": "Calls harvest on a staking contract once a day."
  },
  "nodes": [
    {
      "id": "trigger",
      "type": "trigger",
      "position": { "x": 0, "y": 0 },
      "data": {
        "type": "trigger",
        "label": "Daily 12:00 UTC",
        "config": {
          "triggerType": "Schedule",
          "scheduleCron": "0 12 * * *",
          "scheduleTimezone": "UTC"
        }
      }
    },
    {
      "id": "harvest",
      "type": "action",
      "position": { "x": 0, "y": 160 },
      "data": {
        "type": "action",
        "label": "Harvest rewards",
        "config": {
          "actionType": "web3/write-contract",
          "network": "1",
          "contractAddress": "0x1111111111111111111111111111111111111111",
          "abi": "[{\"type\":\"function\",\"name\":\"harvest\",\"stateMutability\":\"nonpayable\",\"inputs\":[],\"outputs\":[]}]",
          "abiFunction": "harvest",
          "functionArgs": "[]"
        }
      }
    }
  ],
  "edges": [
    { "id": "e1", "source": "trigger", "target": "harvest" }
  ],
  "integrationBindings": []
}
```

This is the minimum viable export: two nodes, one edge. `exportedAt` and each node's `position` are required, so include them for every node. The config keys of every action are listed in the [action reference](/plugins/reference).
