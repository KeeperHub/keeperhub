import type { SQSClient } from "@aws-sdk/client-sqs";
import {
  createPhantomExecution,
  failPhantomExecution,
} from "../../lib/phantom";
import { type LogSink, logger } from "../../lib/utils/logger";
import {
  enqueueWorkflowBlockTrigger,
  enqueueWorkflowEventTrigger,
} from "../../lib/workflow-sqs";
import {
  type AnchorEventDecoder,
  createEventDecoder,
} from "../decode/solana-idl";
import type { DedupStore } from "../dedup";
import { formatError } from "../format-error";
import { type BlockFire, matchBlocks } from "../match/block-matcher";
import { type EventFire, matchEvents } from "../match/event-matcher";
import type { NormalizedBlock } from "../match/types";
import {
  type ChainRegistration,
  registrationEndpoints,
} from "../registrations";
import type { UsageRecorder } from "../rpc-route/usage-meter";
import type { BlockSource, ConnectionHealth, Endpoint } from "./block-source";
import { createBlockSource } from "./source-factory";

/**
 * Per-chain ingestor. Owns a BlockSource (selected per chain by the mapper -
 * see `defaultSourceMode`) and, for every block it produces, runs both matchers and
 * fans out to phantom + SQS. The source-vs-match split keeps ingestion swappable
 * without touching matching/decode/enqueue.
 */
export interface BlockIngestorDeps {
  registration: ChainRegistration;
  sqs: SQSClient;
  sqsQueueUrl: string;
  dedup: DedupStore;
  /** Defaults to the process logger; organization routes pass a silent one. */
  logger?: LogSink;
  /** Usage recorder per endpoint, aligned with the endpoint order. Organization routes only. */
  endpointUsage?: readonly (UsageRecorder | undefined)[];
}

/**
 * The distinct programs a chain watches, as a stable key. Distinct, because the
 * signatures source issues one RPC round trip per entry: two workflows on the
 * same program are one program to watch, not two.
 */
function watchedProgramIds(registration: ChainRegistration): string[] {
  return [
    ...new Set(registration.eventTriggers.map((t) => t.programId)),
  ].sort();
}

function watchedProgramKey(registration: ChainRegistration): string {
  return watchedProgramIds(registration).join(",");
}

function hasBlockTriggers(registration: ChainRegistration): boolean {
  return registration.blockTriggers.length > 0;
}

export class BlockIngestor {
  private registration: ChainRegistration;
  private readonly deps: BlockIngestorDeps;
  private source: BlockSource | null = null;
  private decoders = new Map<string, AnchorEventDecoder | null>();
  private started = false;
  private readonly log: LogSink;

  constructor(deps: BlockIngestorDeps) {
    this.deps = deps;
    this.registration = deps.registration;
    this.log = deps.logger ?? logger;
  }

  async start(): Promise<void> {
    if (this.started) {
      return;
    }
    this.rebuildDecoders();
    this.source = createBlockSource(
      {
        chainId: this.registration.chainId,
        endpoints: this.endpoints(),
        commitment: this.registration.commitment,
        watchedProgramIds: watchedProgramIds(this.registration),
        onBlock: (block) => this.processBlock(block),
        logger: this.log,
      },
      {
        geyser: this.registration.geyserEndpoint
          ? {
              endpoint: this.registration.geyserEndpoint,
              token: this.registration.geyserToken,
            }
          : undefined,
        sourceMode: this.registration.sourceMode,
        hasBlockTriggers: hasBlockTriggers(this.registration),
      },
    );
    await this.source.start();
    this.started = true;
    this.log.log(
      `[ingestor] chain ${this.registration.chainId} started (events=${this.registration.eventTriggers.length}, blocks=${this.registration.blockTriggers.length})`,
    );
  }

  async stop(): Promise<void> {
    if (this.source) {
      await this.source.stop();
      this.source = null;
    }
    // Cleared only once the source is down. If the await above throws, the
    // source is still running, and the reconciler's orphan guard relies on
    // isStarted() saying so. Clearing it first made that guard blind to the
    // exact failure it was written for.
    this.started = false;
    this.log.log(`[ingestor] chain ${this.registration.chainId} stopped`);
  }

  /**
   * Refreshes what the matchers read per block. Only valid when
   * `canUpdateInPlace` holds - it cannot reach inputs the running source
   * captured at construction.
   */
  updateRegistration(registration: ChainRegistration): void {
    this.registration = registration;
    this.rebuildDecoders();
  }

