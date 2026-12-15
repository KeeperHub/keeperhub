import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import {
  type GitHubConnection,
  githubConnections,
  githubManagedWorkflows,
} from "@/lib/db/schema";

export async function connectionForOrg(
  organizationId: string
): Promise<GitHubConnection | null> {
  const [row] = await db
    .select()
    .from(githubConnections)
    .where(eq(githubConnections.organizationId, organizationId))
    .limit(1);
  return row ?? null;
}

/** Workflows stop being repository-owned, so the editor can change them again. */
export async function releaseManagedWorkflows(
  connectionId: string
): Promise<void> {
  await db
    .delete(githubManagedWorkflows)
    .where(eq(githubManagedWorkflows.connectionId, connectionId));
}

/** What the settings page shows; never the installation's credentials. */
export function publicConnection(connection: GitHubConnection): {
  accountLogin: string;
  repositoryFullName: string | null;
  branch: string | null;
  folder: string;
  lastSyncAt: string | null;
  lastSyncStatus: string | null;
  lastSyncSha: string | null;
  lastSyncSummary: GitHubConnection["lastSyncSummary"];
  syncing: boolean;
} {
  return {
    accountLogin: connection.accountLogin,
    repositoryFullName: connection.repositoryFullName,
    branch: connection.branch,
    folder: connection.folder,
    lastSyncAt: connection.lastSyncAt?.toISOString() ?? null,
    lastSyncStatus: connection.lastSyncStatus,
    lastSyncSha: connection.lastSyncSha,
    lastSyncSummary: connection.lastSyncSummary,
    syncing: connection.syncStartedAt !== null,
  };
}
