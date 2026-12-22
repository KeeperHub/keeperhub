import type { WalletPlanState } from "@/lib/org-wallets/workflow-wallet-shared";
import { cn } from "@/lib/utils";

type PlanView = { canChange: boolean; planState: WalletPlanState };

/** Whether the screen may offer a change: the server refuses every one while the plan cannot be read. */
export function walletsEditable(view: PlanView): boolean {
  return view.canChange && view.planState !== "unknown";
}

/** Why wallet choices are limited, for those who could otherwise change them. */
export function WalletPlanNote({
  view,
  className,
}: {
  view: PlanView;
  className?: string;
}): React.ReactElement | null {
  if (!view.canChange || view.planState === "open") {
    return null;
  }
  return (
    <p className={cn("text-muted-foreground text-xs", className)}>
      {view.planState === "unknown"
        ? "Your plan could not be checked, so wallets cannot be changed right now. Try again in a moment."
        : "Off the Enterprise plan, a workflow can keep its wallets, move to the primary wallet or drop its fallback."}
    </p>
  );
}
