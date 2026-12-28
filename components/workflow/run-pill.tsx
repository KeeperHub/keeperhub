import type { ComponentProps, ReactNode } from "react";
import { GitBranch } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * A small round button on a run card. On touch its target grows up into the
 * card padding, never onto the info line below.
 */
export function RunPill({
  className,
  ...props
}: ComponentProps<"button">): ReactNode {
  return (
    <button
      className={cn(
        "relative flex h-5.5 shrink-0 items-center gap-1 rounded-full border border-border bg-card px-2 font-medium text-foreground/70 text-xs transition-colors hover:bg-muted hover:text-foreground pointer-coarse:after:absolute pointer-coarse:after:-top-2.75 pointer-coarse:after:right-0 pointer-coarse:after:bottom-0 pointer-coarse:after:-left-1",
        className
      )}
      type="button"
      {...props}
    />
  );
}

export function VersionPill({
  version,
  onOpen,
}: {
  version: number;
  onOpen: (version: number) => void;
}): ReactNode {
  return (
    <RunPill
      aria-label={`v${version}: ran version ${version}, open in History`}
      onClick={() => onOpen(version)}
      title={`Ran version ${version}: open in History`}
    >
      <GitBranch aria-hidden="true" className="size-3" />v{version}
    </RunPill>
  );
}
