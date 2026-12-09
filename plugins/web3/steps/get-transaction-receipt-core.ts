/**
 * Receipt fetching, log decoding and log selection for Get Transaction Receipt.
 *
 * IMPORTANT: This file must NOT contain "use step" or be a step file.
 * Functions exported from a "use step" file break the workflow bundler.
 */
import "server-only";

import { ethers } from "ethers";
import { resolveAbi } from "@/lib/abi/cache";
import ERC20_ABI from "@/lib/contracts/abis/erc20.json";
import type { RpcProviderManager } from "@/lib/rpc/providers";
import { sleep } from "@/lib/sleep";
import safeProtocol from "@/protocols/safe";
import { fetch4byteSignatures } from "./decode-calldata-core";
import {
  eventFragments,
  type LogFilters,
} from "./get-transaction-receipt-settings";

const MAX_EXPLORER_ADDRESSES = 20;
const MAX_4BYTE_LOOKUPS = 20;
const RECEIPT_ATTEMPTS = 3;
const RECEIPT_RETRY_DELAY_MS = 2000;

type DecodingSource = "user" | "known" | "explorer" | "4byte";

type DecodedLogEvent = {
  eventName: string;
  signature: string;
  args: Record<string, unknown>;
};

export type ReceiptLog = {
  logIndex: number;
  address: string;
  topics: string[];
  data: string;
  removed: boolean;
  decoded: DecodedLogEvent | null;
  decodingSource: DecodingSource | null;
};

function safeAbi(): unknown[] {
  const abi = safeProtocol.contracts.safe?.abi;
  return abi ? (JSON.parse(abi) as unknown[]) : [];
}

const SAFE_EVENTS = eventFragments(safeAbi());

// Fragments are kept apart, so ERC-20 and ERC-721 Transfer share a topic0 without clashing.
const KNOWN_EVENTS: ethers.EventFragment[] = [
  ...eventFragments([
    ...ERC20_ABI,
    "event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)",
    "event Approval(address indexed owner, address indexed approved, uint256 indexed tokenId)",
    "event ApprovalForAll(address indexed owner, address indexed operator, bool approved)",
    "event Deposit(address indexed sender, address indexed owner, uint256 assets, uint256 shares)",
    "event Withdraw(address indexed sender, address indexed receiver, address indexed owner, uint256 assets, uint256 shares)",
  ]),
  ...SAFE_EVENTS,
  // Safe v1.3.0 emits the events v1.4.1 indexes with every field in the data.
  ...SAFE_EVENTS.filter((fragment) => indexedCount(fragment) > 0).map(
    (fragment) => withLeadingIndexed(fragment, 0)
  ),
];

/**
 * A decoded value in the shape the Event trigger hands to later steps: integers
 * as decimal strings, tuples as objects keyed by component name, and an
 * indexed string, bytes or array as the hash its topic holds.
 */
