import "server-only";

import { ethers } from "ethers";
import type { ExecutionErrorType } from "@/lib/errors/execution-error-type";
import { getChainIdFromNetwork } from "@/lib/rpc/network-utils";
import { RpcPurpose, rpc, rpcScopeFromStep } from "@/lib/rpc/engine";
import { declaredErrorClass, type RpcProviderManager } from "@/lib/rpc/providers";
import { resolveExplorerLink } from "@/lib/web3/explorer-link";
import { runPluginStep, type StepInput } from "@/lib/workflow/executor/step-handler";
import { getErrorMessage } from "@/lib/utils";
import { evmOnlyGuard } from "@/lib/web3/validate-chain-address";
import {
  type BlockRange,
  resolveBlockRange,
} from "./block-range-helpers";
import {
  buildArgConditions,
  type EventArgPredicate,
} from "./event-arg-condition-core";
import { buildEventArgTopics } from "./event-arg-filter-core";
import {
  type AbiEntry,
  type DecodedEvent,
  decodeEventArgs,
  type EventTopicFilter,
  isNearHeadBatch,
  parseAbi,
  QUERY_BATCH_SIZE,
  queryBatchWithRetry,
  TIP_SAFETY_MARGIN_BLOCKS,
} from "./query-events-core";
import {
  parseAddressListQuery,
  parseEventQueries,
  planAddressListQueries,
  planLogQueries,
  queryPlannedEvents,
  type TaggedEvent,
} from "./query-events-multi-core";
import {
  applyReadFailOnError,
  type ReadDestinationFailure,
  type ReadFailOnErrorInput,
} from "./read-fail-on-error-core";

type QueryEventsResult =
  | {
      success: true;
      // Null when failOnError=false softened a failed query into a success
      // value so the workflow continues; `error` carries the reason. Null
      // rather than an empty list so a downstream node cannot read a failed
      // query as "no events in range".
      events: (DecodedEvent | TaggedEvent)[] | null;
      fromBlock: number | null;
      toBlock: number | null;
      eventCount: number | null;
      error?: string;
    }
  | (ReadDestinationFailure & {
      success: false;
      error: string;
      errorClass?: ExecutionErrorType;
    });

/** Data fields a softened query reports, so a soft failure never looks like an empty result set. */
const SOFT_QUERY_FIELDS = {
  events: null,
  fromBlock: null,
  toBlock: null,
  eventCount: null,
} as const;

export type QueryEventsCoreInput = ReadFailOnErrorInput & {
  network: string;
  // "multiple" reads eventQueries, "address-list" reads contractAddresses; anything else is the single-event query.
  queryMode?: string;
  contractAddress?: string;
  abi?: string;
  eventName?: string;
  eventArgs?: string | Record<string, unknown>;
  // Conditions on decoded args, any parameter: a JSON array of {arg, op, value}.
  argConditions?: string | unknown[];
  eventQueries?: string | unknown[];
  // Read when queryMode is "address-list": one event on each listed contract.
  contractAddresses?: string | unknown[];
  fromBlock?: string;
  toBlock?: string;
  blockCount?: number | string;
};

export type QueryEventsInput = StepInput & QueryEventsCoreInput;

function isMultipleEventQuery(input: QueryEventsCoreInput): boolean {
  return input.queryMode === "multiple";
}

function isAddressListQuery(input: QueryEventsCoreInput): boolean {
  return input.queryMode === "address-list";
}

type EventBatchesResult = { events: DecodedEvent[]; actualToBlock: number };

async function queryEventBatches(
  rpcManager: RpcProviderManager,
  contractAddress: string,
  parsedAbi: AbiEntry[],
  eventName: string,
  eventFragment: ethers.EventFragment,
  range: BlockRange,
  topics: EventTopicFilter,
  keep: EventArgPredicate | null
): Promise<EventBatchesResult> {
  const batchSize = QUERY_BATCH_SIZE;
  const allEvents: DecodedEvent[] = [];
  let actualToBlock = range.fromBlock - 1;

  for (
    let start = range.fromBlock;
    start <= range.toBlock;
    start += batchSize
  ) {
    const end = Math.min(start + batchSize - 1, range.toBlock);
    const isTipBatch = isNearHeadBatch(end, range.toBlock, range.toBlockIsLatest);
    console.log(`[Query Events] Querying batch: blocks ${start} to ${end}`);

    const { events: batchEvents, actualEnd } = await queryBatchWithRetry(
      rpcManager,
      contractAddress,
      parsedAbi,
      eventName,
      start,
      end,
      isTipBatch,
      topics
    );

    for (const event of batchEvents) {
      if (!(event instanceof ethers.EventLog)) {
        continue;
      }
      const args = decodeEventArgs(event.args, eventFragment);
      if (keep && !keep(args)) {
        continue;
      }
      allEvents.push({
        blockNumber: event.blockNumber,
        transactionHash: event.transactionHash,
        logIndex: event.index,
        args,
      });
    }

    actualToBlock = actualEnd;

    // A tip batch already queried through to the real head via "latest" --
    // there is no fixed-range batch left to run after it.
    if (isTipBatch) {
      break;
    }
    // The batch could not vouch for scanning all the way to its planned end
    // -- later batches would target blocks even further out, so there is
    // nothing left to gain by continuing.
    if (actualEnd < end) {
      break;
    }
  }

  return { events: allEvents, actualToBlock };
}

