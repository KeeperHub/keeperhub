/**
 * Config reading for Get Transaction Receipt: ABIs, filters, the log cap and
 * the lookup switch. Kept apart from the step so the settings can be read
 * without the RPC and explorer code.
 */
import { ethers } from "ethers";
import { getErrorMessage, resolveSwitch, switchRefusal } from "@/lib/utils";
import { EVM_ADDRESS_RE } from "@/lib/web3/address";

const DEFAULT_MAX_LOGS = 500;
const MAX_LOGS_CAP = 2000;
const AUTO_FETCH_DEFAULT = "true";
const LIST_SEPARATOR_RE = /[\s,]+/;

type ParseResult<T> = { success: true; value: T } | { success: false; error: string };

/** Event fragments from a JSON or human-readable ABI; entries that do not parse are skipped. */
export function eventFragments(abi: readonly unknown[]): ethers.EventFragment[] {
  const fragments: ethers.EventFragment[] = [];
  for (const entry of abi) {
    try {
      const fragment = ethers.Fragment.from(
        entry as ethers.JsonFragment | string
      );
      if (ethers.EventFragment.isFragment(fragment)) {
        fragments.push(fragment);
      }
    } catch {
      // Not a fragment ethers can read; the rest of the ABI still decodes.
    }
  }
  return fragments;
}

/** A list typed as a JSON array, or as text with commas, spaces or lines between entries. */
function readTextList(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.flatMap((item) => readTextList(item));
  }
  if (typeof raw !== "string") {
    return [];
  }
  const text = raw.trim();
  if (text.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (Array.isArray(parsed)) {
        return readTextList(parsed);
      }
    } catch {
      // Not JSON; read it as separated text.
    }
  }
  return text.split(LIST_SEPARATOR_RE).filter((item) => item !== "");
}

/** User ABIs as `[{ "address": "0x...", "abi": [...] }]`, keyed by lower-case address. */
function parseUserAbis(
  raw: unknown
): ParseResult<Map<string, ethers.EventFragment[]>> {
  const byAddress = new Map<string, ethers.EventFragment[]>();
  if (raw === undefined || raw === null || raw === "") {
    return { success: true, value: byAddress };
  }
  let list: unknown = raw;
  if (typeof raw === "string") {
    try {
      list = JSON.parse(raw);
    } catch (error) {
      return {
        success: false,
        error: `Contract ABIs is not valid JSON: ${getErrorMessage(error)}`,
      };
    }
  }
  if (!Array.isArray(list)) {
    return {
      success: false,
      error:
        'Contract ABIs must be a JSON array like [{"address": "0x...", "abi": [...]}].',
    };
  }
  for (const [index, entry] of list.entries()) {
    const { address, abi } = (entry ?? {}) as {
      address?: unknown;
      abi?: unknown;
    };
    if (typeof address !== "string" || !EVM_ADDRESS_RE.test(address.trim())) {
      return {
        success: false,
        error: `Contract ABIs entry ${index + 1} needs an "address" with 0x and 40 hex characters.`,
      };
    }
    let parsedAbi: unknown = abi;
    if (typeof abi === "string") {
      try {
        parsedAbi = JSON.parse(abi);
      } catch {
        parsedAbi = null;
      }
    }
    if (!Array.isArray(parsedAbi)) {
      return {
        success: false,
        error: `Contract ABIs entry ${index + 1} needs an "abi" that is a JSON array.`,
      };
    }
    const key = address.trim().toLowerCase();
    byAddress.set(key, [
      ...(byAddress.get(key) ?? []),
      ...eventFragments(parsedAbi),
    ]);
  }
  return { success: true, value: byAddress };
}

export type LogFilters = {
  // Lower-case emitting addresses; empty keeps every address.
  addresses: Set<string>;
  // Event names and lower-case topic0 values; empty keeps every event.
  events: Set<string>;
};

function parseLogFilters(
  filterAddresses: unknown,
  filterEvents: unknown
): ParseResult<LogFilters> {
  const addresses = new Set<string>();
  for (const address of readTextList(filterAddresses)) {
    if (!EVM_ADDRESS_RE.test(address)) {
      return {
        success: false,
        error: `Filter addresses has an entry that is not an address: "${address.slice(0, 60)}".`,
      };
    }
    addresses.add(address.toLowerCase());
  }
  const events = new Set(
    readTextList(filterEvents).map((event) =>
      ethers.isHexString(event, 32) ? event.toLowerCase() : event
    )
  );
  return { success: true, value: { addresses, events } };
}

function resolveMaxLogs(raw: unknown): ParseResult<number> {
  if (raw === undefined || raw === null || raw === "") {
    return { success: true, value: DEFAULT_MAX_LOGS };
  }
  const parsed = typeof raw === "number" ? raw : Number(String(raw).trim());
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_LOGS_CAP) {
    return {
      success: false,
      error: `Max logs must be a whole number from 1 to ${MAX_LOGS_CAP}.`,
    };
  }
  return { success: true, value: parsed };
}

type ReceiptSettings = {
  userAbis: Map<string, ethers.EventFragment[]>;
  filters: LogFilters;
  maxLogs: number;
  lookUpUnknown: boolean;
};

export type ReceiptSettingsInput = {
  abis?: unknown;
  autoFetchAbis?: unknown;
  filterAddresses?: unknown;
  filterEvents?: unknown;
  maxLogs?: unknown;
};

export function readReceiptSettings(
  input: ReceiptSettingsInput
): ParseResult<ReceiptSettings> {
  const userAbis = parseUserAbis(input.abis);
  if (!userAbis.success) {
    return userAbis;
  }
  const filters = parseLogFilters(input.filterAddresses, input.filterEvents);
  if (!filters.success) {
    return filters;
  }
  const maxLogs = resolveMaxLogs(input.maxLogs);
  if (!maxLogs.success) {
    return maxLogs;
  }
  const lookUpUnknown = resolveSwitch(input.autoFetchAbis, AUTO_FETCH_DEFAULT);
  if (lookUpUnknown === undefined) {
    return {
      success: false,
      error: switchRefusal("Look up unknown events", input.autoFetchAbis),
    };
  }
  return {
    success: true,
    value: {
      userAbis: userAbis.value,
      filters: filters.value,
      maxLogs: maxLogs.value,
      lookUpUnknown,
    },
  };
}
