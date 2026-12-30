import type { ComponentProps, ReactNode } from "react";
import { TOOLTIP_SURFACE } from "@/components/ui/explained-text";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import type { StatusText } from "@/lib/workflow/run-status-text";

type StatusTooltipProps = StatusText &
  Pick<ComponentProps<typeof Tooltip>, "open" | "onOpenChange"> & {
    /** The status icon, or the button around it. */
    children: ReactNode;
  };

/** What a status icon means, on hover and keyboard focus. */
export function StatusTooltip({
  word,
  sentence,
  children,
  ...state
}: StatusTooltipProps): ReactNode {
  return (
    <Tooltip {...state}>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent className={cn(TOOLTIP_SURFACE, "max-w-xs")}>
        <div className="font-medium">{word}</div>
        <div className="text-popover-foreground/70">{sentence}</div>
      </TooltipContent>
    </Tooltip>
  );
}
