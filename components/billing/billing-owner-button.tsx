"use client";

import type { ComponentProps, ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { TapTooltip } from "@/components/ui/explained-text";
import { cn } from "@/lib/utils";

export const BILLING_OWNER_ONLY =
  "Only organization owners can upgrade the plan.";

/** A button only people who manage billing can use; others are told why not. */
export function BillingOwnerButton({
  canManageBilling,
  className,
  ...props
}: ComponentProps<typeof Button> & {
  canManageBilling: boolean;
}): ReactNode {
  if (canManageBilling) {
    return <Button className={className} {...props} />;
  }
  // Not `disabled`: it has to take focus and taps to explain itself.
  return (
    <TapTooltip text={BILLING_OWNER_ONLY}>
      <Button
        {...props}
        aria-disabled="true"
        className={cn("cursor-not-allowed opacity-50", className)}
        onClick={undefined}
      />
    </TapTooltip>
  );
}
