# Workflow Runs

## Metadata

| Field | Value |
|---|---|
| Name | WorkflowRuns |
| Category | Workflow |
| Status | Active |
| File | `components/workflow/workflow-runs.tsx` |

## Overview

Panel showing workflow execution history and real-time logs. Displays a list of past runs with their status, duration, and step-by-step results.

**When to use**: Inside the workflow editor, toggled via the toolbar.

**When not to use**: For analytics-level run data, use the RunsTable in analytics instead.

## Anatomy

1. **Runs List** -- scrollable list of execution runs
2. **Run Item** -- individual run with timestamp, status badge, duration
3. **Step Results** -- expandable section showing each step's outcome
4. **Log Output** -- raw log text for each step
5. **Status Badge** -- success/error/running/cancelled indicator
6. **Auto-refresh Indicator** -- polling state for active runs

## Tokens Used

| Token | Usage |
|---|---|
| `--background` | Panel background |
| `--card` | Run item background |
| `--border` | Dividers between runs |
| `--foreground` | Primary text |
| `text-foreground/70` | Timestamps, metadata: `text-muted-foreground` is too faint for small text on a card |
| `--muted-foreground` | Neutral status dots |
| `--keeperhub-green` | Success status |
| `--destructive` | Error status |
| `--accent` | Running/active state |
| `text-sm` | Body text |
| `text-xs` | Metadata/timestamps |
| `font-mono` | Log output text |

## States

| State | Appearance |
|---|---|
| Empty | "No runs yet" placeholder |
| Loading | Skeleton items |
| Run idle | Neutral border, timestamp shown |
| Run active | Blue/pulsing indicator, auto-polling |
| Run success | Green badge, all steps green |
| Run error | Red badge, failed step highlighted; the run's error box is left to the failed step, except a late revert's loop-back line, which still shows there with the run's own message (a separate event); its refusal-fix link stays hidden |
| Run cancelled | Gray badge, "Cancelled" label |
| Waiting runs | Back-to-back runs skipped while a bundle step waits for the same Not before share one row (display only; a run whose other steps sent transactions or paid gas keeps its own row: an ordinary Skipped row, with no clock or Not before line, whose expanded view gives the Waiting reason and that run's own steps): grey dot with a clock, the oldest run's number, a neutral "N waiting" chip and "not before HH:MM" (date added when not today, viewer's zone). Each line is one line with an ellipsis; the tooltip has the full date with zone and the run range. Expanded: the reason, the run range and the latest run's steps under "Steps of the latest waiting run" (the same heading in Analytics) |

## Cross-references

- [Workflow Node](./workflow-node.md) -- nodes update status based on run data
- [Analytics Runs Table](./runs-table.md) -- analytics-level run view
