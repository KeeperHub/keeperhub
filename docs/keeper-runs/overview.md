---
title: "Understanding Keeper Runs"
description: "Learn how to view and analyze workflow execution history in the KeeperHub runs panel."
---

# Understanding Keeper Runs

The Runs panel provides visibility into your workflow execution history, allowing you to monitor success rates, debug issues, and understand how your automations perform.

## Accessing the Runs Panel

The Runs panel is located on the right side of the workflow editor. It displays a chronological list of all executions for the current workflow.

## Run List Overview

Each run entry in the list displays:

- **Run Number**: Sequential identifier (e.g., "Run #50")
- **Timestamp**: When the run occurred (e.g., "just now", "2 minutes ago")
- **Total Duration**: End-to-end execution time (e.g., "572ms")
- **Step Count**: Number of nodes executed (e.g., "3 steps")
- **Status**: One of Success, Failed, System error, Running, Pending, Cancelled, Skipped, Not landed or Unconfirmed. Hover its icon to see what it means. Analytics uses the same words, with two differences. It counts Unconfirmed as Running. It also shows two kinds of failure under their own name: External, a service the workflow calls, and Provider, a service KeeperHub runs on, such as a KeeperHub-managed RPC endpoint.

## Run Details

Click on any run to expand and view node-by-node execution details. Each step shows:

- **Node Name**: The trigger, action, or condition that executed
- **Execution Time**: Time spent on that specific node (e.g., "Scheduled Trigger `<1ms`", "Check Balance 199ms")
- **Loop Time**: For a For Each step and each of its iterations, the time from its first step's start to its last step's end. While it still runs, the time up to the last step that ended. When iterations run at the same time and have a loop inside, those iterations and inner loops show no time, because their steps cannot be told apart. The whole loop still shows its time
- **INPUT Section**: Expandable view of the data received by the node
- **OUTPUT Section**: Expandable view of the data produced by the node

When all steps have finished but the run still shows as running, KeeperHub is reading the receipts of its transactions once more before it saves the result. The run then shows "Checking transactions" under its steps. This is usually quick, and can take a minute or more when a network is slow to answer. A long pause between two steps can show it too, until the next step starts. It goes away once the check should be over, 3 minutes for up to 20 transactions on one network, even if the run still shows as running.

## Linking to One Run

A link of the form `/workflows/<workflow id>?tab=runs&run=<run id>` opens the Runs panel with that run open. The arrow beside a run's name in Analytics uses it. Only people who can see the workflow's runs can open the link. A run that was deleted, or that belongs to another workflow, shows "This run was not found".

## Working with Run Data

### Viewing Input and Output

Click the INPUT or OUTPUT label on any node to expand the JSON data. This data shows exactly what information flowed through your workflow at each step.

### Copying Data

Use the Copy button next to any INPUT or OUTPUT section to copy the JSON data to your clipboard. This is useful for debugging or sharing execution details.

## Panel Controls

- **Refresh**: Click to update the run list with the latest executions
- **Clear All**: Remove all run history from the panel

## Run History Retention

A run stays in the Runs panel long after its step details are gone. The step details behind a run - the input and output of each step - are kept for the log retention window of your plan:

| Plan | Step details kept for |
| --- | --- |
| Free | 7 days |
| Pro | 30 days |
| Business | 90 days |
| Enterprise | 1 year |

Step details older than the window are deleted permanently. When a plan ends, or changes to one with a shorter window, the shorter window applies from then on, and step details older than it are deleted no sooner than a day after the change.

Use the Runs panel as your primary interface for understanding workflow behavior and performance.