type OpenedBlockRange =
  | { success: true; rpcManager: RpcProviderManager; range: BlockRange }
  | (ReadDestinationFailure & {
      success: false;
      error: string;
      errorClass?: ExecutionErrorType;
    });

async function openBlockRange(
  input: QueryEventsInput,
  chainId: number,
  headMargin: number
): Promise<OpenedBlockRange> {
  let rpcManager: RpcProviderManager;
  try {
    const client = await rpc.evm(rpcScopeFromStep(input), chainId, {
      purpose: RpcPurpose.READ,
    });
    rpcManager = client.manager;
  } catch (error) {
    return {
      success: false,
      destinationError: true,
      error: getErrorMessage(error),
    };
  }

  // Resolve block range (uses RPC for latest block number)
  let blockRangeResult: Awaited<ReturnType<typeof resolveBlockRange>>;
  try {
    blockRangeResult = await rpcManager.executeWithFailover(
      async (provider) =>
        resolveBlockRange(
          provider,
          input.fromBlock,
          input.toBlock,
          input.blockCount,
          headMargin
        )
    );
  } catch (error) {
    // The latest-block read keeps its class, as the event read does.
    return {
      success: false,
      error: `Could not read the latest block: ${getErrorMessage(error)}`,
      ...declaredErrorClass(error),
    };
  }
  if (!blockRangeResult.success) {
    return { success: false, error: blockRangeResult.error };
  }
  const { range } = blockRangeResult;
  if (range.toBlockIsLatest) {
    console.log("[Query Events] Resolved latest block:", range.toBlock);
  }
  return { success: true, rpcManager, range };
}

function emptyRangeResult(range: BlockRange): QueryEventsResult {
  return {
    success: true,
    events: [],
    fromBlock: range.fromBlock,
    toBlock: range.toBlock,
    eventCount: 0,
  };
}

async function singleEventHandler(
  input: QueryEventsInput,
  chainId: number
): Promise<QueryEventsResult> {
  const { contractAddress, abi, eventName } = input;

  if (!ethers.isAddress(contractAddress)) {
    return {
      success: false,
      destinationError: true,
      error: `Invalid contract address: ${contractAddress}`,
    };
  }

  const abiResult = parseAbi(abi);
  if (!abiResult.success) {
    return { success: false, error: abiResult.error };
  }

  const eventAbiEntry = abiResult.parsed.find(
    (item) => item.type === "event" && item.name === eventName
  );
  if (!eventAbiEntry) {
    return { success: false, error: `Event '${eventName}' not found in ABI` };
  }

  // Validate event exists in ABI using ethers Interface (no provider needed)
  const iface = new ethers.Interface(abiResult.parsed);
  const eventFragment = iface.getEvent(eventAbiEntry.name);
  if (!eventFragment) {
    return {
      success: false,
      error: `Event '${eventName}' not found in contract interface`,
    };
  }

  // Compile the argument filter before any RPC work. A filter naming a
  // parameter that is not indexed, or one the topics cannot express, would
  // otherwise spend a full scan to return nothing and read as "no activity".
  const topicResult = buildEventArgTopics(input.eventArgs, eventFragment);
  if (!topicResult.success) {
    return { success: false, error: topicResult.error };
  }
  if (topicResult.applied.length > 0) {
    console.log(
      `[Query Events] Filtering on indexed ${topicResult.applied.join(", ")}`
    );
  }

  const conditionResult = buildArgConditions(
    input.argConditions,
    eventFragment
  );
  if (!conditionResult.success) {
    return { success: false, error: conditionResult.error };
  }
  if (conditionResult.applied.length > 0) {
    console.log(
      `[Query Events] Keeping events where ${conditionResult.applied.join(" and ")}`
    );
  }

  const opened = await openBlockRange(input, chainId, 0);
  if (!opened.success) {
    return opened;
  }
  const { rpcManager, range } = opened;

  if (range.fromBlock > range.toBlock) {
    return emptyRangeResult(range);
  }

  // Query events (each batch fails over between endpoints and retries with a
  // backoff, so a transient timeout on one batch does not fail the whole node).
  try {
    const { events, actualToBlock } = await queryEventBatches(
      rpcManager,
      contractAddress,
      abiResult.parsed,
      eventAbiEntry.name,
      eventFragment,
      range,
      topicResult.topics,
      conditionResult.keep
    );

    console.log("[Query Events] Query complete. Events found:", events.length);

    return {
      success: true as const,
      events,
      fromBlock: range.fromBlock,
      toBlock: actualToBlock,
      eventCount: events.length,
    };
  } catch (error) {
    const message = `Event query failed: ${getErrorMessage(error)}`;
    return { success: false, error: message, ...declaredErrorClass(error) };
  }
}

