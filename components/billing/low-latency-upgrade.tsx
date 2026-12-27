"use client";

import { Gem } from "lucide-react";
import { type ReactNode, useState } from "react";
import { StartTypeLabel } from "@/components/workflow/start-type-label";
import { useFeatureLock } from "@/hooks/use-features";
import { useActiveMember } from "@/lib/hooks/use-organization";
import {
  LOW_LATENCY_START_FEATURE_ID,
  LOW_LATENCY_TRIGGER_TYPES,
  listWithAnd,
} from "@/lib/workflow/execution-priority";
import { BillingOwnerButton } from "./billing-owner-button";
import { FeatureUpgradeDialog } from "./feature-upgrade-dialog";

const UPGRADE_TEXT = `Low latency starts a run on a warm runner, one that is already running, when one is available. The runner is then usually ready in under 1 second instead of 10-20 seconds. Trigger delay and queue stay the same. After the upgrade, set Startup latency to Low latency in each workflow's trigger, if it is not set yet. It works for ${listWithAnd(LOW_LATENCY_TRIGGER_TYPES)} triggers, and your organization has a limited number of Low latency runs each minute.`;

export function LowLatencyUpgradeDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}): ReactNode {
  const { feature } = useFeatureLock(LOW_LATENCY_START_FEATURE_ID);
  return (
    <FeatureUpgradeDialog
      actionLabel="Upgrade"
      description={UPGRADE_TEXT}
      feature={feature ?? null}
      onOpenChange={onOpenChange}
      open={open}
      title="Low latency requires a paid plan"
    />
  );
}

/** "Get Low latency", with the gem, the filled bolt and its dialog. */
export function LowLatencyUpgradeButton(): ReactNode {
  const [open, setOpen] = useState(false);
  const { isOwner } = useActiveMember();
  return (
    <>
      <BillingOwnerButton
        canManageBilling={isOwner}
        className="gap-1"
        onClick={() => setOpen(true)}
        size="xs"
        type="button"
        variant="outline"
      >
        <Gem
          aria-hidden="true"
          className="size-3 text-[var(--color-text-accent)]"
        />
        Get <StartTypeLabel className="gap-1" latency="low" />
      </BillingOwnerButton>
      <LowLatencyUpgradeDialog onOpenChange={setOpen} open={open} />
    </>
  );
}
