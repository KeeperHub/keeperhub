/**
 * Chain Monitor
 *
 * The block dispatcher's chain loop: when a block matches a workflow's
 * interval, enqueues a trigger to SQS. On slot-clock chains it also runs the
 * opted-in workflows for slots that produced no block.
 */

import {
  type BlockData,
  ChainLoop,
  type ChainLoopConfig,
} from "../lib/chain-loop.js";
import {
  MISSED_SLOT_CHECK_DELAY_MS,
  SLOT_CLOCK_GENESIS,
  SLOT_SECONDS,
  msUntilSlotCheck,
  nextSlotToCheck,
  slotAt,
  slotStartSeconds,
} from "../lib/slot-clock.js";
import type { BlockMessage, BlockWorkflow } from "../lib/types.js";
import { metrics } from "./metrics.js";
import { enqueueBlockTrigger } from "./sqs-enqueue.js";

// A timestamp the slot clock can trust: finite, positive, at most one slot ahead of the local clock.
function plausibleTimestamp(timestamp: number): boolean {
  return (
    Number.isFinite(timestamp) &&
    timestamp > 0 &&
    timestamp * 1000 <= Date.now() + SLOT_SECONDS * 1000
  );
}

// A head older than this many slots means a lagging node, not missed slots.
const MAX_MISSED_SLOTS_IN_A_ROW = 4;
// Missed-slot checks pause only when every one of the last few headers was late.
const HEADER_LAGS_KEPT = 5;
const LAG_WARNING_INTERVAL_MS = 10 * 60_000;

export class ChainMonitor extends ChainLoop<BlockWorkflow> {
  // Missed-slot clock: genesis is set only on slot-clock chains.
  private readonly slotGenesis: number | undefined;
  private slotTimer: ReturnType<typeof setTimeout> | null = null;
  private latestBlockTimestamp: number | null = null;
  // Newest slot that got a slot-keyed run, and newest slot that got a missed-slot run.
  private lastRunSlot: number | null = null;
  // Newest live header seen on this subscription (slot-clock chains only).
  private lastHeader: {
    number: number;
    hash: string;
    timestamp: number;
  } | null = null;
  private lastMissedSlot: number | null = null;
  // How late, by the local clock, recent live block headers reached the socket.
  private recentHeaderLagsMs: number[] = [];
  private lagWarnedAt = 0;

  constructor(config: ChainLoopConfig<BlockWorkflow>) {
    super(config, { logTag: "BlockMonitor", metrics });
    this.slotGenesis = SLOT_CLOCK_GENESIS[this.chainId];
  }

  updateWorkflows(workflows: BlockWorkflow[]): void {
    super.updateWorkflows(workflows);
    this.syncSlotClock();
  }

  protected describeWorkflows(): string {
    return this.workflows
      .map((wf) => `${wf.id}(interval=${wf.blockInterval})`)
      .join(", ");
  }

  protected skippedWorkflowIds(blockNumber: number): string[] {
    return this.matchingWorkflowsFor(blockNumber).map((wf) => wf.id);
  }

  protected onSubscribed(): void {
    this.recentHeaderLagsMs = [];
    this.latestBlockTimestamp = null;
    this.lastHeader = null;
  }

  protected onHeaderPushed(result: unknown): void {
    this.noteHeader(result);
  }

  protected onRunning(): void {
    this.syncSlotClock();
  }

  protected stopTimers(): void {
    super.stopTimers();
    this.stopSlotClock();
  }

  private matchingWorkflowsFor(blockNumber: number): BlockWorkflow[] {
    return this.workflows.filter(
      (wf) => blockNumber > 0 && blockNumber % wf.blockInterval === 0,
    );
  }

