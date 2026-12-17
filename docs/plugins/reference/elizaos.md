---
title: "ElizaOS action reference"
description: "Action types, configuration fields and outputs for the ElizaOS integration."
---

# ElizaOS action reference

> This page is generated from the plugin registry. Do not edit it by hand.

Trigger actions and dispatch intents to autonomous ElizaOS agent servers

Set `actionType` in a node's config to the action type shown under each heading. See the [workflow definition](/workflows/definition) page for the node format.

| Action | Action type |
| --- | --- |
| Trigger Agent Action | `elizaos/execute-agent-action` |

## Trigger Agent Action

Action type: `elizaos/execute-agent-action`. Connection: required (`elizaos`).

Dispatch an intent or action payload to an ElizaOS agent

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `action` | `string` | Yes |  |  | Action Name. The action handler or intent to trigger in ElizaOS. |
| `agentId` | `string` | Yes |  |  | Agent ID. Target agent character UUID identifier. Required. |
| `payload` | `string` | No |  |  | Payload JSON. JSON payload containing parameters for the agent. |
| `userId` | `string` | No |  |  | User ID (Optional). Optional UUID of the caller for v1 messaging sessions. Defaults to a generated UUID. |
| `path` | `string` | No |  |  | Endpoint Path (Optional). Optional custom endpoint path for plugin-mounted routes. Supports \{agentId\} token replacement. If omitted, defaults to the ElizaOS v1 Sessions API (/api/messaging/sessions). |

### Outputs

| Output | Description |
| --- | --- |
| `success` | Whether the agent action executed successfully |
| `response` | Agent response or action output payload |
| `error` | Error description if execution failed |
| `errorClass` | Fault domain category (user, system, external, provider) |