  hasConfigChanged(registration: ChainRegistration): boolean {
    return registration.configHash !== this.registration.configHash;
  }

  /**
   * Whether a changed registration can be absorbed by `updateRegistration`
   * instead of a source restart.
   *
   * `updateRegistration` can only refresh what the matchers read on every block.
   * Anything baked into the BlockSource at construction - the endpoints, the
   * watched program set, and whether block triggers exist - is unreachable once
   * the source is running, so a change there needs a new source. Absorbing it in
   * place instead leaves the source serving the previous trigger set with no
   * error: a program added to a `signatures` chain is never queried, and a block
   * trigger added to one is never served at all.
   */
  canUpdateInPlace(registration: ChainRegistration): boolean {
    return (
      this.sameEndpoints(registration) &&
      watchedProgramKey(registration) ===
        watchedProgramKey(this.registration) &&
      hasBlockTriggers(registration) === hasBlockTriggers(this.registration)
    );
  }

  private sameEndpoints(registration: ChainRegistration): boolean {
    return (
      registration.rpcUrl === this.registration.rpcUrl &&
      registration.fallbackRpcUrl === this.registration.fallbackRpcUrl &&
      registration.wssUrl === this.registration.wssUrl &&
      registration.fallbackWssUrl === this.registration.fallbackWssUrl &&
      registration.commitment === this.registration.commitment &&
      registration.geyserEndpoint === this.registration.geyserEndpoint &&
      registration.sourceMode === this.registration.sourceMode &&
      JSON.stringify(registration.route ?? null) ===
        JSON.stringify(this.registration.route ?? null)
    );
  }

  getHealth(): ConnectionHealth | undefined {
    return this.source?.getHealth();
  }

  private endpoints(): Endpoint[] {
    const usage = this.deps.endpointUsage;
    return registrationEndpoints(this.registration).map((endpoint, index) =>
      usage?.[index] ? { ...endpoint, usage: usage[index] } : endpoint,
    );
  }

  /**
   * Whether start() completed. The reconciler needs this before dropping an
   * ingestor from the registry: deleting one that is still running orphans its
   * connection, its watchdog and its socket with no way to reach them again.
   */
  isStarted(): boolean {
    return this.started;
  }

  private rebuildDecoders(): void {
    this.decoders = new Map();
    for (const trigger of this.registration.eventTriggers) {
      this.decoders.set(
        trigger.workflowId,
        createEventDecoder(trigger.idl, trigger.workflowId),
      );
    }
  }

  /** Runs both matchers over one produced block and fans out to phantom + SQS. */
  private async processBlock(block: NormalizedBlock): Promise<void> {
    for (const fire of matchBlocks(block, this.registration.blockTriggers)) {
      await this.enqueueBlock(fire);
    }
    const eventFires = matchEvents(
      block,
      this.registration.eventTriggers,
      this.decoders,
      this.registration.commitment,
    );
    for (const fire of eventFires) {
      await this.enqueueEvent(fire);
    }
  }