  // Returns false when the block was not handled: a matched block whose data
  // could not be fetched, or the monitor stopped while fetching it.
  protected async processBlockNumber(blockNumber: number): Promise<boolean> {
    const matchingWorkflows = this.matchingWorkflowsFor(blockNumber);

    if (matchingWorkflows.length === 0) {
      return true;
    }

    // Fetch block data for the matched block
    const block = await this.getBlockData(blockNumber);
    // A fallback getBlock can settle after the monitor was stopped.
    if (!(block && this.isRunning)) {
      return false;
    }
    const timestampOk = plausibleTimestamp(block.timestamp);
    if (timestampOk) {
      this.noteBlockTimestamp(block.timestamp);
    }

    // Stale block warning + lag histogram
    this.observeBlockLag(blockNumber, block.timestamp);

    this.blocksMatched++;
    this.metrics.recordBlockMatched(this.chainName);
    console.log(
      `${this.logPrefix} Block ${blockNumber} matched ${matchingWorkflows.length} workflow(s): ${matchingWorkflows.map((wf) => `${wf.id}(interval=${wf.blockInterval})`).join(", ")}`,
    );

    // A body timestamp outside the bound gets no slot: such a block runs under its block: key.
    const blockSlot =
      this.slotGenesis === undefined || !timestampOk
        ? null
        : slotAt(this.slotGenesis, block.timestamp);
    if (
      blockSlot !== null &&
      matchingWorkflows.some((wf) => this.optedInToMissedSlots(wf))
    ) {
      this.noteRunSlot(blockSlot);
      if (blockSlot === this.lastMissedSlot) {
        console.log(
          `${this.logPrefix} Late block ${blockNumber} for slot ${blockSlot}, which already had a missed-slot run (may be deduplicated)`,
        );
      }
    }
    const results = await Promise.allSettled(
      matchingWorkflows.map((wf) => {
        const triggerData = {
          blockNumber,
          blockHash: block.hash,
          blockTimestamp: block.timestamp,
          parentHash: block.parentHash,
        };
        if (blockSlot === null || !this.optedInToMissedSlots(wf)) {
          return this.enqueueWithPhantom(
            wf,
            `block:${wf.id}:${this.chainId}:${blockNumber}`,
            triggerData,
          );
        }
        // One run per slot: shares its key with a missed-slot run for the same slot.
        return this.enqueueWithPhantom(wf, this.slotKey(wf, blockSlot), {
          ...triggerData,
          ...this.slotFields(blockSlot, false),
        });
      }),
    );

    for (const [index, result] of results.entries()) {
      if (result.status === "rejected") {
        this.metrics.recordSqsEnqueue(this.chainName, "error");
        console.error(
          `${this.logPrefix} Failed to enqueue workflow ${matchingWorkflows[index].id}:`,
          result.reason,
        );
      } else {
        this.metrics.recordSqsEnqueue(this.chainName, "success");
      }
    }
    return true;
  }

  /**
   * KEEP-693: pre-create a phantom row (best-effort) then enqueue the block
   * trigger carrying its id. On enqueue failure, resolve the phantom to a coded
   * failure and re-throw so the caller's per-result error metric still fires.
   */
  private async enqueueWithPhantom(
    wf: BlockWorkflow,
    dispatchKey: string,
    triggerData: BlockMessage["triggerData"],
  ): Promise<void> {
    await this.dispatchWithPhantom({
      workflowId: wf.id,
      userId: wf.userId,
      triggerSource: "block",
      dispatchKey,
      skipIfRunning: wf.skipIfRunning === true,
      missedSlot: triggerData.missedSlot === true,
      failure: { code: "BS-0001", label: "Block trigger" },
      enqueue: (executionId) =>
        enqueueBlockTrigger({
          executionId,
          workflowId: wf.id,
          userId: wf.userId,
          triggerType: "block",
          triggerData,
        }),
    });
  }

  // ---------------------------------------------------------------------------
  // Missed-slot clock (slot-clock chains only)
  //
  // At each slot start + 4 s, if no block of that slot has been seen, fire the
  // interval-1 workflows that opted in, targeting the next slot.
  // ---------------------------------------------------------------------------

  private optedInToMissedSlots(wf: BlockWorkflow): boolean {
    return (
      this.slotGenesis !== undefined &&
      wf.runOnMissedSlot === true &&
      wf.blockInterval === 1
    );
  }

  private missedSlotWorkflows(): BlockWorkflow[] {
    return this.workflows.filter((wf) => this.optedInToMissedSlots(wf));
  }

  // Turning the switch on moves a workflow from block: to slot: keys, so one block
  // can fire twice during that switch-over (accepted).
  private slotKey(wf: BlockWorkflow, slot: number): string {
    return `slot:${wf.id}:${this.chainId}:${slot}`;
  }

  // Slot fields on every run of an opted-in workflow (timestamps in Unix seconds).
  private slotFields(
    slot: number,
    missedSlot: boolean,
  ): Pick<
    BlockMessage["triggerData"],
    "missedSlot" | "slotTimestamp" | "targetSlot" | "targetSlotTimestamp"
  > {
    const genesis = this.slotGenesis as number;
    return {
      missedSlot,
      slotTimestamp: slotStartSeconds(genesis, slot),
      targetSlot: slot + 1,
      targetSlotTimestamp: slotStartSeconds(genesis, slot + 1),
    };
  }

