---
title: "Slack Plugin"
description: "Send messages to Slack channels via a bot token."
---

# Slack Plugin

Send messages to Slack channels using a bot token and the Slack `chat.postMessage` API.

## Actions

| Action | Description |
|--------|-------------|
| Send Slack Message | Send a message to a Slack channel |

## Setup

1. Create a Slack app at [api.slack.com/apps](https://api.slack.com/apps) (or use an existing one)
2. Under **OAuth & Permissions**, add the `chat:write` bot token scope
3. Install the app to your workspace and copy the **Bot User OAuth Token** (starts with `xoxb-`)
4. Invite the bot to the target channel (`/invite @your-bot-name` in Slack)
5. In KeeperHub, go to **Settings > Organization > Connections** and add a Slack connection
6. Paste the Bot Token and save

## Send Slack Message

Post a message to a Slack channel, or reply in a thread.

**Inputs:**

- Channel: name like `#general` or a channel ID
- Message: supports `{{NodeName.field}}` variables
- Thread TS (optional): the `ts` of the message to reply to. Leave empty to post to the channel. Supports variables.
- Also send to channel (optional): when replying in a thread, also show the reply in the channel. Off by default.

**Outputs:** `success`, `ts` (message timestamp), `channel` (channel ID), `error`

**When to use:** Alert your team about on-chain events, notify on balance changes, report workflow results, send security alerts.

**Example workflow:**
```
Schedule (every 5 min)
  -> Get Native Token Balance (treasury)
  -> Condition: balance < 10 ETH
  -> Slack: "Treasury balance low: {{CheckBalance.balance}} ETH"
```

### Replying in a thread

To keep a frequent workflow from flooding a channel, post its messages into one thread:

1. Read the thread key with State Get.
2. When it does not exist yet, post a root message with Send Slack Message and store its `ts` output under that key with State Set.
3. Post the run's message with **Thread TS** set to the value State Get read.

On the first run State Get reads the key before it is written, so Thread TS is empty and that run's message goes to the channel next to the root message. Every later run replies in the thread. The `ts` output of a reply is the reply's own timestamp, so keep using the stored root `ts` for later replies.
