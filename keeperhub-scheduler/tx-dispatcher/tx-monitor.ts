/**
 * Tx Monitor
 *
 * The tx dispatcher's chain loop: reads every block with its transactions,
 * by hash, matches each transaction against the chain's Function Call
 * workflows, reads the receipt of every matched transaction, and enqueues one
 * run per workflow and transaction.
 *
 * Blocks are read by hash, never by number: a cache in front of an RPC can
 * serve a by-number read from before a reorg. Hashes come from the newHeads
 * headers and, for blocks that were not pushed, from walking parent hashes
 * back from the newest pushed header.
 */

import {
  type BlockHeader,
  ChainLoop,
  type ChainLoopConfig,
  parseNewHeadsHeader,
} from "../lib/chain-loop.js";
import { callDispatchKey } from "../lib/dispatch-key.js";
import { sendTriggerMessage } from "../lib/sqs-enqueue.js";
import type { CallMessage, CallWorkflow, DecodedCall } from "../lib/types.js";
import {
  type CallIndex,
  type CallMatch,
  type RpcTransaction,
  buildCallIndex,
  matchTransaction,
} from "./call-matcher.js";
import { metrics, txMetrics } from "./metrics.js";

// How far back, in block time, a gap after an outage or a handover is backfilled.
const MAX_BACKFILL_SECONDS = Number(process.env.MAX_BACKFILL_SECONDS) || 600;

type RpcBlock = {
  number: string;
  hash: string;
  timestamp: string;
  transactions: RpcTransaction[];
};

type RpcReceipt = {
  status?: string;
  gasUsed?: string;
  logs?: unknown[];
};

type MatchedTransaction = {
  tx: RpcTransaction;
  matches: CallMatch[];
};

export class TxMonitor extends ChainLoop<CallWorkflow> {
  private index: CallIndex;
  // Hash of each block due in the range being processed.
  private readonly hashes: Map<number, string> = new Map();

  constructor(config: ChainLoopConfig<CallWorkflow>) {
    super(config, { logTag: "TxMonitor", metrics });
    this.index = buildCallIndex(config.workflows);
  }

  updateWorkflows(workflows: CallWorkflow[]): void {
    super.updateWorkflows(workflows);
    this.index = buildCallIndex(workflows);
  }

  protected describeWorkflows(): string {
    return this.workflows
      .map((wf) => `${wf.id}(${wf.contractAddress}.${wf.selector})`)
      .join(", ");
  }

  protected skippedWorkflowIds(): string[] {
    return this.workflows.map((wf) => wf.id);
  }

  /**
   * Resolves the hash of every due block by walking parent hashes back from
   * the newest pushed header, and starts after any block older than
   * MAX_BACKFILL_SECONDS before it.
   */
  protected async backfillStart(
    fromBlock: number,
    toBlock: number,
  ): Promise<number> {
    this.hashes.clear();
    let header: BlockHeader | undefined = this.headerCache.get(toBlock);
    if (!header) {
      // No pushed header to anchor on: the block holds until the next push.
      return fromBlock;
    }
    const oldestTimestamp = header.timestamp - MAX_BACKFILL_SECONDS;
    if (fromBlock < toBlock) {
      console.log(
        `${this.logPrefix} Gap detected: last=${this.lastProcessedBlock}, received=${toBlock}, backfilling up to ${toBlock - fromBlock} block(s)`,
      );
    }
    for (let bn = toBlock; bn > fromBlock; bn--) {
      this.hashes.set(bn, header.hash);
      const cached = this.headerCache.get(bn - 1);
      const parent: BlockHeader | null =
        cached?.hash === header.parentHash
          ? cached
          : await this.fetchHeader(header.parentHash);
      if (!parent) {
        // Blocks below stay unresolved and hold, so the next push retries them.
        return fromBlock;
      }
      if (parent.timestamp < oldestTimestamp) {
        const skipped = bn - fromBlock;
        console.warn(
          `${this.logPrefix} Gap beyond ${MAX_BACKFILL_SECONDS}s, skipping ${skipped} block(s) before block ${bn}`,
        );
        this.metrics.recordBlocksSkipped(
          this.chainName,
          "gap_too_large",
          skipped,
        );
        return bn;
      }
      header = parent;
    }
    this.hashes.set(fromBlock, header.hash);
    return fromBlock;
  }

