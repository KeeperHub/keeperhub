"use client";

import { useAtom, useAtomValue, useSetAtom } from "jotai";
import { Search } from "lucide-react";
import type { ReactNode } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  EXECUTION_PRESETS,
  type ExecutionPresetId,
} from "@/lib/analytics/duration-presets";
import {
  KEEPERHUB_ENDPOINT_LABEL,
  REMOVED_CONFIG_LABEL,
} from "@/lib/analytics/rpc-usage-shape";
import { ERROR_KINDS, STATUS_DISPLAY } from "@/lib/analytics/status-display";
import type {
  GasSpend,
  NormalizedStatus,
  RunSource,
} from "@/lib/analytics/types";
import {
  analyticsClearRunFiltersAtom,
  analyticsExecutionFilterAtom,
  analyticsFacetStateAtom,
  analyticsFacetsAtom,
  analyticsGasFiltersAtom,
  analyticsHasRunFiltersAtom,
  analyticsNetworkFiltersAtom,
  analyticsRpcEndpointFiltersAtom,
  analyticsSearchAtom,
  analyticsSourceFiltersAtom,
  analyticsStatusFiltersAtom,
} from "@/lib/atoms/analytics";
import { sortChainsByName } from "@/lib/chains/sort-chains";
import {
  ChainDisplayProvider,
  useChainDisplay,
} from "@/lib/hooks/use-chain-display";
import { RpcOrigin } from "@/lib/rpc/engine/types";
import { FilterCheckbox, FilterPopover, FilterRadio } from "./filter-popover";
import { StartupFilter } from "./startup-filter";
import { useLazyFacet } from "./use-lazy-facet";

type StatusGroup = {
  key: string;
  /** The name of a group of several; one status goes by its own word. */
  label: string;
  members: Array<{
    value: NormalizedStatus;
    hint?: string;
    description?: string;
  }>;
};

function singleStatus(value: NormalizedStatus): StatusGroup {
  return {
    key: value,
    label: STATUS_DISPLAY[value].label,
    members: [{ value }],
  };
}

// Ordered by how often a reader reaches for them: the healthy case, then what
// is still in flight, then the failures with their kinds nested under
// one parent so all of them can be selected in a single click.
const STATUS_GROUPS: StatusGroup[] = [
  singleStatus("success"),
  {
    key: "in-flight",
    label: "In flight",
    members: [{ value: "pending" }, { value: "running" }],
  },
  {
    key: "errors",
    label: "Errors",
    members: [...ERROR_KINDS],
  },
  singleStatus("cancelled"),
  singleStatus("skipped"),
  singleStatus("not_landed"),
];

const SOURCE_OPTIONS: Array<{ value: RunSource; label: string }> = [
  { value: "workflow", label: "Workflow" },
  { value: "direct", label: "Direct" },
];

const SEARCH_DEBOUNCE_MS = 300;

function toggle<T>(values: T[], value: T): T[] {
  return values.includes(value)
    ? values.filter((entry) => entry !== value)
    : [...values, value];
}

