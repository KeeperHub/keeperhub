import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/** The line of figures above a chart. */
export function TotalsLine({
  children,
  className,
  testId,
}: {
  children: ReactNode;
  className?: string;
  testId: string;
}): ReactNode {
  return (
    <div
      className={cn(
        "flex flex-wrap gap-x-3 gap-y-1 text-muted-foreground text-xs",
        className
      )}
      data-testid={testId}
    >
      {children}
    </div>
  );
}

export type LegendEntry = {
  name: string;
  color: string;
  /** The series' own figure, after its name. */
  value?: string;
};

export function ChartLegend({
  entries,
  className,
}: {
  entries: readonly LegendEntry[];
  className?: string;
}): ReactNode {
  return (
    <div
      className={cn(
        "flex items-center gap-4 text-muted-foreground text-xs",
        className
      )}
    >
      {entries.map((entry) => (
        <span className="flex items-center gap-1.5" key={entry.name}>
          <LegendDot color={entry.color} />
          {entry.name}
          {entry.value ? (
            <span className="font-semibold text-foreground">{entry.value}</span>
          ) : null}
        </span>
      ))}
    </div>
  );
}

export function LegendDot({ color }: { color: string }): ReactNode {
  return (
    <span
      className="inline-block size-2 shrink-0 rounded-full"
      style={{ backgroundColor: color }}
    />
  );
}
