import { buildRunsQuery, type RunsQueryInput } from "./runs-query";
import type { FacetDimension } from "./types";

/** The parts of the Analytics page that load on their own. */
export type AnalyticsPart = "cards" | "executions" | "rpc" | "runs";

export type FailureKind = "error" | "timeout" | "offline" | "refused";

export type PartFailure = {
  kind: FailureKind;
  /** It took long enough that a shorter period may help. */
  slow: boolean;
};

/** The period, project and organization an answer belongs to. */
export type AnalyticsKeys = {
  period: string;
  rpcPeriod: string;
  /** Per filter: everything its counts depend on, so not its own choice. */
  facets: Record<FacetDimension, string>;
};

const OWN_CHOICE: Record<FacetDimension, Partial<RunsQueryInput>> = {
  status: { statuses: [] },
  network: { networks: [] },
  gas: { gas: [] },
  rpc: { rpcEndpoints: [] },
  startup: { latencies: [], startup: null },
};

export function analyticsKeys(
  organizationId: string | null,
  filters: RunsQueryInput
): AnalyticsKeys {
  const key = (query: RunsQueryInput): string =>
    `${organizationId ?? ""}?${buildRunsQuery(query)}`;
  const { range, customStart, customEnd, projectId } = filters;
  const period = { range, customStart, customEnd };
  const facet = (dimension: FacetDimension): string =>
    key({ ...filters, ...OWN_CHOICE[dimension] });
  return {
    period: key({ ...period, projectId }),
    rpcPeriod: key(period),
    facets: {
      status: facet("status"),
      network: facet("network"),
      gas: facet("gas"),
      rpc: facet("rpc"),
      startup: facet("startup"),
    },
  };
}

const PART_NAMES: Record<AnalyticsPart, string> = {
  cards: "numbers",
  executions: "chart",
  rpc: "chart",
  runs: "runs",
};

const REFRESH = "click the refresh button at the top";
const REFRESH_FIRST = "Click the refresh button at the top";

/** What a part says in place of its data, one sentence per entry. */
export function failedText(
  part: AnalyticsPart,
  failure: PartFailure,
  canShorten: boolean
): [what: string, next: string] {
  const name = `The ${PART_NAMES[part]}`;
  const couldNot = `${name} could not be loaded.`;
  const orShorter =
    canShorten && (failure.slow || failure.kind === "timeout")
      ? ", or choose a shorter period"
      : "";
  switch (failure.kind) {
    case "refused":
      return [couldNot, "Reload the page to see your data."];
    case "offline":
      return [couldNot, `Check your internet connection, then ${REFRESH}.`];
    case "timeout":
      return [
        `${name} took too long to load.`,
        orShorter
          ? `${REFRESH_FIRST}${orShorter}.`
          : `${REFRESH_FIRST} to try again.`,
      ];
    default:
      return [couldNot, `${REFRESH_FIRST} to try again${orShorter}.`];
  }
}

const LIST = new Intl.ListFormat("en-US", { type: "conjunction" });

/** The message when parts keep their older data because an update failed. */
export function notUpdatedText(parts: readonly AnalyticsPart[]): string {
  const names = LIST.format(parts.map((part) => `the ${PART_NAMES[part]}`));
  return `${names.charAt(0).toUpperCase()}${names.slice(1)} could not be updated.`;
}