function StatusFilter(): ReactNode {
  const [statuses, setStatuses] = useAtom(analyticsStatusFiltersAtom);
  const facets = useAtomValue(analyticsFacetsAtom).statusCounts;
  const { status: facetState } = useAtomValue(analyticsFacetStateAtom);
  const isCounted = facetState?.loaded === true;
  const retry = useLazyFacet("status");

  const toggleMember = useCallback(
    (value: NormalizedStatus): void => {
      setStatuses((current) => toggle(current, value));
    },
    [setStatuses]
  );

  const toggleGroup = useCallback(
    (group: StatusGroup): void => {
      const members = group.members.map((member) => member.value);
      setStatuses((current) => {
        const allOn = members.every((value) => current.includes(value));
        if (allOn) {
          return current.filter((value) => !members.includes(value));
        }
        return [...new Set([...current, ...members])];
      });
    },
    [setStatuses]
  );

  const clear = useCallback((): void => setStatuses([]), [setStatuses]);

  const selectAll = useCallback((): void => {
    setStatuses(
      STATUS_GROUPS.flatMap((group) =>
        group.members.map((member) => member.value)
      )
    );
  }, [setStatuses]);

  return (
    <FilterPopover
      error={facetState?.error}
      label="Status"
      onClear={clear}
      onRetry={retry}
      onSelectAll={selectAll}
      selectedCount={statuses.length}
    >
      {STATUS_GROUPS.map((group) => {
        const members = group.members.map((member) => member.value);
        const selected = members.filter((value) => statuses.includes(value));
        const groupCount = members.reduce(
          (sum, value) => sum + (facets[value] ?? 0),
          0
        );
        return (
          <div key={group.key}>
            <FilterCheckbox
              checked={selected.length === members.length}
              count={isCounted ? groupCount : undefined}
              dot={
                members.length === 1
                  ? STATUS_DISPLAY[members[0]].dot
                  : undefined
              }
              indeterminate={
                selected.length > 0 && selected.length < members.length
              }
              label={group.label}
              onToggle={() => toggleGroup(group)}
            />
            {group.members.length > 1 &&
              group.members.map((member) => (
                <FilterCheckbox
                  checked={statuses.includes(member.value)}
                  count={isCounted ? (facets[member.value] ?? 0) : undefined}
                  description={member.description}
                  dot={STATUS_DISPLAY[member.value].dot}
                  hint={member.hint}
                  indented
                  key={member.value}
                  label={STATUS_DISPLAY[member.value].label}
                  onToggle={() => toggleMember(member.value)}
                />
              ))}
          </div>
        );
      })}
    </FilterPopover>
  );
}

function SourceFilter(): ReactNode {
  const [sources, setSources] = useAtom(analyticsSourceFiltersAtom);
  const clear = useCallback((): void => setSources([]), [setSources]);
  const selectAll = useCallback(
    (): void => setSources(SOURCE_OPTIONS.map((option) => option.value)),
    [setSources]
  );

  return (
    <FilterPopover
      label="Source"
      onClear={clear}
      onSelectAll={selectAll}
      selectedCount={sources.length}
    >
      {SOURCE_OPTIONS.map((option) => (
        <FilterCheckbox
          checked={sources.includes(option.value)}
          key={option.value}
          label={option.label}
          onToggle={() =>
            setSources((current) => toggle(current, option.value))
          }
        />
      ))}
    </FilterPopover>
  );
}

function NetworkFilter(): ReactNode {
  const [networks, setNetworks] = useAtom(analyticsNetworkFiltersAtom);
  const counts = useAtomValue(analyticsFacetsAtom).networkCounts;
  const loadCounts = useLazyFacet("network");
  const facetState = useAtomValue(analyticsFacetStateAtom).network;
  const isCounted = facetState?.loaded === true;
  const chains = useChainDisplay();
  const clear = useCallback((): void => setNetworks([]), [setNetworks]);

  // Every chain the window's runs touched, not only the ones that spent gas.
  // Sourcing these from the gas breakdown meant a chain the org merely reads
  // on, or whose gas was never recorded, was missing from the filter entirely.
  // Ordered through the comparator the chain picker on a web3 node shares.
  const options = useMemo(
    () =>
      sortChainsByName(
        // Until the counts are there, only what is chosen, to be able to undo it.
        (isCounted
          ? Object.entries(counts)
          : networks.map((network) => [network, undefined] as const)
        ).map(([network, count]) => ({
          value: network,
          label: chains.name(network),
          count,
        })),
        (option) => option.label
      ),
    [counts, isCounted, networks, chains]
  );

  const selectAll = useCallback(
    (): void => setNetworks(options.map((option) => option.value)),
    [setNetworks, options]
  );

  return (
    <FilterPopover
      error={facetState?.error}
      label="Network"
      onClear={clear}
      onOpen={loadCounts}
      onSelectAll={isCounted && options.length > 0 ? selectAll : undefined}
      selectedCount={networks.length}
    >
      {isCounted && options.length === 0 ? (
        <p className="px-2 py-3 text-center text-foreground/70 text-xs">
          No networks in this period
        </p>
      ) : null}
      {isCounted || facetState?.error ? null : (
        <p className="px-2 py-3 text-center text-foreground/70 text-xs">
          Loading networks...
        </p>
      )}
      {options.map((option) => (
        <FilterCheckbox
          checked={networks.includes(option.value)}
          count={option.count}
          key={option.value}
          label={option.label}
          onToggle={() =>
            setNetworks((current) => toggle(current, option.value))
          }
        />
      ))}
    </FilterPopover>
  );
}

