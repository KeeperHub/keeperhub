import { START_TYPES, type StartType } from "@/lib/workflow/start-type";
import { FAILURE_KINDS } from "./failure-kinds";
import type {
  GasSpend,
  NormalizedStatus,
  RunQueryFilters,
  RunSource,
} from "./types";

/** The statuses a run list can be filtered by, failure kinds included. */
export const RUN_FILTER_STATUSES: readonly NormalizedStatus[] = [
  "pending",
  "running",
  "success",
  ...FAILURE_KINDS.map((kind) => kind.status),
  "skipped",
  "not_landed",
  "cancelled",
];

const VALID_STATUSES = new Set<NormalizedStatus>(RUN_FILTER_STATUSES);

const VALID_SOURCES = new Set<RunSource>(["workflow", "direct"]);

const VALID_GAS = new Set<GasSpend>(["sponsored", "wallet", "free"]);

// A search long enough to be a run id is as long as a search ever needs to be,
// and the cap keeps an ILIKE pattern from being handed an arbitrary payload.
const MAX_SEARCH_LENGTH = 128;

// Config ids and origins are short; anything longer cannot match one.
const MAX_ID_LENGTH = 64;

function parseNonNegativeInt(raw: string | null): number | undefined {
  // A blank value is absent, not zero. Number("") and Number("   ") are both
  // 0, so `?durationMax=` read as durationMaxMs 0 and filtered on
  // `duration < 0`, which matches nothing.
  if (raw === null || raw.trim() === "") {
    return undefined;
  }
  // Same rule the route applies to page and limit: the string has to round-trip,
  // or the value is not the one the caller wrote. Number() reads "0x10" as 16.
  const value = Number.parseInt(raw, 10);
  if (Number.isNaN(value) || String(value) !== raw.trim() || value < 0) {
    return undefined;
  }
  return value;
}

/** Query parameter and filter of every bound, in milliseconds. */
const BOUNDS = [
  ["durationMin", "durationMinMs"],
  ["durationMax", "durationMaxMs"],
  ["startupMin", "startupMinMs"],
  ["startupMax", "startupMaxMs"],
  ["executionMin", "executionMinMs"],
  ["executionMax", "executionMaxMs"],
] as const;

/**
 * Read the run filters off a request's query string. Every dimension is
 * repeatable (`?status=error&status=system_error`), so a single value still
 * parses the way it always did.
 */
export function parseRunFilters(params: URLSearchParams): RunQueryFilters {
  const statuses = params
    .getAll("status")
    .filter((value): value is NormalizedStatus =>
      VALID_STATUSES.has(value as NormalizedStatus)
    );
  const sources = params
    .getAll("source")
    .filter((value): value is RunSource =>
      VALID_SOURCES.has(value as RunSource)
    );
  const networks = params.getAll("network").filter((value) => value.length > 0);
  const rpcEndpoints = params
    .getAll("rpcEndpoint")
    .filter((value) => value.length > 0 && value.length <= MAX_ID_LENGTH);
  const gas = params
    .getAll("gas")
    .filter((value): value is GasSpend => VALID_GAS.has(value as GasSpend));
  const startTypes = params
    .getAll("startType")
    .filter((value): value is StartType =>
      START_TYPES.includes(value as StartType)
    );
  const search = params.get("search")?.trim().slice(0, MAX_SEARCH_LENGTH);

  return {
    ...(statuses.length > 0 ? { statuses: [...new Set(statuses)] } : {}),
    ...(sources.length > 0 ? { sources: [...new Set(sources)] } : {}),
    ...(networks.length > 0 ? { networks: [...new Set(networks)] } : {}),
    ...(rpcEndpoints.length > 0
      ? { rpcEndpoints: [...new Set(rpcEndpoints)] }
      : {}),
    ...(gas.length > 0 ? { gas: [...new Set(gas)] } : {}),
    ...(startTypes.length > 0 ? { startTypes: [...new Set(startTypes)] } : {}),
    ...(params.get("lowLatencyMissed") === "true"
      ? { lowLatencyMissed: true }
      : {}),
    ...Object.fromEntries(
      BOUNDS.flatMap(([param, filter]) => {
        const value = parseNonNegativeInt(params.get(param));
        return value === undefined ? [] : [[filter, value]];
      })
    ),
    ...(search ? { search } : {}),
  };
}
