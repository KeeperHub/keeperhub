import type { ComponentProps, ReactNode } from "react";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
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
      <TooltipContent className="max-w-xs border bg-popover text-popover-foreground shadow-md [&>span]:hidden">
        <div className="font-medium">{word}</div>
        <div className="text-popover-foreground/70">{sentence}</div>
      </TooltipContent>
    </Tooltip>
  );
}
