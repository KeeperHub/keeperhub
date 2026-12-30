"use client";

import { useAtom, useAtomValue } from "jotai";
import type { ReactNode } from "react";
import { useCallback, useState } from "react";
import { BILLING_OWNER_ONLY } from "@/components/billing/billing-owner-button";
import { LowLatencyUpgradeDialog } from "@/components/billing/low-latency-upgrade";
import { PlanRequiredBadge } from "@/components/hub/plan-required-badge";
import { LatencyIcon } from "@/components/workflow/start-type-label";
import { useFeatureLock } from "@/hooks/use-features";
import { STARTUP_PRESETS } from "@/lib/analytics/duration-presets";
import type { LatencyFilter } from "@/lib/analytics/runs-query";
import {
  analyticsFacetStateAtom,
  analyticsFacetsAtom,
  analyticsLatencyFiltersAtom,
  analyticsStartupFilterAtom,
} from "@/lib/atoms/analytics";
import { useActiveMember } from "@/lib/hooks/use-organization";
import { LOW_LATENCY_START_FEATURE_ID } from "@/lib/workflow/execution-priority";
import { LATENCY_NAMES } from "@/lib/workflow/run-startup";
import {
  FilterCheckbox,
  FilterPopover,
  FilterRadio,
  FilterSection,
} from "./filter-popover";
import { useLazyFacet } from "./use-lazy-facet";

/**
 * The choices after a click. Standard latency holds the missed runs too, so
 * the two are never both in the list: either one, once more, clears both.
 */
export function toggleLatency(
  chosen: LatencyFilter[],
  value: LatencyFilter
): LatencyFilter[] {
  if (value === "low-latency") {
    return chosen.includes(value)
      ? chosen.filter((entry) => entry !== value)
      : [...chosen, value];
  }
  const others = chosen.filter((entry) => entry === "low-latency");
  const isShownChecked = chosen.includes("standard") || chosen.includes(value);
  return isShownChecked ? others : [...others, value];
}

/** Whether "Low latency" opens the upgrade dialog instead of being chosen. */
export function isLowLatencyLocked(state: {
  planLacksIt: boolean;
  countsLoaded: boolean;
  count: number;
  selected: boolean;
}): boolean {
  return (
    state.planLacksIt &&
    state.countsLoaded &&
    state.count === 0 &&
    !state.selected
  );
}

/** Mounted only while the filter is open, so nothing loads before that. */
function LatencyChoices({ onUpgrade }: { onUpgrade: () => void }): ReactNode {
  const [latencies, setLatencies] = useAtom(analyticsLatencyFiltersAtom);
  const { startTypeCounts, lowLatencyMissedCount } =
    useAtomValue(analyticsFacetsAtom);
  const { startup: facetState } = useAtomValue(analyticsFacetStateAtom);
  const { locked: planLacksIt, feature } = useFeatureLock(
    LOW_LATENCY_START_FEATURE_ID
  );
  const { isOwner } = useActiveMember();

  const loaded = facetState?.loaded === true;
  const countOf = (count: number | undefined): number | undefined =>
    loaded ? (count ?? 0) : undefined;
  const isStandard = latencies.includes("standard");
  const isMissed = latencies.includes("missed");
  const locked = isLowLatencyLocked({
    planLacksIt,
    countsLoaded: loaded,
    count: startTypeCounts["low-latency"] ?? 0,
    selected: latencies.includes("low-latency"),
  });
  const choose = (value: LatencyFilter): void =>
    setLatencies((current) => toggleLatency(current, value));
  const chooseLowLatency = (): void => {
    if (!locked) {
      choose("low-latency");
    } else if (isOwner) {
      onUpgrade();
    }
  };

  return (
    <FilterSection title="Latency">
      <FilterCheckbox
        checked={latencies.includes("low-latency")}
        count={countOf(startTypeCounts["low-latency"])}
        hint={locked && !isOwner ? BILLING_OWNER_ONLY : undefined}
        icon={<LatencyIcon latency="low" />}
        label={LATENCY_NAMES.low}
        lockedBadge={
          locked && feature ? (
            <PlanRequiredBadge label="Paid plan" plan={feature.requiredPlan} />
          ) : undefined
        }
        onToggle={chooseLowLatency}
      />
      <FilterCheckbox
        checked={isStandard}
        count={countOf(startTypeCounts.standard)}
        icon={<LatencyIcon latency="standard" />}
        indeterminate={isMissed}
        label={LATENCY_NAMES.standard}
        onToggle={() => choose("standard")}
      />
      <FilterCheckbox
        checked={isStandard || isMissed}
        count={countOf(lowLatencyMissedCount)}
        indented
        label="Used instead of Low latency"
        onToggle={() => choose("missed")}
        spokenLabel="Standard latency used instead of Low latency"
      />
    </FilterSection>
  );
}

/** The Startup column's filter: which latency, and how long. Both must match. */
export function StartupFilter(): ReactNode {
  const [latencies, setLatencies] = useAtom(analyticsLatencyFiltersAtom);
  const [startup, setStartup] = useAtom(analyticsStartupFilterAtom);
  const { startup: facetState } = useAtomValue(analyticsFacetStateAtom);
  const loadCounts = useLazyFacet("startup");
  const [upgradeOpen, setUpgradeOpen] = useState(false);

  const clear = useCallback((): void => {
    setLatencies([]);
    setStartup(null);
  }, [setLatencies, setStartup]);

  return (
    <>
      <FilterPopover
        error={facetState?.error}
        label="Startup"
        onClear={clear}
        onOpen={loadCounts}
        selectedCount={latencies.length + (startup ? 1 : 0)}
      >
        <LatencyChoices onUpgrade={() => setUpgradeOpen(true)} />
        <FilterSection title="Time">
          <FilterRadio
            checked={startup === null}
            label="Any"
            onSelect={() => setStartup(null)}
          />
          {STARTUP_PRESETS.map((preset) => (
            <FilterRadio
              checked={startup === preset.id}
              key={preset.id}
              label={preset.label}
              onSelect={() =>
                setStartup((current) =>
                  current === preset.id ? null : preset.id
                )
              }
            />
          ))}
        </FilterSection>
      </FilterPopover>
      {upgradeOpen && (
        <LowLatencyUpgradeDialog onOpenChange={setUpgradeOpen} open />
      )}
    </>
  );
}
