---
title: "Performance Monitoring"
description: "Advanced monitoring and analytics for workflow performance in KeeperHub."
---

# Performance Monitoring

KeeperHub provides comprehensive performance monitoring and analytics for workflows and direct executions through the Analytics API and dashboard.

## Analytics Dashboard

The analytics dashboard provides real-time insights into:

- **Success Rate Metrics**: Percentage of successful runs over time
- **Run Times**: How long runs take to start, how long their steps take, and both together
- **Run Volume Statistics**: Number of executions per workflow
- **Error Rate Tracking**: Failure patterns and frequencies

## Startup, Execution and Total Run Times

The chart at the top of the dashboard has five views: Runs, RPC requests, Startup times, Execution times and Total run times. See [Startup and Execution](/keeper-runs/startup) for what each time includes.

| View | Question it answers |
|---|---|
| Startup times | Do my workflows start later than before? |
| Execution times | Do their steps take longer than before? |
| Total run times | How long from the trigger until the last step ended, and which part is it? |

- Each bar is the average per run for one time step. A step without runs is a gap.
- Times are rounded down, and Total is the sum of the two shown averages, so it can be slightly below the exact value that the API returns. An opened run shows whole seconds from 10 seconds on: "47s" for "47.8s" in a graph.
- Above the graph are the average, its change from the previous period and the slowest run, which opens in its workflow. The change is calculated from the averages as they are shown. There is none when the previous period has no average, or when one of the two is under a millisecond. Startup times also shows how many runs never started.
- The three graphs count workflow runs that started and ended. Direct runs, runs that never started and older runs without a recorded start are left out. A run that a condition stopped after its first step counts with the short time it took, so many of them lower the average. The **Avg Execution** card counts all runs, so it can differ.
- When KeeperHub does not know [the moment that caused a run](/keeper-runs/startup#where-startup-begins), its Startup is not known. Such a run counts only for Execution times.
- **Slowest workflows** under a graph lists the five workflows with the highest average.
- While the time range starts before the first recorded run, the graph says since when times are recorded.

## Runs Table

Every run has a **Startup** and an **Execution** column. The icon before a Startup time shows whether the run used Low latency or Standard latency. Until a run starts, it shows what is set, or Standard latency when the plan does not include Low latency. A time without an icon means that this was not recorded, or that the run did not need a runner. "-" in the Startup column means there is no time to show, as for direct runs, refused or skipped runs, older runs that started, and runs whose trigger time is not known. Open a row to see the parts of Startup and every step. When the iterations of a loop can run at the same time and several of them have another loop inside, those iterations and inner loops show no time. A step of an inner loop, and the mark of a failed one, can then also be listed under another iteration.

After a slow Runner start, an opened row can offer Low latency. If your plan includes it, **Turn on Low latency** opens the run in its workflow. If the setting is still off, you can turn it on there, under Startup.

You can filter by status, source, startup, execution, network, RPC endpoint and gas, and search by name or run ID. The **Startup** filter has two parts, and both must match:

- **Latency**: Low latency, Standard latency, or only the runs where Standard latency was used instead of Low latency
- **Time**: over 1 second, 5 seconds, 15 seconds, 30 seconds or 1 minute. A run without a known Startup is not found

The **Execution** filter finds runs by how long their steps took. A run that is still going is not found until it ends.

With a Startup filter the list ends at the newest 2,000 runs. Choose a shorter time range to see older ones.

## Gas Usage Analytics

Track blockchain transaction costs across all executions:

- Total gas spent per network
- Gas costs over time
- Network fee comparisons
- Spending cap monitoring

## Analytics API

Programmatic access to analytics data is available through the [Analytics API](/api/analytics). Key endpoints include:

- **Summary Metrics**: Aggregated statistics for run counts, success rates, and gas usage
- **Time Series Data**: Historical trends for charting execution volume
- **Network Breakdown**: Per-network execution and gas usage statistics
- **Run Times**: Average Startup, Execution and total times, slowest runs and slowest workflows
- **Run Logs**: Unified list of workflow and direct executions with filtering
- **Real-time Streaming**: Server-Sent Events for live analytics updates

## Run History

View execution history in the Runs panel:

- Individual run status and timing
- Step-by-step execution logs
- Input and output data for each node
- Error messages and stack traces
- Transaction hashes and block explorer links

## Node Performance

Track performance at the node level:

- Execution time per node
- Success/failure rates per step
- Slowest nodes identification
- Bottleneck analysis

## Spending Caps

A daily cap bounds the native token value moved by executions (transfers), independent of gas:

- Set the maximum daily value in wei for EVM chains, or lamports for Solana
- Every organization is capped: leaving a cap unset, or clearing it, applies the platform default rather than removing the ceiling
- Monitor current usage against the effective cap
- Automatic enforcement on direct executions and on workflow runs, against the same daily budget
- Real-time spending alerts

See [Analytics API](/api/analytics) for details on accessing spending cap data programmatically.

## Time Ranges

Analytics support multiple time ranges:

- Last hour (`1h`)
- Last 24 hours (`24h`, the default)
- Last 7 days (`7d`)
- Last 30 days (`30d`)
- Custom date ranges (`custom`)
