---
title: "Email action reference"
description: "Action types, configuration fields and outputs for the Email integration."
---

# Email action reference

> This page is generated from the plugin registry. Do not edit it by hand.

Send transactional emails

For guidance and examples see the [Email guide](/plugins/sendgrid).

Set `actionType` in a node's config to the action type shown under each heading. See the [workflow definition](/workflows/definition) page for the node format.

| Action | Action type |
| --- | --- |
| Send Email | `sendgrid/send-email` |

## Send Email

Action type: `sendgrid/send-email`. Connection: not required.

Send an email via SendGrid

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `emailTo` | `string` | Yes |  |  | To. |
| `emailSubject` | `string` | Yes |  |  | Subject. |
| `emailBody` | `string` | Yes |  |  | Body. |

### Outputs

| Output | Description |
| --- | --- |
| `id` | Email ID |
