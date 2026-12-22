"use client";

import type { ReactNode } from "react";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

type ExactFigureProps = {
  text: string;
  /** Shown on hover and focus, for figures the text rounds. */
  exact?: string;
  className?: string;
  /** The element for a figure with no exact value. */
  as?: "p" | "span";
  /** Data attributes for the element, such as test markers. */
  data?: Record<`data-${string}`, string>;
};

/**
 * A rounded figure that gives its exact value on hover. A button, not an
 * element with tabIndex: Radix needs a focusable trigger, so the exact figure
 * has to be reachable by keyboard and not only by hover.
 */
export function ExactFigure({
  text,
  exact,
  className,
  as: Tag = "span",
  data,
}: ExactFigureProps): ReactNode {
  if (!exact) {
    return (
      <Tag className={className} {...data}>
        {text}
      </Tag>
    );
  }
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          className={cn(
            className,
            Tag === "p" ? "block" : undefined,
            "cursor-help text-left"
          )}
          data-exact={exact}
          type="button"
          {...data}
        >
          {text}
        </button>
      </TooltipTrigger>
      <TooltipContent className="max-w-xs font-mono text-xs">
        {exact}
      </TooltipContent>
    </Tooltip>
  );
}
