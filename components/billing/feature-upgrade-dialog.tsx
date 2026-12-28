"use client";

import { ExternalLink, Gem } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import type { FeatureDefinition } from "@/lib/features";

type FeatureUpgradeDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  feature: FeatureDefinition | null;
  /** Texts that replace the ones made from the feature and its plan. */
  title?: string;
  description?: string;
  actionLabel?: string;
};

const PLAN_LABELS: Record<string, string> = {
  pro: "Pro",
  business: "Business",
  enterprise: "Enterprise",
};

const PRICING_URL = "https://keeperhub.com/pricing";

export function FeatureUpgradeDialog({
  open,
  onOpenChange,
  feature,
  title,
  description,
  actionLabel,
}: FeatureUpgradeDialogProps): React.ReactElement | null {
  if (!feature) {
    return null;
  }

  const planLabel = PLAN_LABELS[feature.requiredPlan] ?? feature.requiredPlan;
  const headline = title ?? `${feature.name} requires ${planLabel}`;

  return (
    <Dialog onOpenChange={onOpenChange} open={open}>
      <DialogContent>
        <DialogHeader>
          <div className="flex items-center gap-2 px-6 sm:px-0">
            <Gem className="size-5 shrink-0 text-[var(--color-text-accent)]" />
            <DialogTitle>{headline}</DialogTitle>
          </div>
          <DialogDescription className="text-foreground/70">
            {description ?? feature.upgradeCta ?? feature.description}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button onClick={() => onOpenChange(false)} variant="ghost">
            Not now
          </Button>
          <Button asChild>
            <a
              href={PRICING_URL}
              onClick={() => onOpenChange(false)}
              rel="noopener noreferrer"
              target="_blank"
            >
              {actionLabel ?? `Upgrade to ${planLabel}`}
              <ExternalLink aria-hidden="true" className="size-3.5" />
            </a>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
