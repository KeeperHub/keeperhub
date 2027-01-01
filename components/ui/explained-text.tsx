"use client";

import { type ReactNode, useState } from "react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

/**
 * The default tooltip inverts the page; details of a run read better on the
 * panel colour. The arrow goes with it.
 */
export const TOOLTIP_SURFACE =
  "border bg-popover text-popover-foreground shadow-md [&>span]:hidden";

type TapTooltipProps = {
  text: ReactNode;
  side?: "top" | "bottom";
  /** One focusable element. */
  children: ReactNode;
};

/** A tooltip that also opens by tap: the app's Tooltip closes on a press. */
export function TapTooltip({ text, side, children }: TapTooltipProps): ReactNode {
  const [open, setOpen] = useState(false);
  return (
    <Tooltip onOpenChange={setOpen} open={open}>
      <TooltipTrigger
        asChild
        onClick={(event) => {
          event.preventDefault();
          // A row or card around it does not open too.
          event.stopPropagation();
          setOpen(true);
        }}
        onPointerDown={(event) => event.preventDefault()}
      >
        {children}
      </TooltipTrigger>
      <TooltipContent className={cn(TOOLTIP_SURFACE, "max-w-xs")} side={side}>
        {text}
      </TooltipContent>
    </Tooltip>
  );
}

/** Text with a dotted underline that explains itself on hover, focus or tap. */
export function ExplainedText({
  text,
  children,
  className,
}: {
  text: ReactNode;
  children: ReactNode;
  className?: string;
}): ReactNode {
  return (
    <TapTooltip text={text}>
      <button
        className={cn(
          "min-h-6 cursor-help text-left underline decoration-foreground/45 decoration-dotted underline-offset-4",
          className
        )}
        type="button"
      >
        {children}
      </button>
    </TapTooltip>
  );
}
