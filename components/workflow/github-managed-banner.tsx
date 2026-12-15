"use client";

import { useAtomValue } from "jotai";
import { GitBranch } from "lucide-react";
import { workflowGitHubAtom } from "@/lib/workflow/store";

export function GitHubManagedBanner(): React.ReactElement | null {
  const github = useAtomValue(workflowGitHubAtom);

  if (!github) {
    return null;
  }

  return (
    <div
      className="-translate-x-1/2 pointer-events-auto absolute top-[calc(var(--header-height)+var(--app-banner-height,0px)+0.75rem)] left-1/2 z-20 flex h-9 items-center gap-1.5 rounded-md border bg-secondary px-3 font-medium text-secondary-foreground text-sm shadow-md"
      data-testid="workflow-github-banner"
      title={`${github.repository}/${github.path}`}
    >
      <GitBranch className="size-4 text-muted-foreground" />
      <span className="whitespace-nowrap">
        Managed in GitHub at {github.repository}. Change it with a pull
        request.
      </span>
    </div>
  );
}