  // Live headers only (subscription pushes), never backfilled blocks.
  private noteHeader(result: unknown): void {
    const header = result as
      | { timestamp?: unknown; number?: unknown; hash?: unknown }
      | null
      | undefined;
    const timestamp = Number(header?.timestamp);
    if (this.slotGenesis === undefined || !plausibleTimestamp(timestamp)) {
      return;
    }
    const number = Number(header?.number);
    if (Number.isSafeInteger(number) && typeof header?.hash === "string") {
      this.lastHeader = { number, hash: header.hash, timestamp };
    }
    this.recentHeaderLagsMs.push(Date.now() - timestamp * 1000);
    if (this.recentHeaderLagsMs.length > HEADER_LAGS_KEPT) {
      this.recentHeaderLagsMs.shift();
    }
    // A header seen before the 4 s check means the slot has a block, even while its body loads.
    this.noteBlockTimestamp(timestamp);
  }

  private noteRunSlot(slot: number): void {
    this.lastRunSlot = Math.max(this.lastRunSlot ?? slot, slot);
  }

  private noteBlockTimestamp(timestamp: number): void {
    this.latestBlockTimestamp = Math.max(
      this.latestBlockTimestamp ?? 0,
      timestamp,
    );
  }

  private slotClockWanted(): boolean {
    return (
      this.isRunning &&
      !this.isReconnecting &&
      this.hasActiveSubscription &&
      this.missedSlotWorkflows().length > 0
    );
  }

  private syncSlotClock(): void {
    if (!this.slotClockWanted()) {
      this.stopSlotClock();
    } else if (!this.slotTimer && this.slotGenesis !== undefined) {
      this.scheduleSlotCheck(nextSlotToCheck(this.slotGenesis, Date.now()));
    }
  }

  // Each timeout is computed from wall-clock slot boundaries, so it never drifts.
  private scheduleSlotCheck(slot: number): void {
    const genesis = this.slotGenesis as number;
    this.slotTimer = setTimeout(
      () => {
        this.slotTimer = null;
        this.checkSlot(slot).catch((error: unknown) => {
          console.error(
            `${this.logPrefix} Missed-slot check for slot ${slot} failed:`,
            error instanceof Error ? error.message : error,
          );
        });
        if (this.slotClockWanted()) {
          this.scheduleSlotCheck(
            Math.max(slot + 1, nextSlotToCheck(genesis, Date.now())),
          );
        }
      },
      msUntilSlotCheck(genesis, slot, Date.now()),
    );
  }

  private stopSlotClock(): void {
    if (this.slotTimer) {
      clearTimeout(this.slotTimer);
      this.slotTimer = null;
    }
  }

  private async checkSlot(slot: number): Promise<void> {
    const genesis = this.slotGenesis as number;
    const slotStart = slotStartSeconds(genesis, slot);
    // Only slots that started while subscribed: earlier ones may have had a block we never saw.
    if (
      !this.hasActiveSubscription ||
      this.subscribedAt === null ||
      slotStart * 1000 < this.subscribedAt
    ) {
      return;
    }
    const workflows = this.missedSlotWorkflows();
    if (workflows.length === 0) {
      return;
    }
    let latest: BlockData | null | undefined;
    if ((this.latestBlockTimestamp ?? 0) >= slotStart) {
      const found = await this.slotHasBlock(slot, workflows);
      if (found === true) {
        return;
      }
      latest = found;
    }
    // No live header since subscribing yet: cannot tell whether headers arrive on time.
    if (this.recentHeaderLagsMs.length === 0) {
      return;
    }
    // Every recent header later than the 4 s window by our clock: the clock or the node is off.
    const lagMs = Math.min(...this.recentHeaderLagsMs);
    if (lagMs > MISSED_SLOT_CHECK_DELAY_MS) {
      if (Date.now() - this.lagWarnedAt >= LAG_WARNING_INTERVAL_MS) {
        this.lagWarnedAt = Date.now();
        console.warn(
          `${this.logPrefix} Missed-slot checks paused: block headers arrive at least ${lagMs}ms after their timestamp`,
        );
      }
      return;
    }
    // The subscription may lag the chain: confirm with the node before firing.
    const head =
      latest === undefined ? await this.getBlockData("latest") : latest;
    if (!(head && plausibleTimestamp(head.timestamp))) {
      return;
    }
    this.noteBlockTimestamp(head.timestamp);
    if (head.timestamp >= slotStart) {
      if (slotAt(genesis, head.timestamp) === slot) {
        await this.fillSlot(slot, workflows, head);
      }
      return;
    }
    if (head.timestamp < slotStart - MAX_MISSED_SLOTS_IN_A_ROW * SLOT_SECONDS) {
      return;
    }
    console.log(
      `${this.logPrefix} Slot ${slot} missed (latest block ${head.number}), firing ${workflows.length} workflow(s)`,
    );
    this.lastMissedSlot = slot;
    await this.dispatchSlotRun(workflows, slot, head, true);
  }

