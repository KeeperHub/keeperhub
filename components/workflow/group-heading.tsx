import { ChevronDown, ChevronRight } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/** The arrow of a group, step or iteration: 14px at the left edge. */
export function GroupArrow({ isOpen }: { isOpen: boolean }): ReactNode {
  const Arrow = isOpen ? ChevronDown : ChevronRight;
  return (
    <Arrow aria-hidden="true" className="size-3.5 shrink-0 text-foreground/70" />
  );
}

/** A group's heading: arrow, name, value. Without onToggle it is grey and cannot open. */
export function GroupHeading({
  name,
  value,
  spokenValue,
  valueClassName,
  isOpen = false,
  onToggle,
}: {
  name: string;
  value: ReactNode;
  /** What screen readers hear instead of a value that counts up. */
  spokenValue?: string;
  valueClassName?: string;
  isOpen?: boolean;
  onToggle?: () => void;
}): ReactNode {
  const content = (
    <>
      <span className={cn("shrink-0 text-sm", onToggle && "font-semibold")}>{name}</span>
      <span
        aria-hidden={spokenValue ? true : undefined}
        className={cn(
          "ml-auto shrink-0 text-xs tabular-nums",
          valueClassName
        )}
      >
        {value}
      </span>
      {spokenValue && <span className="sr-only">{spokenValue}</span>}
    </>
  );
  if (!onToggle) {
    return (
      <div className="flex min-h-8 items-center gap-2 pl-5.5 text-foreground/70">
        {content}
      </div>
    );
  }
  return (
    <button
      aria-expanded={isOpen}
      className="flex min-h-8 w-full items-center gap-2 text-left transition-colors hover:opacity-80"
      onClick={onToggle}
      type="button"
    >
      <GroupArrow isOpen={isOpen} />
      {content}
    </button>
  );
}
