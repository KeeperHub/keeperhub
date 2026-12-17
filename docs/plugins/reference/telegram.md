---
title: "Telegram action reference"
description: "Action types, configuration fields and outputs for the Telegram integration."
---

# Telegram action reference

> This page is generated from the plugin registry. Do not edit it by hand.

Send messages to Telegram chats via bot API

For guidance and examples see the [Telegram guide](/plugins/telegram).

Set `actionType` in a node's config to the action type shown under each heading. See the [workflow definition](/workflows/definition) page for the node format.

| Action | Action type |
| --- | --- |
| Send Telegram Message | `telegram/send-message` |

## Send Telegram Message

Action type: `telegram/send-message`. Connection: required (`telegram`).

Send a text message to a Telegram chat

### Inputs

| Field | Type | Required | Default | Allowed values | Description |
| --- | --- | --- | --- | --- | --- |
| `chatId` | `string` | Yes |  |  | Chat ID. |
| `message` | `string` | Yes |  |  | Message. HTML parse mode accepts Telegram's b, i, u, s, span, tg-spoiler, a, code, pre and blockquote tags. Your own markup renders; &, \< and \> inside values inserted from other nodes are escaped so they display as text. |
| `parseMode` | `string` | No | `none` | `none`, `HTML`, `MarkdownV2` | Parse Mode. |
| `disablePreview` | `string` | No | `false` | `false`, `true` | Disable Link Preview. |

### Outputs

| Output | Description |
| --- | --- |
| `success` | Whether the message was sent |
| `messageId` | Telegram message ID |
| `error` | Error message if failed |
