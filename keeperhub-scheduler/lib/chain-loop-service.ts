/**
 * Chain Loop Service
 *
 * Keeps one chain loop monitor per chain that has active workflows. A
 * reconcile loop refetches the workflows, starts and stops monitors, and
 * recreates a monitor whose config changed or that reports not alive.
 *
 * The service also keeps the last fully processed block per chain. Any new
 * monitor for that chain resumes from it, whether it replaces a dead monitor,
 * retries after a failed start, or runs under a new leader that was seeded
 * from the previous leader's progress.
 */

import type { ChainLoop, ChainLoopConfig } from "./chain-loop.js";
import { RECONCILE_INTERVAL_MS } from "./config.js";
import { type HealthStatus, buildHealthStatus } from "./health.js";
import type { ChainMetrics } from "./metrics.js";
import type { ChainConfig } from "./types.js";

export type GroupedWorkflows<W> = Map<
  number,
  { chain: ChainConfig; workflows: W[] }
>;

/** Adds a workflow under its chain, creating the chain's entry on first use. */
export function addToGroup<W>(
  grouped: GroupedWorkflows<W>,
  chain: ChainConfig,
  workflow: W,
): void {
  const existing = grouped.get(chain.chainId);
  if (existing) {
    existing.workflows.push(workflow);
    return;
  }
  grouped.set(chain.chainId, {
    chain: {
      chainId: chain.chainId,
      name: chain.name,
      defaultPrimaryWss: chain.defaultPrimaryWss,
      defaultFallbackWss: chain.defaultFallbackWss,
    },
    workflows: [workflow],
  });
}

type ChainLoopServiceOptions<W> = {
  // Log prefix tag, e.g. "BlockMonitorService".
  logTag: string;
  metrics: ChainMetrics;
  fetchWorkflows: () => Promise<GroupedWorkflows<W>>;
  createMonitor: (config: ChainLoopConfig<W>) => ChainLoop<W>;
};

export class ChainLoopService<W> {
  private readonly monitors: Map<number, ChainLoop<W>> = new Map();
  private readonly resumeBlocks: Map<number, number> = new Map();
  private reconcileTimer: ReturnType<typeof setInterval> | null = null;
  private isShuttingDown = false;
  private readonly logPrefix: string;
  private readonly metrics: ChainMetrics;
  private readonly fetchWorkflows: () => Promise<GroupedWorkflows<W>>;
  private readonly createMonitor: (config: ChainLoopConfig<W>) => ChainLoop<W>;

  constructor(options: ChainLoopServiceOptions<W>) {
    this.logPrefix = `[${options.logTag}]`;
    this.metrics = options.metrics;
    this.fetchWorkflows = options.fetchWorkflows;
    this.createMonitor = options.createMonitor;
  }

  /**
   * Start reconciling. `resumeFrom` is the progress handed over by the
   * previous leader; per chain the later of it and what this process already
   * knows wins, both being blocks a monitor fully processed.
   */
  async start(
    resumeFrom: ReadonlyMap<number, number> = new Map(),
  ): Promise<void> {
    // Reset the shutdown flag so the service is restartable: on failover the
    // same process may lose leadership (stop()) and later regain it (start()).
    this.isShuttingDown = false;

    for (const [chainId, block] of resumeFrom) {
      const known = this.resumeBlocks.get(chainId);
      if (known === undefined || block > known) {
        this.resumeBlocks.set(chainId, block);
      }
    }
    if (resumeFrom.size > 0) {
      console.log(
        `${this.logPrefix} Seeded resume blocks for ${resumeFrom.size} chain(s): ${[
          ...resumeFrom,
        ]
          .map(([chainId, block]) => `${chainId}@${block}`)
          .join(", ")}`,
      );
    }

    console.log(
      `${this.logPrefix} Starting (reconcile every ${RECONCILE_INTERVAL_MS}ms)`,
    );

    await this.reconcile();

    this.reconcileTimer = setInterval(() => {
      this.reconcile().catch((error: unknown) => {
        console.error(
          `${this.logPrefix} Reconciliation error:`,
          error instanceof Error ? error.message : error,
        );
      });
    }, RECONCILE_INTERVAL_MS);
  }

  async stop(): Promise<void> {
    console.log(`${this.logPrefix} Stopping...`);
    this.isShuttingDown = true;

    if (this.reconcileTimer) {
      clearInterval(this.reconcileTimer);
      this.reconcileTimer = null;
    }

    this.captureProgress();
    const stopResults = await Promise.allSettled(
      [...this.monitors.values()].map((monitor) => monitor.stop()),
    );

    for (const result of stopResults) {
      if (result.status === "rejected") {
        console.error(
          `${this.logPrefix} Error stopping monitor:`,
          result.reason,
        );
      }
    }

    this.monitors.clear();
    console.log(`${this.logPrefix} Stopped`);
  }