const RPC_ORIGINS: ReadonlySet<string> = new Set(Object.values(RpcOrigin));

/**
 * Which endpoints served a run: any of the organization's, one of its configs
 * nested under them, or KeeperHub's. A run that used both shows under both.
 */
function RpcEndpointFilter(): ReactNode {
  const [endpoints, setEndpoints] = useAtom(analyticsRpcEndpointFiltersAtom);
  const facets = useAtomValue(analyticsFacetsAtom);
  const loadCounts = useLazyFacet("rpc");
  const facetState = useAtomValue(analyticsFacetStateAtom).rpc;
  const isCounted = facetState?.loaded === true;
  const clear = useCallback((): void => setEndpoints([]), [setEndpoints]);
  const selectAll = useCallback(
    (): void => setEndpoints([RpcOrigin.ORG, RpcOrigin.PLATFORM]),
    [setEndpoints]
  );

  const configs = useMemo(
    () =>
      Object.entries(isCounted ? facets.rpcEndpointCounts : {})
        .filter(([endpoint]) => !RPC_ORIGINS.has(endpoint))
        .map(([endpoint, count]) => ({
          value: endpoint,
          label: facets.rpcConfigNames[endpoint] ?? REMOVED_CONFIG_LABEL,
          count,
        }))
        .sort((a, b) => a.label.localeCompare(b.label)),
    [facets, isCounted]
  );

  const toggleEndpoint = (value: string): void =>
    setEndpoints((current) => toggle(current, value));

  return (
    <FilterPopover
      error={facetState?.error}
      label="RPC endpoint"
      onClear={clear}
      onOpen={loadCounts}
      onSelectAll={selectAll}
      selectedCount={endpoints.length}
    >
      <FilterCheckbox
        checked={endpoints.includes(RpcOrigin.ORG)}
        count={isCounted ? facets.rpcEndpointCounts[RpcOrigin.ORG] : undefined}
        label="Your endpoints"
        onToggle={() => toggleEndpoint(RpcOrigin.ORG)}
      />
      {configs.map((config) => (
        <FilterCheckbox
          checked={endpoints.includes(config.value)}
          count={config.count}
          indented
          key={config.value}
          label={config.label}
          onToggle={() => toggleEndpoint(config.value)}
        />
      ))}
      <FilterCheckbox
        checked={endpoints.includes(RpcOrigin.PLATFORM)}
        count={
          isCounted ? facets.rpcEndpointCounts[RpcOrigin.PLATFORM] : undefined
        }
        label={KEEPERHUB_ENDPOINT_LABEL}
        onToggle={() => toggleEndpoint(RpcOrigin.PLATFORM)}
      />
    </FilterPopover>
  );
}

// Grouped like the statuses: one click for "it cost something", with who paid
// nested under it. Sponsored and wallet overlap on a run that started sponsored
// and fell back, which is why they are separate ticks rather than a toggle.
const GAS_GROUPS: Array<{
  key: string;
  label: string;
  members: Array<{ value: GasSpend; label: string }>;
}> = [
  {
    key: "spent",
    label: "Used gas",
    members: [
      { value: "sponsored", label: "Sponsored" },
      { value: "wallet", label: "Wallet paid" },
    ],
  },
  {
    key: "free",
    label: "No gas",
    members: [{ value: "free", label: "No gas" }],
  },
];

const ALL_GAS: GasSpend[] = GAS_GROUPS.flatMap((group) =>
  group.members.map((member) => member.value)
);

