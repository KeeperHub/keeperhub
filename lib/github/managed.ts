import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { githubConnections, githubManagedWorkflows } from "@/lib/db/schema";

export type GitHubManagedInfo = { repository: string; path: string };

/** The repository file a workflow is managed from, or null. */
export async function gitHubManagedInfo(
  workflowId: string
): Promise<GitHubManagedInfo | null> {
  const [row] = await db
    .select({
      repository: githubConnections.repositoryFullName,
      path: githubManagedWorkflows.path,
    })
    .from(githubManagedWorkflows)
    .innerJoin(
      githubConnections,
      eq(githubConnections.id, githubManagedWorkflows.connectionId)
    )
    .where(eq(githubManagedWorkflows.workflowId, workflowId))
    .limit(1);
  return row?.repository
    ? { repository: row.repository, path: row.path }
    : null;
}

export function managedInGitHubResponse(info: GitHubManagedInfo): NextResponse {
  return NextResponse.json(
    {
      error: `This workflow is managed in GitHub (${info.repository}, ${info.path}). Change it with a pull request.`,
      code: "WORKFLOW_MANAGED_IN_GITHUB",
      github: info,
    },
    { status: 409 }
  );
}

/** Turning a managed workflow on or off stays allowed, so it can be stopped from KeeperHub. */
export function isEnabledOnlyChange(body: unknown): boolean {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return false;
  }
  const keys = Object.keys(body);
  return keys.length === 1 && keys[0] === "enabled";
}