// A latest end stops short of the head so every call scans one fixed range.
async function multipleEventsHandler(
  input: QueryEventsInput,
  chainId: number
): Promise<QueryEventsResult> {
  const addressList = isAddressListQuery(input);
  const parsed = addressList
    ? parseAddressListQuery(input)
    : parseEventQueries(input.eventQueries);
  if (!parsed.success) {
    return parsed;
  }
  const plans = addressList
    ? planAddressListQueries(parsed.queries)
    : planLogQueries(parsed.queries);

  const opened = await openBlockRange(
    input,
    chainId,
    TIP_SAFETY_MARGIN_BLOCKS
  );
  if (!opened.success) {
    return opened;
  }
  const { rpcManager, range } = opened;

  if (range.fromBlock > range.toBlock) {
    return emptyRangeResult(range);
  }

  try {
    const events = await queryPlannedEvents(rpcManager, plans, range);
    return {
      success: true,
      events,
      fromBlock: range.fromBlock,
      toBlock: range.toBlock,
      eventCount: events.length,
    };
  } catch (error) {
    return {
      success: false,
      error: `Event query failed: ${getErrorMessage(error)}`,
      ...declaredErrorClass(error),
    };
  }
}

async function stepHandler(
  input: QueryEventsInput
): Promise<QueryEventsResult> {
  console.log("[Query Events] Starting step with input:", {
    queryMode: input.queryMode,
    contractAddress: input.contractAddress,
    network: input.network,
    eventName: input.eventName,
    fromBlock: input.fromBlock,
    toBlock: input.toBlock,
    blockCount: input.blockCount,
    executionId: input._context?.executionId,
  });

  // Resolve the chain first so the address check and the Solana guard below
  // can branch on the chain family.
  let chainId: number;
  try {
    chainId = getChainIdFromNetwork(input.network);
  } catch (error) {
    return {
      success: false,
      destinationError: true,
      error: getErrorMessage(error),
    };
  }

  // Event querying decodes EVM ABI logs, which have no Solana equivalent
  // (Solana program logs are untyped and unindexed) - not yet supported.
  const evmOnlyResult = evmOnlyGuard(chainId);
  if (evmOnlyResult) {
    return evmOnlyResult;
  }

  return isMultipleEventQuery(input) || isAddressListQuery(input)
    ? multipleEventsHandler(input, chainId)
    : singleEventHandler(input, chainId);
}

export async function queryEventsStep(
  input: QueryEventsInput
): Promise<QueryEventsResult> {
  "use step";

  // A multiple-events or address-list query has no single contract to link to.
  const contractAddressLink =
    isMultipleEventQuery(input) ||
    isAddressListQuery(input) || input.contractAddress === undefined
      ? undefined
      : await resolveExplorerLink(input.network, input.contractAddress);
  const enrichedInput: QueryEventsInput & { contractAddressLink?: string } =
    contractAddressLink ? { ...input, contractAddressLink } : input;

  return runPluginStep(
    { pluginName: "web3", actionName: "query-events" },
    enrichedInput,
    async () =>
      applyReadFailOnError(
        await stepHandler(input),
        input.failOnError,
        SOFT_QUERY_FIELDS
      )
  );
}

queryEventsStep.maxRetries = 0;

export const _integrationType = "web3";
