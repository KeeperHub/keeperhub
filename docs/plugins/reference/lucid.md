---
title: "Lucid Agents action reference"
description: "Action types, configuration fields and outputs for the Lucid Agents integration."
---

# Lucid Agents action reference

> This page is generated from the plugin registry. Do not edit it by hand.

Discover and call Lucid agent entrypoints. Priced entrypoints return their x402 payment terms; this plugin never signs or pays

For guidance and examples see the [Lucid Agents guide](/plugins/lucid).

Set `actionType` in a node's config to the action type shown under each heading. See the [workflow definition](/workflows/definition) page for the node format.

| Action | Action type |
| --- | --- |
| Discover Agent | `lucid/discover-agent` |
| Call Entrypoint | `lucid/call-entrypoint` |

## Discover Agent

Action type: `lucid/discover-agent`. Connection: not required.

Read a Lucid agent's card at /.well-known/agent-card.json and list its entrypoints, which ones are priced, and what they cost

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `agentUrl` | `string` | Yes |  |  | Agent URL. |

### Outputs

| Output | Description |
| --- | --- |
| `success` | Whether the card was read |
| `name` | Agent name |
| `description` | Agent description |
| `version` | Agent version |
| `entrypoints` | Entrypoints: name, description, priced, price, priceUnit (usd, base\_units or unknown), asset, network, payTo, inputSchema |
| `pricedEntrypoints` | Names of the priced entrypoints |
| `httpStatus` | HTTP status from the agent |
| `error` | Error message if the read failed |

## Call Entrypoint

Action type: `lucid/call-entrypoint`. Connection: not required.

Invoke a Lucid agent entrypoint. A free entrypoint returns its output. A priced one does not run: the agent answers with its x402 terms, returned with status "awaiting\_payment". This action never signs or pays

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `agentUrl` | `string` | Yes |  |  | Agent URL. |
| `entrypoint` | `string` | Yes |  |  | Entrypoint. |
| `input` | `string` | No |  |  | Input JSON. |

### Outputs

| Output | Description |
| --- | --- |
| `success` | Whether the call completed or returned a quote |
| `status` | "completed" or "awaiting\_payment" |
| `output` | Entrypoint output when completed |
| `agentStatus` | The run status the agent reported, when it reported one. Only "succeeded" completes the step |
| `payment` | First x402 payment requirement when payment is required: scheme, network, offerCount, amount (integer base units, absent unless the challenge stated exactly one amount), amountRejected, asset, assetDecimals, assetMismatch, payTo, resource, description, maxTimeoutSeconds |
| `challenge` | The full x402 challenge as the agent served it |
| `runId` | The agent's run id when completed |
| `httpStatus` | HTTP status from the agent |
| `error` | Error message if the call failed |
