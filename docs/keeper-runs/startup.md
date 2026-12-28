---
title: "Startup and Execution"
description: "How long a run took to start, what the parts of its Startup mean, and how to start time-critical runs faster with Low latency."
---

# Startup and Execution

An opened run in the Runs panel shows two times:

- **Startup**: From the moment that caused the run, such as the schedule's time or the block, until its first step could begin.
- **Execution**: From then until the last step ended.

Execution includes the time a transaction waits to be mined. A run that started before Startup was recorded shows only Execution.

All times are in your browser's time zone.

A run that never started has a Startup too: the time until it stopped. It can still count toward your plan's runs. A run that was refused or skipped before it started has none.

## Where Startup begins

| Trigger | Startup counts from |
| --- | --- |
| Schedule | The time the run was due. A schedule set to "Every N minutes" is checked once a minute, so its runs can wait up to a minute for the check |
| Block, Event, Transfer | The time of the block. It includes the time the block needed to reach KeeperHub. |
| Block, for a missed slot ("Triggered by missed block") | The start of the empty slot, so it always includes the 4 seconds KeeperHub waits for the block |
| Solana block or event | The block's time, which Solana estimates |
| Pyth Price | The time of the price update |
| Manual, Webhook, API | The creation of the run |

Some nodes, for example on Avalanche, do not say when an event's block was produced. A run that starts because a value crossed a limit has no such moment either. Its Trigger delay then reads "Not recorded" and its Startup shows "-", but the other parts are still shown.

## The parts of Startup

| Part | What it measures |
| --- | --- |
| Trigger delay | Time until KeeperHub created the run |
| Queue | Time until KeeperHub picked the run up |
| Runner start | Time until the runner was ready to work |

A part can also show a word instead of a time:

| Word | Meaning |
| --- | --- |
| Not yet | The run is still waiting, and this part has not begun |
| Never started | The run ended before this part |
| None | The run was started by hand, by a webhook or through the API, so there is no trigger delay |
| Not needed | The run did not need a runner of its own |
| Not recorded | The time is not known, or the clocks that measured it do not agree |

When a Startup is 10 seconds or longer, its times are in whole seconds; only a part under a second keeps its milliseconds. Once the run has started or ended, the longest part also gets the seconds that rounding down leaves, so it can read up to 2 seconds longer than it was. The API has the exact values.

"stopped" after a part's name means that the run ended in this part and never started.

## Compare many runs

[Analytics](/keeper-runs/monitoring) shows Startup and Execution for all workflows: as graphs over time, as columns in the runs table, and as filters.

## What to do about a slow Startup

Look at its longest part:

- **Trigger delay**: The block, event or price reached KeeperHub late, or the schedule waited for its check. A preset such as "Every 15 minutes", or a cron expression such as `*/5 * * * *`, waits less than "Every N minutes". If a Block or Event trigger uses your own RPC endpoint, a slow endpoint adds to it. A missed-slot run always has at least 4 seconds here.
- **Queue**: Usually KeeperHub was starting many runs at that moment, which is common at a full hour. Move schedules that can run at any time a few minutes away from it.
- **Runner start**: With Standard latency a new runner had to start. Turn on Low latency in the trigger's settings, under **Startup latency**. It comes with every paid plan. If it was already on, the run says [why it was not used](#why-no-warm-runner-was-available).

## Standard latency and Low latency

A runner is the process that carries out one run. Runs from Schedule, Event, Block, Transfer and Pyth Price triggers each need one. **Startup latency** in the trigger's settings decides which one:

- **Standard latency** starts a new runner for each run. It is usually ready in 10-20 seconds.
- **Low latency** uses a warm runner, one that is already running. It is usually ready in under 1 second.

Low latency shortens only the Runner start, not the Trigger delay or the Queue. It comes with every paid plan. Runs started by hand, by a webhook or through the API do not use Low latency, so the setting does not change them.

An opened Startup shows what the run used as **Startup latency**, with the reason. The lightning icon shows the same: filled for Low latency, outlined for Standard latency. Until a run starts, they show what is set, or Standard latency when the plan does not include Low latency. A run that never started shows what was set. Runs that did not use a runner and older runs have no icon.

If a new runner made the run wait, people who can change the workflow can turn Low latency on, or get a plan that includes it, from the run itself. The button changes future runs, not this one.

## Why no warm runner was available

Low latency is best effort. When it is not possible, the run is not lost: it uses Standard latency, and its Startup says why.

- **No warm runner was available.** All warm runners were in use at that moment. Many runs start at the same time, for example at a full hour, and it takes a moment until new warm runners are ready.
- **The organization had used all its Low latency runs for that minute.** The warm runners are shared, so each organization can start only a limited number of runs on them each minute.
- **The plan did not include it.** Low latency was on, but the organization's plan did not have it when the run started.
- **This KeeperHub has no warm runners.** This can happen when you host KeeperHub yourself.
- **Not possible for this run.** A warm runner could not take this run.

To get a warm runner more often:

- Spread your schedules out. Move them away from full hours and round minutes such as :00, :15 and :30, and do not let many workflows start in the same minute.
- Turn Low latency on only for the workflows that need it, so that the others do not use up the organization's runs for that minute.
- For block triggers, raise the Block Interval if you do not need every block. With an interval above 1, "Also run when a slot is missed" has no effect.