  /** Last fully processed block per chain, for handing over to a new leader. */
  getResumeBlocks(): ReadonlyMap<number, number> {
    this.captureProgress();
    return new Map(this.resumeBlocks);
  }

  getHealth(): {
    healthy: boolean;
    status: HealthStatus;
    monitors: ReturnType<ChainLoop<W>["getStatus"]>[];
  } {
    const monitors = [...this.monitors.values()].map((m) => m.getStatus());
    return { ...buildHealthStatus(monitors), monitors };
  }

  private async reconcile(): Promise<void> {
    if (this.isShuttingDown) {
      return;
    }

    try {
      const grouped = await this.fetchWorkflows();
      const activeChainIds = new Set(grouped.keys());

      await this.removeStaleMonitors(activeChainIds);
      // A chain that comes back later must not backfill blocks it had no
      // workflows for.
      for (const chainId of this.resumeBlocks.keys()) {
        if (!activeChainIds.has(chainId)) {
          this.resumeBlocks.delete(chainId);
        }
      }
      await this.syncActiveMonitors(grouped);

      const chainNames = [...grouped.entries()]
        .map(
          ([id, { chain, workflows }]) =>
            `${chain.name}(${id}): ${workflows.length} wf`,
        )
        .join(", ");
      this.metrics.setChainsMonitored(this.monitors.size);
      console.log(
        `${this.logPrefix} Reconciled: ${this.monitors.size} chain(s) monitored [${chainNames}]`,
      );
    } catch (error) {
      console.error(
        `${this.logPrefix} Reconciliation failed:`,
        error instanceof Error ? error.message : error,
      );
    }
  }

  private async removeStaleMonitors(
    activeChainIds: Set<number>,
  ): Promise<void> {
    for (const [chainId, monitor] of this.monitors) {
      if (!activeChainIds.has(chainId)) {
        console.log(
          `${this.logPrefix} Stopping monitor for chain ${chainId} (no active workflows)`,
        );
        await monitor.stop();
        this.monitors.delete(chainId);
      }
    }
  }

  private async syncActiveMonitors(
    grouped: GroupedWorkflows<W>,
  ): Promise<void> {
    for (const [chainId, { chain, workflows }] of grouped) {
      const existing = this.monitors.get(chainId);

      // A replacement monitor resumes after the last block the old one fully
      // processed, so its first block backfills whatever the old one missed.
      if (!existing) {
        await this.startNewMonitor(chainId, chain, workflows);
      } else if (existing.hasConfigChanged(chain)) {
        this.recordProgress(chainId, existing);
        await existing.stop();
        await this.startNewMonitor(chainId, chain, workflows);
      } else if (!existing.isAlive()) {
        const status = existing.getStatus();
        console.warn(
          `${this.logPrefix} Monitor for ${chain.name} (${chainId}) is dead, restarting (lastBlock=${status.lastBlock}, blocksReceived=${status.blocksReceived}, hasSubscription=${status.hasSubscription}, reconnecting=${status.reconnecting})`,
        );
        this.recordProgress(chainId, existing);
        await existing.stop();
        this.monitors.delete(chainId);
        await this.startNewMonitor(chainId, chain, workflows);
      } else {
        existing.updateWorkflows(workflows);
      }
    }
  }

  private captureProgress(): void {
    for (const [chainId, monitor] of this.monitors) {
      this.recordProgress(chainId, monitor);
    }
  }

  private recordProgress(chainId: number, monitor: ChainLoop<W>): void {
    const { lastBlock } = monitor.getStatus();
    if (lastBlock !== null) {
      this.resumeBlocks.set(chainId, lastBlock);
    }
  }

  private async startNewMonitor(
    chainId: number,
    chain: ChainConfig,
    workflows: W[],
  ): Promise<void> {
    // Kept across a failed start so the next attempt still backfills.
    const resumeFromBlock = this.resumeBlocks.get(chainId) ?? null;
    console.log(
      `${this.logPrefix} Starting monitor for ${chain.name} (${chainId}) with ${workflows.length} workflow(s), resumeFromBlock=${resumeFromBlock ?? "none"}, primaryWss=${chain.defaultPrimaryWss ? "configured" : "MISSING"}, fallbackWss=${chain.defaultFallbackWss ? "configured" : "MISSING"}`,
    );
    const monitor = this.createMonitor({ chain, workflows, resumeFromBlock });
    this.monitors.set(chainId, monitor);
    try {
      await monitor.start();
    } catch (error) {
      console.error(
        `${this.logPrefix} Failed to start monitor for ${chain.name}:`,
        error instanceof Error ? error.message : error,
      );
      this.monitors.delete(chainId);
    }
  }
}
