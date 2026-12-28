"use client";

import { useState } from "react";
import { toast } from "sonner";
import { cancelSubscription } from "@/components/billing/pricing-table/utils";
import { Button } from "@/components/ui/button";
import { SettingsCard } from "../section";

const dateFormat = new Intl.DateTimeFormat("en-US", {
  dateStyle: "long",
  timeZone: "UTC",
});

/** The Owner ends a subscription left over from a trial nobody paid for. */
export function UnpaidSubscription({
  onEnded,
}: {
  onEnded: () => Promise<void>;
}): React.ReactElement {
  const [ending, setEnding] = useState(false);

  const end = async (): Promise<void> => {
    setEnding(true);
    try {
      const { success, periodEnd } = await cancelSubscription();
      if (success) {
        // It was paid after all: then it runs until the end of the period.
        toast.success(
          periodEnd
            ? `The subscription ends on ${dateFormat.format(new Date(periodEnd))}.`
            : "The unpaid subscription was ended."
        );
        await onEnded();
      }
    } catch {
      toast.error("Failed to end the subscription");
    } finally {
      setEnding(false);
    }
  };

  return (
    <SettingsCard
      description="A subscription from a trial is still open, although nobody paid for it. You are on the Free plan. End it so that it cannot be charged."
      title="Unpaid subscription"
    >
      <Button disabled={ending} onClick={end} size="sm" variant="outline">
        {ending ? "Ending..." : "End unpaid subscription"}
      </Button>
    </SettingsCard>
  );
}
