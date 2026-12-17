---
title: "Slack action reference"
description: "Action types, configuration fields and outputs for the Slack integration."
---

# Slack action reference

> This page is generated from the plugin registry. Do not edit it by hand.

Send messages to Slack channels

For guidance and examples see the [Slack guide](/plugins/slack).

Set `actionType` in a node's config to the action type shown under each heading. See the [workflow definition](/workflows/definition) page for the node format.

| Action | Action type |
| --- | --- |
| Send Slack Message | `slack/send-message` |

## Send Slack Message

Action type: `slack/send-message`. Connection: required (`slack`).

Send a message to a Slack channel

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `slackChannel` | `string` | Yes |  |  | Channel. |
| `slackMessage` | `string` | Yes |  |  | Message. |
| `slackThreadTs` | `string` | No |  |  | Thread TS. Reply in the thread of this message. Use the ts output of the Send Slack Message step that started the thread. |
| `slackReplyBroadcast` | `boolean` | No | `false` |  | Also send to channel. Show the thread reply in the channel as well. Only applies when Thread TS is set. |

### Outputs

| Output | Description |
| --- | --- |
| `ts` | Message timestamp |
| `channel` | Channel ID |
