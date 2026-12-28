# Workflow Runs

## Metadata

| Field | Value |
|---|---|
| Name | WorkflowRuns |
| Category | Workflow |
| Status | Active |
| File | `components/workflow/workflow-runs.tsx` |

## Overview

Panel showing workflow execution history and real-time logs. Displays a list of past runs with their status and latency; an opened run shows what caused it, its Startup and its Execution with the steps.

**When to use**: Inside the workflow editor, toggled via the toolbar.

**When not to use**: For analytics-level run data, use the RunsTable in analytics instead.

## Anatomy

1. **Runs List** -- scrollable list of execution runs
2. **Run Item** -- run number, status word and dot, latency pill, version pill, time ago and step count; its times are only in the hover text and the opened run
3. **Opened run** -- the cause and its time, then two groups: Startup (closed at first; open for a run that waits or never started) and Execution (open)
4. **Step Results** -- expandable section showing each step's outcome
5. **Log Output** -- raw log text for each step
6. **Status Badge** -- success/error/running/cancelled indicator
7. **Auto-refresh Indicator** -- polling state for active runs

## Tokens Used

| Token | Usage |
|---|---|
| `--background` | Panel background |
| `--card` | Run item background |
| `--border` | Dividers between runs |
| `--foreground` | Primary text |
| `text-foreground/70` | Secondary text and the outlined latency icon |
| `bg-foreground/50`, `bg-foreground/10` | A Startup part's bar and its empty rest |
| `--muted-foreground` | Neutral status dots |
| `--keeperhub-green` | Success status |
| `--destructive` | Error status |
| `--accent` | Running/active state |
| `text-sm` | Body text |
| `text-xs` | Metadata/timestamps |
| `font-mono` | Log output text |

## Rules

- **Latency icon**: `Zap`, filled for Low latency, outlined for Standard latency, never in a status colour. 14px in the pill, 12px elsewhere. Beside a name it teaches the icon: "Standard" and "Low" in the Startup latency row, "Low latency" in the offer's button.
- **Low latency offer**: one row, text left and button right. Under a closed Startup it reads "Faster startup" and shows only on a run that succeeded with a Runner start of 5 seconds or more; under the Runner start of an open one it reads "Can be under 1s". The gem means that a paid plan is needed. No offer when Low latency was used or tried (unless the plan did not include it), for people who cannot change the workflow, or while an old version is previewed.
- **Positions** from the left edge of the body: arrows at 0, content of both groups at 22px, step circle at 22px, step name at 50px. A loop's steps move in once (circle 50px, name 78px), however deep they are.
- **Title row**: keeps room for the pills it has (`pr-25.5` for both, `pr-16` version, `pr-10` latency); the status word goes under the number where it does not fit.
- **Explained text** (`ExplainedText`): a dotted underline, `decoration-foreground/45`; opens on hover, focus and tap.
- **Lengths**: `<1ms` for less than a millisecond, milliseconds under a second, one decimal under 10 seconds, then whole seconds, rounded down. In a finished Startup of 10 seconds or more, the longest part also gets what cutting the parts leaves, so they add up to the total; it can read up to 2 seconds longer than it was. A part under a second keeps its milliseconds.

## States

| State | Appearance |
|---|---|
| Empty | "No runs yet" placeholder |
| Loading | Skeleton items |
| Run waiting | Status Pending; Startup and its current part count up; Execution reads "Not yet", grey, without an arrow |
| Run never started | Startup open; the part it stopped in reads "stopped" with a bar in the status colour; Execution reads "Never started" |
| Run idle | Neutral border, timestamp shown |
| Run active | Blue/pulsing indicator, auto-polling |
| Checking transactions | A small spinner and "Checking transactions" under the steps, also when Execution is closed; Execution stands still at the last step's end |
| Run success | Green badge, all steps green |
| Run error | Red badge, failed step highlighted; the run's error box is left to the failed step, except a late revert's loop-back line, which still shows there with the run's own message (a separate event); its refusal-fix link stays hidden |
| Run cancelled | Gray badge, "Cancelled" label |
| Waiting runs | Back-to-back runs skipped while a bundle step waits for the same Not before share one row (display only; a run whose other steps sent transactions or paid gas keeps its own row: an ordinary Skipped row, with no clock or Not before line, whose expanded view gives the Waiting reason and that run's own steps): grey dot with a clock, the oldest run's number, a neutral "N waiting" chip and "not before HH:MM" (date added when not today, viewer's zone). Each line is one line with an ellipsis; the tooltip has the full date with zone and the run range. Expanded: the reason, the run range and the latest run's steps under "Steps of the latest waiting run" (the same heading in Analytics) |

## Cross-references

- [Workflow Node](./workflow-node.md) -- nodes update status based on run data
- [Analytics Runs Table](./runs-table.md) -- analytics-level run view
