import { Zap } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import { LATENCY_NAMES, type Latency } from "@/lib/workflow/run-startup";

/** Filled for Low latency, an outline for Standard latency, never a status colour. */
export function LatencyIcon({
  latency,
  className,
}: {
  latency: Latency;
  className?: string;
}): ReactNode {
  return (
    <Zap
      aria-hidden="true"
      className={cn(
        "size-3 shrink-0",
        latency === "low"
          ? "fill-current text-foreground"
          : "text-foreground/70",
        className
      )}
    />
  );
}

export function StartTypeLabel({
  latency,
  className,
}: {
  latency: Latency;
  className?: string;
}): ReactNode {
  return (
    <span className={cn("flex min-w-0 items-center gap-2", className)}>
      <LatencyIcon latency={latency} />
      {LATENCY_NAMES[latency]}
    </span>
  );
}