function GasFilter(): ReactNode {
  const [gas, setGas] = useAtom(analyticsGasFiltersAtom);
  const counts = useAtomValue(analyticsFacetsAtom).gasCounts;
  const loadCounts = useLazyFacet("gas");
  const facetState = useAtomValue(analyticsFacetStateAtom).gas;
  const isCounted = facetState?.loaded === true;
  const clear = useCallback((): void => setGas([]), [setGas]);
  const selectAll = useCallback((): void => setGas(ALL_GAS), [setGas]);

  const toggleGroup = useCallback(
    (members: GasSpend[]): void => {
      setGas((current) => {
        const allOn = members.every((value) => current.includes(value));
        if (allOn) {
          return current.filter((value) => !members.includes(value));
        }
        return [...new Set([...current, ...members])];
      });
    },
    [setGas]
  );

  return (
    <FilterPopover
      error={facetState?.error}
      label="Gas"
      onClear={clear}
      onOpen={loadCounts}
      onSelectAll={selectAll}
      selectedCount={gas.length}
    >
      {GAS_GROUPS.map((group) => {
        const members = group.members.map((member) => member.value);
        const selected = members.filter((value) => gas.includes(value));
        return (
          <div key={group.key}>
            <FilterCheckbox
              checked={selected.length === members.length}
              count={
                isCounted
                  ? members.reduce(
                      (sum, value) => sum + (counts[value] ?? 0),
                      0
                    )
                  : undefined
              }
              indeterminate={
                selected.length > 0 && selected.length < members.length
              }
              label={group.label}
              onToggle={() => toggleGroup(members)}
            />
            {group.members.length > 1 &&
              group.members.map((member) => (
                <FilterCheckbox
                  checked={gas.includes(member.value)}
                  count={isCounted ? (counts[member.value] ?? 0) : undefined}
                  indented
                  key={member.value}
                  label={member.label}
                  onToggle={() =>
                    setGas((current) => toggle(current, member.value))
                  }
                />
              ))}
          </div>
        );
      })}
    </FilterPopover>
  );
}

function ExecutionFilter(): ReactNode {
  const [execution, setExecution] = useAtom(analyticsExecutionFilterAtom);
  const clear = useCallback((): void => setExecution(null), [setExecution]);

  const select = useCallback(
    (id: ExecutionPresetId): void => {
      setExecution((current) => (current === id ? null : id));
    },
    [setExecution]
  );

  return (
    <FilterPopover
      label="Execution"
      onClear={clear}
      selectedCount={execution ? 1 : 0}
    >
      <FilterRadio checked={execution === null} label="Any" onSelect={clear} />
      {EXECUTION_PRESETS.map((preset) => (
        <FilterRadio
          checked={execution === preset.id}
          key={preset.id}
          label={preset.label}
          onSelect={() => select(preset.id)}
        />
      ))}
    </FilterPopover>
  );
}

function SearchBox(): ReactNode {
  const [search, setSearch] = useAtom(analyticsSearchAtom);
  const [draft, setDraft] = useState(search);
  const pushed = useRef(search);

  // Typing narrows a server-side query now, so hold the keystrokes back until
  // the reader pauses rather than refetching the listing on every character.
  useEffect(() => {
    if (draft === search) {
      return;
    }
    const timer = setTimeout(() => {
      pushed.current = draft;
      setSearch(draft);
    }, SEARCH_DEBOUNCE_MS);
    return (): void => clearTimeout(timer);
  }, [draft, search, setSearch]);

  // Someone else cleared the term (the chip, or Clear all), so follow it.
  useEffect(() => {
    if (search !== pushed.current) {
      pushed.current = search;
      setDraft(search);
    }
  }, [search]);

  return (
    <div className="relative w-56">
      <Search className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-foreground/70" />
      <Input
        className="h-8 pl-9 text-sm placeholder:text-foreground/70"
        onChange={(e) => setDraft(e.target.value)}
        placeholder="Search name or run id..."
        value={draft}
      />
    </div>
  );
}

/**
 * One control to drop every narrowing at once. The dropdown triggers already
 * show what is selected, so there is no chip row restating it; this is only the
 * escape hatch out of a combination.
 */
function ClearAllButton(): ReactNode {
  const active = useAtomValue(analyticsHasRunFiltersAtom);
  const clearAll = useSetAtom(analyticsClearRunFiltersAtom);

  if (!active) {
    return null;
  }

  return (
    <Button
      className="h-8 px-2 text-foreground/70 text-xs"
      onClick={clearAll}
      size="sm"
      variant="ghost"
    >
      Clear all
    </Button>
  );
}

export function RunsFilters(): ReactNode {
  return (
    <ChainDisplayProvider>
      <div className="flex flex-wrap items-center gap-2">
        <SearchBox />
        <div className="h-5 w-px bg-border" />
        <StatusFilter />
        <SourceFilter />
        <StartupFilter />
        <ExecutionFilter />
        <NetworkFilter />
        <RpcEndpointFilter />
        <GasFilter />
        <ClearAllButton />
      </div>
    </ChainDisplayProvider>
  );
}