  /**
   * True when the slot has a block, so no missed-slot run is due; otherwise the
   * "latest" block it fetched (null if that fetch failed), for the missed-slot
   * check to reuse. A live header in the slot always means it had a block. A
   * block the normal path has not dispatched yet (newer than the last processed
   * one) is left to it; an older-numbered one gets its run here if the slot has
   * none yet.
   */
  private async slotHasBlock(
    slot: number,
    workflows: BlockWorkflow[],
  ): Promise<true | BlockData | null> {
    if ((this.lastRunSlot ?? -1) >= slot) {
      return true;
    }
    const header = this.lastHeader;
    if (header !== null && this.inSlot(header.timestamp, slot)) {
      if (!this.isNewerThanProcessed(header.number)) {
        // By hash first: a load-balanced node can still serve an older "latest".
        const block =
          (await this.getBlockData(header.hash)) ??
          (await this.getBlockData("latest"));
        if (block && this.inSlot(block.timestamp, slot)) {
          await this.fillSlot(slot, workflows, block);
        } else {
          // No false missed-slot run, but this slot's run may be lost: say so.
          const why = block
            ? `the node returned block ${block.number} from another slot`
            : "both fetches of it failed";
          console.warn(
            `${this.logPrefix} Slot ${slot} had block ${header.number}, but ${why}: no run for this slot`,
          );
        }
      }
      return true;
    }
    const latest = await this.getBlockData("latest");
    if (!(latest && this.inSlot(latest.timestamp, slot))) {
      return latest;
    }
    await this.fillSlot(slot, workflows, latest);
    return true;
  }

  private inSlot(timestamp: number, slot: number): boolean {
    return (
      plausibleTimestamp(timestamp) &&
      slotAt(this.slotGenesis as number, timestamp) === slot
    );
  }

  // Runs a block found in the slot unless the normal path will dispatch it.
  private async fillSlot(
    slot: number,
    workflows: BlockWorkflow[],
    block: BlockData,
  ): Promise<void> {
    if (
      (this.lastRunSlot ?? -1) >= slot ||
      this.isNewerThanProcessed(block.number)
    ) {
      return;
    }
    console.log(
      `${this.logPrefix} Slot ${slot} has block ${block.number}, at or below the last processed block, and no run yet for this slot: firing ${workflows.length} workflow(s)`,
    );
    await this.dispatchSlotRun(workflows, slot, block, false);
  }

  private isNewerThanProcessed(blockNumber: number): boolean {
    return (
      this.lastProcessedBlock === null || blockNumber > this.lastProcessedBlock
    );
  }

  private async dispatchSlotRun(
    workflows: BlockWorkflow[],
    slot: number,
    head: BlockData,
    missedSlot: boolean,
  ): Promise<void> {
    // Stopped while the check awaited the node: a stopped monitor dispatches nothing.
    if (!this.isRunning) {
      return;
    }
    this.noteRunSlot(slot);
    const results = await Promise.allSettled(
      workflows.map((wf) =>
        this.enqueueWithPhantom(wf, this.slotKey(wf, slot), {
          blockNumber: head.number,
          blockHash: head.hash,
          blockTimestamp: head.timestamp,
          parentHash: head.parentHash,
          ...this.slotFields(slot, missedSlot),
        }),
      ),
    );
    for (const [index, result] of results.entries()) {
      if (result.status === "rejected") {
        console.error(
          `${this.logPrefix} Failed to enqueue slot ${slot} run for ${workflows[index].id}:`,
          result.reason,
        );
      }
      this.metrics.recordSqsEnqueue(
        this.chainName,
        result.status === "rejected" ? "error" : "success",
      );
    }
  }
}
