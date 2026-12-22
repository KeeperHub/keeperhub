"use client";

import { Check, ChevronDown } from "lucide-react";
import type { ReactNode } from "react";
import { useCallback } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

type FilterPopoverProps = {
  label: string;
  /** Number of values held in this dimension; 0 renders no badge. */
  selectedCount: number;
  onClear: () => void;
  /** Omitted by a single-choice dimension, which has nothing to select all of. */
  onSelectAll?: () => void;
  /** Fired when the panel opens, for counts too expensive to load eagerly. */
  onOpen?: () => void;
  children: ReactNode;
};

/** A filter dimension: a trigger showing how many values it holds, and a panel. */
export function FilterPopover({
  label,
  selectedCount,
  onClear,
  onSelectAll,
  onOpen,
  children,
}: FilterPopoverProps): ReactNode {
  const slug = label.toLowerCase().replace(/\s+/g, "-");
  // Only the opening edge asks: closing the panel must not spend another query.
  const handleOpenChange = useCallback(
    (open: boolean): void => {
      if (open) {
        onOpen?.();
      }
    },
    [onOpen]
  );
  return (
    <Popover onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <Button
          className={cn(
            "h-8 gap-1.5 px-2.5 text-xs",
            selectedCount > 0 && "border-primary/40"
          )}
          data-testid={`filter-${slug}`}
          size="sm"
          variant="outline"
        >
          {label}
          {selectedCount > 0 && (
            <Badge className="h-4 px-1 text-[10px]" variant="secondary">
              {selectedCount}
            </Badge>
          )}
          <ChevronDown className="size-3.5 text-muted-foreground" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="w-64 p-0"
        data-testid={`filter-${slug}-panel`}
      >
        <div className="max-h-80 overflow-y-auto p-1.5">{children}</div>
        <div className="flex items-center justify-between border-t px-2 py-1.5">
          <span className="text-[11px] text-muted-foreground">
            {selectedCount > 0 ? `${selectedCount} selected` : "Showing all"}
          </span>
          <div className="flex items-center gap-1">
            {onSelectAll ? (
              <Button
                className="h-6 px-2 text-xs"
                onClick={onSelectAll}
                size="sm"
                variant="ghost"
              >
                Select all
              </Button>
            ) : null}
            <Button
              className="h-6 px-2 text-xs"
              disabled={selectedCount === 0}
              onClick={onClear}
              size="sm"
              variant="ghost"
            >
              Clear
            </Button>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}

type FilterCheckboxProps = {
  label: string;
  /** Tailwind background class for the status swatch, when the row has one. */
  dot?: string;
  count?: number;
  checked: boolean;
  /** Some but not all of a group's members are selected. */
  indeterminate?: boolean;
  indented?: boolean;
  /** A few words under the label, so the row explains itself without hover (phones). */
  hint?: string;
  /** What the row means in full, shown on hover or focus. */
  description?: string;
  onToggle: () => void;
};

/** One filter row's look; failure alerts' kinds list shares it. */
export const FILTER_ROW_CLASS =
  "flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs";

export function FilterCheckbox({
  label,
  dot,
  count,
  checked,
  indeterminate = false,
  indented = false,
  hint,
  description,
  onToggle,
}: FilterCheckboxProps): ReactNode {
  const row = (
    <button
      className={cn(FILTER_ROW_CLASS, "hover:bg-accent", indented && "pl-7")}
      onClick={onToggle}
      type="button"
    >
      <Checkbox
        checked={indeterminate ? "indeterminate" : checked}
        className="pointer-events-none"
        tabIndex={-1}
      />
      {dot ? (
        <span className={cn("size-2 shrink-0 rounded-full", dot)} />
      ) : null}
      <span
        className={cn(
          "flex min-w-0 flex-1 flex-col",
          !indented && "font-medium"
        )}
      >
        {label}
        {hint ? (
          <span className="text-[11px] text-muted-foreground">{hint}</span>
        ) : null}
      </span>
      {count !== undefined && (
        <span className="text-[11px] text-muted-foreground tabular-nums">
          {count}
        </span>
      )}
    </button>
  );
  if (!description) {
    return row;
  }
  return (
    <Tooltip delayDuration={400}>
      <TooltipTrigger asChild>{row}</TooltipTrigger>
      <TooltipContent
        className="max-w-[min(20rem,var(--radix-tooltip-content-available-width))]"
        collisionPadding={8}
        side="right"
      >
        {description}
      </TooltipContent>
    </Tooltip>
  );
}

type FilterRadioProps = {
  label: string;
  checked: boolean;
  onSelect: () => void;
};

export function FilterRadio({
  label,
  checked,
  onSelect,
}: FilterRadioProps): ReactNode {
  return (
    <button
      className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs hover:bg-accent"
      onClick={onSelect}
      type="button"
    >
      <Check
        className={cn("size-3.5", checked ? "opacity-100" : "opacity-0")}
      />
      <span className="flex-1">{label}</span>
    </button>
  );
}
