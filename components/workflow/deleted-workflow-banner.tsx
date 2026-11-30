"use client";

import { useAtomValue } from "jotai";
import { Trash2 } from "lucide-react";
import { formatDeletedAt } from "@/lib/workflow/read-only-notice";
import { workflowDeletedAtAtom } from "@/lib/workflow/store";

export function DeletedWorkflowBanner(): React.ReactElement | null {
  const deletedAt = useAtomValue(workflowDeletedAtAtom);

  if (!deletedAt) {
    return null;
  }

  return (
    <div
      className="-translate-x-1/2 pointer-events-auto absolute top-[calc(var(--header-height)+var(--app-banner-height,0px)+0.75rem)] left-1/2 z-20 flex h-9 items-center gap-1.5 rounded-md border bg-secondary px-3 font-medium text-secondary-foreground text-sm shadow-md"
      data-testid="workflow-deleted-banner"
    >
      <Trash2 className="size-4 text-destructive" />
      Deleted on {formatDeletedAt(deletedAt)}. Turned off and no longer runs.
    </div>
  );
}
