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
- **Status Indicator**: How the run went, for example a green checkmark for a successful run. A run that has not started yet is Pending
- **Latency**: An outlined lightning icon for Standard latency, a filled one for Low latency. Runs started by hand, by a webhook or through the API usually have none, and neither do older runs. Hover over it for the reason, or click it to open the run's [Startup](/keeper-runs/startup)
- **Version**: The workflow version that ran. Click it to open that version in History
- **Time and steps**: How long ago the run was created and how many steps it has (e.g., "5m ago · 3 steps")

Hover over the line for the exact time and the run's Startup and Execution.

## Run Details

Click on any run to open it. The first line says what caused the run and when, in your browser's time zone. When that time is not known, it says when the run was created. If a schedule was set in a time zone with a different clock, hover over or tap the line for the schedule's own time.

Below it are two groups:

- **Startup**: The time from that moment until the first step could begin. See [Startup and Execution](/keeper-runs/startup)
- **Execution**: The time the steps took. It holds the steps

Each step shows:

- **Node Name**: The trigger, action, or condition that executed
- **Start**: The time the step began
- **Execution Time**: Time spent on that specific node (e.g., "Check Balance 199ms")
- **INPUT Section**: Expandable view of the data received by the node
- **OUTPUT Section**: Expandable view of the data produced by the node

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
