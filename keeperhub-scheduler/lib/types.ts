/**
 * Shared type definitions for keeperhub-scheduler
 *
 * Used by schedule-dispatcher, block-dispatcher, and executor
 */

// Schedule types
export type Schedule = {
  id: string;
  workflowId: string;
  cronExpression: string;
  timezone: string;
  // KEEP-575: when intervalSeconds is set, the dispatcher fires on
  // anchorAt + k * intervalSeconds instead of parsing cronExpression.
  // Optional so legacy cron-only payloads stay valid.
  intervalSeconds?: number | null;
  anchorAt?: string | null;
  // No occurrence at or before this instant fires. Optional for older payloads.
  createdAt?: string | null;
};

export type ScheduleMessage = {
  // Pre-created phantom execution id. The executor upgrades that row to
  // 'pending'; optional for messages enqueued before phantom pre-creation.
  executionId?: string;
  workflowId: string;
  scheduleId: string;
  triggerTime: string;
  triggerType: "schedule";
};

// Block types
export type BlockWorkflow = {
  id: string;
  name: string;
  userId: string;
  organizationId: string | null;
  network: string;
  blockInterval: number;
  // Block Trigger switches; both off when absent.
  skipIfRunning?: boolean;
  runOnMissedSlot?: boolean;
};

export type ChainConfig = {
  chainId: number;
  name: string;
  defaultPrimaryWss: string | null;
  defaultFallbackWss: string | null;
};

export type BlockMessage = {
  // Pre-created phantom execution id. The executor upgrades that row to
  // 'pending'; optional for messages enqueued before phantom pre-creation.
  executionId?: string;
  workflowId: string;
  userId: string;
  triggerType: "block";
  triggerData: {
    blockNumber: number;
    blockHash: string;
    blockTimestamp: number;
    parentHash: string;
    // Slot fields: only with runOnMissedSlot. On a missed-slot run the block fields are the latest block.
    missedSlot?: boolean;
    slotTimestamp?: number;
    targetSlot?: number;
    targetSlotTimestamp?: number;
  };
};

export type FetchBlockWorkflowsResponse = {
  workflows: Array<{
    id: string;
    name: string;
    userId: string;
    organizationId: string | null;
    enabled: boolean;
    nodes: Array<{
      data?: {
        config?: {
          triggerType?: string;
          network?: string;
          blockInterval?: string;
          skipIfRunning?: string | boolean;
          runOnMissedSlot?: string | boolean;
        };
      };
    }>;
  }>;
  networks: Record<
    number,
    {
      chainId: number;
      name: string;
      defaultPrimaryWss: string | null;
      defaultFallbackWss: string | null;
    }
  >;
};

// Function Call trigger types
export type CallWorkflow = {
  id: string;
  name: string;
  userId: string;
  organizationId: string | null;
  // Lowercase; the transaction's `to` must equal it.
  contractAddress: string;
  // Lowercase 0x-prefixed 4-byte selector the app resolved from the function.
  selector: string;
  // The selected function's ABI entry, used to decode the calldata.
  functionAbi: Record<string, unknown>;
  // Positional argument filters; "" matches any value. Null when unfiltered.
  argFilters: string[] | null;
};

type SerializedValue =
  | string
  | Array<SerializedValue | SerializedArg>
  | { [key: string]: SerializedArg };

export type SerializedArg = {
  value: SerializedValue;
  type: string;
};

export type DecodedCall = {
  functionName: string;
  functionSignature: string;
  selector: string;
  args: Record<string, SerializedArg>;
};

export type CallTriggerData = DecodedCall & {
  chainId: number;
  blockNumber: number;
  blockHash: string;
  blockTimestamp: number;
  transactionHash: string;
  transactionIndex: number;
  from: string;
  to: string;
  value: string;
  status: "success" | "reverted";
  gasUsed: string;
  logsCount: number;
  // Every matching call in the transaction; one entry for a direct call.
  matches: DecodedCall[];
};

export type CallMessage = {
  // Pre-created phantom execution id. The executor upgrades that row to
  // 'pending'; absent when the phantom pre-create failed.
  executionId?: string;
  workflowId: string;
  userId: string;
  triggerType: "event";
  triggerSource: "call";
  triggerData: CallTriggerData;
};

export type FetchCallWorkflowsResponse = {
  workflows: Array<{
    id: string;
    name: string;
    userId: string;
    organizationId: string | null;
    call: {
      network: string;
      contractAddress: string;
      selector: string;
      functionAbi: Record<string, unknown>;
      argFilters: string[] | null;
    };
  }>;
  networks: FetchBlockWorkflowsResponse["networks"];
};

// Union type for executor message routing
export type WorkflowMessage = ScheduleMessage | BlockMessage;

// Executor types
export type Workflow = {
  id: string;
  enabled: boolean;
  userId: string;
  nodes: unknown;
  edges: unknown;
};
