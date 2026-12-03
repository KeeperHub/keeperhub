---
title: "Webhook action reference"
description: "Action types, configuration fields and outputs for the Webhook integration."
---

# Webhook action reference

> This page is generated from the plugin registry. Do not edit it by hand.

Send HTTP requests to webhook endpoints

For guidance and examples see the [Webhook guide](/plugins/webhook).

Set `actionType` in a node's config to the action type shown under each heading. See the [workflow definition](/workflows/definition) page for the node format.

| Action | Action type |
| --- | --- |
| Send Webhook | `webhook/send-webhook` |

## Send Webhook

Action type: `webhook/send-webhook`. Connection: not required.

Send an HTTP request to a webhook endpoint

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `webhookUrl` | `string` | Yes |  |  | URL. |
| `webhookMethod` | `string` | Yes | `POST` | `GET`, `POST`, `PUT`, `PATCH`, `DELETE` | HTTP Method. |
| `webhookHeaders` | `string` | No |  |  | Headers. |
| `webhookPayload` | `string` | No |  |  | Payload. |

### Outputs

| Output | Description |
| --- | --- |
| `success` | Whether the webhook was sent successfully |
| `statusCode` | HTTP status code from the response |
| `response` | Response body from the webhook endpoint |
| `error` | Error message if failed |