function toTriggerValue(value: unknown, param: ethers.ParamType): unknown {
  if (ethers.Indexed.isIndexed(value)) {
    return value.hash;
  }
  if (param.isArray() && Array.isArray(value)) {
    return value.map((item: unknown) =>
      toTriggerValue(item, param.arrayChildren)
    );
  }
  if (param.isTuple() && Array.isArray(value)) {
    const tuple: Record<string, unknown> = {};
    for (const [index, component] of param.components.entries()) {
      tuple[component.name || `field${index}`] = toTriggerValue(
        value[index],
        component
      );
    }
    return tuple;
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  return value;
}

function indexedCount(fragment: ethers.EventFragment): number {
  return fragment.inputs.filter((input) => input.indexed === true).length;
}

function decodeWithFragment(
  log: ethers.Log,
  fragment: ethers.EventFragment
): DecodedLogEvent | null {
  if (
    fragment.anonymous ||
    fragment.topicHash !== log.topics[0]?.toLowerCase() ||
    indexedCount(fragment) !== log.topics.length - 1
  ) {
    return null;
  }
  try {
    const values = new ethers.Interface([fragment]).decodeEventLog(
      fragment,
      log.data,
      log.topics
    );
    const args: Record<string, unknown> = {};
    for (const [index, input] of fragment.inputs.entries()) {
      args[input.name || `arg${index}`] = toTriggerValue(values[index], input);
    }
    return {
      eventName: fragment.name,
      signature: fragment.format("sighash"),
      args,
    };
  } catch {
    return null;
  }
}

function decodeWithAny(
  log: ethers.Log,
  fragments: readonly ethers.EventFragment[] | undefined
): DecodedLogEvent | null {
  for (const fragment of fragments ?? []) {
    const decoded = decodeWithFragment(log, fragment);
    if (decoded) {
      return decoded;
    }
  }
  return null;
}

/** The same event with its first `indexed` parameters indexed and the rest in data. */
function withLeadingIndexed(
  fragment: ethers.EventFragment,
  indexed: number
): ethers.EventFragment {
  return ethers.EventFragment.from({
    type: "event",
    name: fragment.name,
    inputs: fragment.inputs.map((input, index) => ({
      ...(JSON.parse(input.format("json")) as ethers.JsonFragmentType),
      indexed: index < indexed,
    })),
  });
}

/**
 * A 4byte text signature carries no indexed flags, so the first parameters
 * are taken as the indexed ones, as many as the log has topics for.
 */
function fragmentFromTextSignature(
  signature: string,
  indexed: number
): ethers.EventFragment | null {
  try {
    return withLeadingIndexed(
      ethers.EventFragment.from(`event ${signature}`),
      indexed
    );
  } catch {
    return null;
  }
}

async function fetchExplorerEvents(
  address: string,
  network: string
): Promise<ethers.EventFragment[]> {
  try {
    const { abi } = await resolveAbi({ contractAddress: address, network });
    const parsed: unknown = JSON.parse(abi);
    return Array.isArray(parsed) ? eventFragments(parsed) : [];
  } catch {
    // Unverified contract or no explorer for the chain: fall through to 4byte.
    return [];
  }
}

function assign(
  entry: ReceiptLog,
  decoded: DecodedLogEvent | null,
  source: DecodingSource
): void {
  if (decoded) {
    entry.decoded = decoded;
    entry.decodingSource = source;
  }
}

function pendingLogs(
  entries: readonly ReceiptLog[],
  logs: readonly ethers.Log[]
): ethers.Log[] {
  return logs.filter((_log, index) => entries[index].decoded === null);
}

async function decodeFromExplorer(
  entries: ReceiptLog[],
  logs: readonly ethers.Log[],
  network: string
): Promise<void> {
  const addresses = [
    ...new Set(pendingLogs(entries, logs).map((log) => log.address)),
  ].slice(0, MAX_EXPLORER_ADDRESSES);
  const fetched = await Promise.all(
    addresses.map(
      async (address) =>
        [
          address.toLowerCase(),
          await fetchExplorerEvents(address, network),
        ] as const
    )
  );
  const byAddress = new Map(fetched);
  for (const [index, log] of logs.entries()) {
    if (entries[index].decoded === null) {
      assign(
        entries[index],
        decodeWithAny(log, byAddress.get(log.address.toLowerCase())),
        "explorer"
      );
    }
  }
}

async function decodeFrom4byte(
  entries: ReceiptLog[],
  logs: readonly ethers.Log[]
): Promise<void> {
  const topic0s = [
    ...new Set(
      pendingLogs(entries, logs)
        .map((log) => log.topics[0]?.toLowerCase())
        .filter((topic): topic is string => topic !== undefined)
    ),
  ].slice(0, MAX_4BYTE_LOOKUPS);
  const fetched = await Promise.all(
    topic0s.map(
      async (topic) => [topic, await fetch4byteSignatures(topic, "event")] as const
    )
  );
  const signaturesByTopic = new Map(fetched);
  for (const [index, log] of logs.entries()) {
    const signatures = signaturesByTopic.get(log.topics[0]?.toLowerCase() ?? "");
    if (entries[index].decoded !== null || !signatures) {
      continue;
    }
    for (const signature of signatures) {
      const fragment = fragmentFromTextSignature(
        signature,
        log.topics.length - 1
      );
      const decoded = fragment ? decodeWithFragment(log, fragment) : null;
      if (decoded) {
        assign(entries[index], decoded, "4byte");
        break;
      }
    }
  }
}

type LogDecodingOptions = {
  network: string;
  // Event fragments of user ABIs, keyed by lower-case contract address.
  userAbis: ReadonlyMap<string, ethers.EventFragment[]>;
  // Look up unknown events on the explorer and 4byte.
  lookUpUnknown: boolean;
};

/**
 * Decode each log with the user ABI for its address, then the built-in
 * catalog, then the explorer ABI, then a 4byte event signature. A log no
 * source decodes is still returned raw.
 */
export async function decodeReceiptLogs(
  logs: readonly ethers.Log[],
  options: LogDecodingOptions
): Promise<ReceiptLog[]> {
  const entries: ReceiptLog[] = logs.map((log) => ({
    logIndex: log.index,
    address: log.address,
    topics: [...log.topics],
    data: log.data,
    removed: log.removed,
    decoded: null,
    decodingSource: null,
  }));

  for (const [index, log] of logs.entries()) {
    assign(
      entries[index],
      decodeWithAny(log, options.userAbis.get(log.address.toLowerCase())),
      "user"
    );
    if (entries[index].decoded === null) {
      assign(entries[index], decodeWithAny(log, KNOWN_EVENTS), "known");
    }
  }

  if (options.lookUpUnknown) {
    await decodeFromExplorer(entries, logs, options.network);
    await decodeFrom4byte(entries, logs);
  }
  return entries;
}

export function matchesAddressFilter(
  log: ethers.Log,
  filters: LogFilters
): boolean {
  return (
    filters.addresses.size === 0 ||
    filters.addresses.has(log.address.toLowerCase())
  );
}

export function matchesEventFilter(
  entry: ReceiptLog,
  filters: LogFilters
): boolean {
  if (filters.events.size === 0) {
    return true;
  }
  const topic0 = entry.topics[0]?.toLowerCase();
  return (
    (topic0 !== undefined && filters.events.has(topic0)) ||
    (entry.decoded !== null && filters.events.has(entry.decoded.eventName))
  );
}

/** Log indexes per decoded event name. */
export function groupEventsByName(
  logs: readonly ReceiptLog[]
): Record<string, number[]> {
  const byName: Record<string, number[]> = {};
  for (const log of logs) {
    if (log.decoded) {
      byName[log.decoded.eventName] ??= [];
      byName[log.decoded.eventName].push(log.logIndex);
    }
  }
  return byName;
}

/**
 * Read the receipt, retrying a missing one briefly: some providers serve a
 * log over WebSocket a block before they serve its receipt.
 */
export async function fetchReceiptWithRetry(
  rpcManager: RpcProviderManager,
  hash: string
): Promise<ethers.TransactionReceipt | null> {
  for (let attempt = 1; attempt <= RECEIPT_ATTEMPTS; attempt++) {
    const receipt = await rpcManager.executeWithFailover((provider) =>
      provider.getTransactionReceipt(hash)
    );
    if (receipt) {
      return receipt;
    }
    if (attempt < RECEIPT_ATTEMPTS) {
      await sleep(RECEIPT_RETRY_DELAY_MS);
    }
  }
  return null;
}