  protected async processBlockNumber(blockNumber: number): Promise<boolean> {
    const hash =
      this.hashes.get(blockNumber) ?? this.headerCache.get(blockNumber)?.hash;
    if (!hash) {
      return false;
    }
    const block = await this.request<RpcBlock>(
      `block ${blockNumber} (${hash})`,
      "eth_getBlockByHash",
      [hash, true],
    );
    if (!(block && this.isRunning)) {
      return false;
    }
    const timestamp = Number(block.timestamp);
    this.observeBlockLag(blockNumber, timestamp);

    const matched: MatchedTransaction[] = [];
    for (const tx of block.transactions) {
      const matches = matchTransaction(this.index, tx);
      if (matches.length > 0) {
        matched.push({ tx, matches });
      }
    }
    if (matched.length > 0) {
      const receipts = await Promise.all(
        matched.map(({ tx }) =>
          this.request<RpcReceipt>(
            `receipt ${tx.hash}`,
            "eth_getTransactionReceipt",
            [tx.hash],
          ),
        ),
      );
      if (!this.isRunning || receipts.some((receipt) => receipt === null)) {
        return false;
      }
      this.blocksMatched++;
      this.metrics.recordBlockMatched(this.chainName);
      await this.dispatchBlock(
        { number: blockNumber, hash: block.hash, timestamp },
        matched,
        receipts as RpcReceipt[],
      );
    }
    this.hashes.delete(blockNumber);
    return true;
  }

  private async dispatchBlock(
    block: { number: number; hash: string; timestamp: number },
    matched: MatchedTransaction[],
    receipts: RpcReceipt[],
  ): Promise<void> {
    const runs: {
      workflow: CallWorkflow;
      triggerData: CallMessage["triggerData"];
    }[] = [];
    for (const [i, { tx, matches }] of matched.entries()) {
      const receipt = receipts[i];
      // One run per workflow and transaction, with every matching call.
      const callsByWorkflow = new Map<
        string,
        { workflow: CallWorkflow; calls: DecodedCall[] }
      >();
      for (const { workflow, call } of matches) {
        const entry = callsByWorkflow.get(workflow.id) ?? {
          workflow,
          calls: [],
        };
        entry.calls.push(call);
        callsByWorkflow.set(workflow.id, entry);
      }
      for (const { workflow, calls } of callsByWorkflow.values()) {
        runs.push({
          workflow,
          triggerData: {
            ...calls[0],
            chainId: this.chainId,
            blockNumber: block.number,
            blockHash: block.hash,
            blockTimestamp: block.timestamp,
            transactionHash: tx.hash,
            transactionIndex: Number(tx.transactionIndex),
            from: tx.from,
            to: tx.to ?? "",
            value: BigInt(tx.value ?? 0).toString(),
            status: receipt.status === "0x0" ? "reverted" : "success",
            gasUsed: BigInt(receipt.gasUsed ?? 0).toString(),
            logsCount: receipt.logs?.length ?? 0,
            matches: calls,
          },
        });
      }
    }
    txMetrics.recordCallsMatched(this.chainName, runs.length);
    console.log(
      `${this.logPrefix} Block ${block.number} matched ${runs.length} call(s): ${runs.map((run) => `${run.workflow.id}@${run.triggerData.transactionHash}`).join(", ")}`,
    );

    const results = await Promise.allSettled(
      runs.map(({ workflow, triggerData }) =>
        this.dispatchWithPhantom({
          workflowId: workflow.id,
          userId: workflow.userId,
          triggerSource: "event",
          dispatchKey: callDispatchKey(
            workflow.id,
            this.chainId,
            triggerData.transactionHash,
          ),
          skipIfRunning: false,
          failure: { code: "ES-0001", label: "Function Call trigger" },
          enqueue: (executionId) =>
            sendTriggerMessage({
              executionId,
              workflowId: workflow.id,
              userId: workflow.userId,
              triggerType: "event",
              triggerSource: "call",
              triggerData,
            } satisfies CallMessage),
        }),
      ),
    );
    for (const [i, result] of results.entries()) {
      if (result.status === "rejected") {
        console.error(
          `${this.logPrefix} Failed to enqueue workflow ${runs[i].workflow.id}:`,
          result.reason,
        );
      }
      this.metrics.recordSqsEnqueue(
        this.chainName,
        result.status === "rejected" ? "error" : "success",
      );
    }
  }

  private async fetchHeader(hash: string): Promise<BlockHeader | null> {
    const raw = await this.request<unknown>(
      `header ${hash}`,
      "eth_getBlockByHash",
      [hash, false],
    );
    return parseNewHeadsHeader(raw)?.header ?? null;
  }

  private async request<T>(
    what: string,
    method: string,
    params: unknown[],
  ): Promise<T | null> {
    const result = await this.requestWithRetry<T>(what, method, (provider) =>
      provider.send(method, params),
    );
    if (result === null && this.isRunning) {
      txMetrics.recordFetchError(this.chainName, method);
    }
    return result;
  }
}
