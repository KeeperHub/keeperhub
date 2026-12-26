import type { WorkflowNode } from "../lib/workflow/store";

export type ScheduleMessage = {
  /**
   * Pre-created phantom execution id. When present, the executor upgrades that
   * 'phantom' row to 'pending' instead of inserting a fresh row. Optional for
   * backward compatibility with messages enqueued before phantom pre-creation.
   */
  executionId?: string;
  workflowId: string;
  scheduleId: string;
  triggerTime: string;
  triggerType: "schedule";
};

export type BlockMessage = {
  // Pre-created phantom execution id (see ScheduleMessage).
  executionId?: string;
  workflowId: string;
  userId: string;
  triggerType: "block";
  triggerData: {
    blockNumber: number;
    blockHash: string;
    blockTimestamp: number;
    parentHash: string;
    // With runOnMissedSlot only; on a missed-slot run the block fields are the latest block.
    missedSlot?: boolean;
    slotTimestamp?: number;
    targetSlot?: number;
    targetSlotTimestamp?: number;
    // Solana blocks send this instead of blockTimestamp.
    blockTime?: number | null;
  };
};

export type EventMessage = {
  // Pre-created phantom execution id (see ScheduleMessage).
  executionId?: string;
  workflowId: string;
  userId: string;
  triggerType: "event";
  triggerData: {
    contractAddress?: string;
    eventName?: string;
    transactionHash?: string;
    blockNumber?: number;
    args?: Record<string, unknown>;
    [key: string]: unknown;
  };
  // Latency correlation (issue #2289): minted by the event-tracker at
  // observation time and reused by the executor so the tracker -> queue ->
  // executor legs share one key. Absent for messages enqueued by older
  // trackers, in which case the executor mints its own.
  correlationId?: string;
  observedAt?: number;
  /** When the event's block was produced (ISO); absent when that is not known. */
  sourceAt?: string;
};

export type ManualMessage = {
  // Always present: the API pre-creates this row as 'pending' before enqueueing.
  executionId: string;
  workflowId: string;
  userId: string;
  organizationId?: string;
  triggerType: "manual" | "webhook";
  input: Record<string, unknown>;
};

export type UpstreamMessage = {
  executionId: string;
  workflowId: string;
  userId: string;
  configHash: string;
  triggerType: "upstream";
  triggerData: {
    source: "pyth-hermes";
    speculative: true;
    sourceUpdateId: string;
    feedId: string;
    price: string;
    confidence: string;
    exponent: number;
    publishTime: number;
    expiresAt: number;
    direction: "above" | "below";
    threshold: string;
  };
};

export type ExecutorMessage =
  | ScheduleMessage
  | BlockMessage
  | EventMessage
  | UpstreamMessage
  | ManualMessage;

// "warm-pool": started on a pre-started runner pod (warm-pool.ts). Its pod
// ships latency observations over the metrics ingest like a per-run Job.
export type DispatchTarget = "k8s-job" | "in-process" | "api" | "warm-pool";

export type WorkflowRecord = {
  id: string;
  name: string | null;
  enabled: boolean | null;
  userId: string;
  organizationId: string | null;
  nodes: WorkflowNode[];
  edges: unknown[];
};