  private async enqueueEvent(fire: EventFire): Promise<void> {
    let alreadyProcessed = false;
    try {
      alreadyProcessed = await this.deps.dedup.isProcessed(
        fire.workflowId,
        fire.signature,
      );
    } catch (err) {
      this.log.warn(
        `[ingestor] dedup read failed for ${fire.workflowId}/${fire.signature}, proceeding: ${formatError(err)}`,
      );
    }
    if (alreadyProcessed) {
      return;
    }
    // The matcher fires a workflow at most once per transaction, so the
    // signature identifies the fire; there is no per-event index to add.
    const dispatchKey = `event:${fire.workflowId}:${this.registration.chainId}:${fire.signature}`;
    const sourceAt = blockTimeIso(fire.blockTime);
    const { executionId, alreadyExisted, refused } =
      await createPhantomExecution(
        fire.workflowId,
        fire.userId,
        "event",
        "events",
        dispatchKey,
        sourceAt,
      );
    // Refused on plan grounds: the executor would refuse the same run, so skip
    // the enqueue instead of paying for the round-trip on every match. The
    // event is still marked: it is settled, and leaving it unmarked only buys
    // another admission round-trip when the block is re-processed.
    if (refused) {
      this.log.log(
        `[ingestor] skipping refused event dispatch for ${fire.workflowId} (${refused})`,
      );
      await this.markProcessed(fire.workflowId, fire.signature);
      return;
    }
    // An earlier pass over this block already created and enqueued the row
    // (the Redis dedup missed it). Enqueueing again would run it twice; the
    // fire is settled, so mark it like a refusal.
    if (alreadyExisted) {
      this.log.log(
        `[ingestor] skipping duplicate event dispatch for ${dispatchKey} (already enqueued)`,
      );
      await this.markProcessed(fire.workflowId, fire.signature);
      return;
    }
    try {
      await enqueueWorkflowEventTrigger(this.deps.sqs, this.deps.sqsQueueUrl, {
        executionId,
        workflowId: fire.workflowId,
        userId: fire.userId,
        triggerData: fire.payload,
        sourceAt,
      });
    } catch (err) {
      if (executionId) {
        await failPhantomExecution(
          executionId,
          "ES-0001",
          `Solana event trigger failed to dispatch: ${formatError(err)}`,
          "events",
        );
      }
      throw err;
    }
    this.log.log(
      `[ingestor] chain ${this.registration.chainId} enqueued event ${fire.workflowId}/${fire.signature.slice(0, 12)} (slot ${fire.payload.slot})`,
    );
    await this.markProcessed(fire.workflowId, fire.signature);
  }

  private async enqueueBlock(fire: BlockFire): Promise<void> {
    // Block triggers have no natural idempotency key like an event's tx
    // signature; dedup on (workflowId, blockHeight) so a re-processed block
    // (e.g. an enqueue that partially failed and was retried) does not
    // double-fire the workflow.
    const dedupKey = `block:${fire.payload.blockHeight}`;
    let alreadyProcessed = false;
    try {
      alreadyProcessed = await this.deps.dedup.isProcessed(
        fire.workflowId,
        dedupKey,
      );
    } catch (err) {
      this.log.warn(
        `[ingestor] dedup read failed for ${fire.workflowId}/${dedupKey}, proceeding: ${formatError(err)}`,
      );
    }
    if (alreadyProcessed) {
      return;
    }
    const dispatchKey = `block:${fire.workflowId}:${this.registration.chainId}:${fire.payload.slot}`;
    const { executionId, alreadyExisted, refused } =
      await createPhantomExecution(
        fire.workflowId,
        fire.userId,
        "block",
        "scheduler",
        dispatchKey,
        blockTimeIso(fire.payload.blockTime),
        { chainType: fire.payload.chainType, slot: fire.payload.slot },
      );
    if (refused) {
      this.log.log(
        `[ingestor] skipping refused block dispatch for ${fire.workflowId} (${refused})`,
      );
      await this.markProcessed(fire.workflowId, dedupKey);
      return;
    }
    if (alreadyExisted) {
      this.log.log(
        `[ingestor] skipping duplicate block dispatch for ${dispatchKey} (already enqueued)`,
      );
      await this.markProcessed(fire.workflowId, dedupKey);
      return;
    }
    try {
      await enqueueWorkflowBlockTrigger(this.deps.sqs, this.deps.sqsQueueUrl, {
        executionId,
        workflowId: fire.workflowId,
        userId: fire.userId,
        triggerData: fire.payload,
      });
    } catch (err) {
      if (executionId) {
        await failPhantomExecution(
          executionId,
          "BS-0001",
          `Solana block trigger failed to dispatch: ${formatError(err)}`,
          "scheduler",
        );
      }
      throw err;
    }
    this.log.log(
      `[ingestor] chain ${this.registration.chainId} enqueued block ${fire.workflowId} (height ${fire.payload.blockHeight})`,
    );
    await this.markProcessed(fire.workflowId, dedupKey);
  }

  /** Best-effort dedup mark: a failure is logged and never blocks the caller. */
  private async markProcessed(workflowId: string, key: string): Promise<void> {
    try {
      await this.deps.dedup.markProcessed(workflowId, key);
    } catch (err) {
      this.log.warn(
        `[ingestor] dedup mark failed for ${workflowId}/${key}: ${formatError(err)}`,
      );
    }
  }
}

/** Undefined for a missing time or one no Date can hold. */
function blockTimeIso(seconds: number | null): string | undefined {
  const date = new Date((seconds ?? Number.NaN) * 1000);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}
