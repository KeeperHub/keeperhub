"use client";

import { Gem } from "lucide-react";
import { type ReactNode, useState } from "react";
import { useFeatureLock } from "@/hooks/use-features";
import { useActiveMember } from "@/lib/hooks/use-organization";
import {
  LOW_LATENCY_START_FEATURE_ID,
  LOW_LATENCY_TRIGGER_TYPES,
  listWithAnd,
} from "@/lib/workflow/execution-priority";
import { BillingOwnerButton } from "./billing-owner-button";
import { FeatureUpgradeDialog } from "./feature-upgrade-dialog";

const UPGRADE_TEXT = `Low latency starts a run on a warm runner, one that is already running, when one is available. Only the runner start gets shorter. After the upgrade, turn it on in each workflow's trigger, under Startup Priority. It works for ${listWithAnd(LOW_LATENCY_TRIGGER_TYPES)} triggers, and your organization can use a share of the warm runners each minute.`;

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

/** "Get Low latency" or "Upgrade", with the gem and its dialog. */
export function LowLatencyUpgradeButton({
  label,
}: {
  label: "Get Low latency" | "Upgrade";
}): ReactNode {
  const [open, setOpen] = useState(false);
  const { isOwner } = useActiveMember();
  return (
    <>
      <BillingOwnerButton
        aria-label={label === "Upgrade" ? "Upgrade to use Low latency" : label}
        canManageBilling={isOwner}
        onClick={() => setOpen(true)}
        size="xs"
        type="button"
        variant="outline"
      >
        <Gem
          aria-hidden="true"
          className="size-3 text-[var(--color-text-accent)]"
        />
        {label}
      </BillingOwnerButton>
      <LowLatencyUpgradeDialog onOpenChange={setOpen} open={open} />
    </>
  );
}
