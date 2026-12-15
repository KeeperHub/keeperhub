import { randomUUID } from "node:crypto";
import { and, eq, gte, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import {
  type GitHubConnection,
  type GitHubSyncStatus,
  type GitHubSyncSummary,
  githubConnections,
  githubManagedWorkflows,
  workflows,
} from "@/lib/db/schema";
import {
  completeCheckRun,
  createCheckRun,
  getBranchHead,
  getGitHubAppConfig,
  getRepository,
  installationToken,
} from "@/lib/github/app";
import {
  managedWorkflows,
  parseRepo,
  planRepo,
  readRepoFiles,
  renderPlan,
} from "@/lib/github/repo-workflows";
import { ErrorCategory, logInfo, logSystemError } from "@/lib/logging";
import { recordAuditEvent } from "@/lib/security/audit-log";
import { isOrgAdmin } from "@/lib/security/org-role";
import { putWorkflowByKey } from "@/lib/workflow/put-by-key";

const ENDPOINT = "github-sync";
const SYNC_CHECK_NAME = "KeeperHub sync";
const PLAN_CHECK_NAME = "KeeperHub plan";
// A sync that has not renewed its lease for this long is taken to have died.
const LEASE_MINUTES = 5;
// A request that finds a lease taken retries this often before giving up to it.
const MAX_LEASE_ATTEMPTS = 3;

type Lease = { connectionId: string; id: string };

/** The lease was taken over or the connection changed under the sync; stop quietly. */
class SyncSuperseded extends Error {}

function leaseIsFresh() {
  return gte(
    githubConnections.syncStartedAt,
    sql`now() - make_interval(mins => ${LEASE_MINUTES})`
  );
}

/** True while a live sync holds the lease. */
export function isSyncRunning(connection: GitHubConnection): boolean {
  return (
    connection.syncLeaseId !== null &&
    connection.syncStartedAt !== null &&
    Date.now() - connection.syncStartedAt.getTime() < LEASE_MINUTES * 60_000
  );
}

async function takeLease(
  connectionId: string
): Promise<{ lease: Lease; connection: GitHubConnection } | null> {
  const id = randomUUID();
  const [row] = await db
    .update(githubConnections)
    .set({ syncLeaseId: id, syncStartedAt: new Date(), syncRequested: false })
    .where(
      and(
        eq(githubConnections.id, connectionId),
        or(
          isNull(githubConnections.syncLeaseId),
          isNull(githubConnections.syncStartedAt),
          lt(
            githubConnections.syncStartedAt,
            sql`now() - make_interval(mins => ${LEASE_MINUTES})`
          )
        )
      )
    )
    .returning();
  return row ? { lease: { connectionId, id }, connection: row } : null;
}

/** Asks the running sync to go round again; false when no live sync holds the lease. */
async function requestAnotherRound(connectionId: string): Promise<boolean> {
  const rows = await db
    .update(githubConnections)
    .set({ syncRequested: true })
    .where(
      and(
        eq(githubConnections.id, connectionId),
        isNotNull(githubConnections.syncLeaseId),
        leaseIsFresh()
      )
    )
    .returning({ id: githubConnections.id });
  return rows.length > 0;
}

/** Renews the lease and re-reads the connection; null once the lease is someone else's. */
async function renewLease(lease: Lease): Promise<GitHubConnection | null> {
  const [row] = await db
    .update(githubConnections)
    .set({ syncStartedAt: new Date() })
    .where(
      and(
        eq(githubConnections.id, lease.connectionId),
        eq(githubConnections.syncLeaseId, lease.id)
      )
    )
    .returning();
  return row ?? null;
}

/** Stops the sync when the lease or the repository settings changed since it started. */
async function heartbeat(
  lease: Lease,
  started: GitHubConnection
): Promise<void> {
  const current = await renewLease(lease);
  if (
    !current ||
    current.installationId !== started.installationId ||
    current.repositoryId !== started.repositoryId ||
    current.branch !== started.branch ||
    current.folder !== started.folder
  ) {
    throw new SyncSuperseded();
  }
}

/**
 * Releases the lease unless a request arrived meanwhile, in one statement each,
 * so a request is either seen here or finds no lease and starts its own sync.
 */
async function releaseOrContinue(
  lease: Lease
): Promise<"released" | "again" | "lost"> {
  const released = await db
    .update(githubConnections)
    .set({ syncLeaseId: null, syncStartedAt: null })
    .where(
      and(
        eq(githubConnections.id, lease.connectionId),
        eq(githubConnections.syncLeaseId, lease.id),
        eq(githubConnections.syncRequested, false)
      )
    )
    .returning({ id: githubConnections.id });
  if (released.length > 0) {
    return "released";
  }
  const again = await db
    .update(githubConnections)
    .set({ syncRequested: false, syncStartedAt: new Date() })
    .where(
      and(
        eq(githubConnections.id, lease.connectionId),
        eq(githubConnections.syncLeaseId, lease.id),
        eq(githubConnections.syncRequested, true)
      )
    )
    .returning({ id: githubConnections.id });
  return again.length > 0 ? "again" : "lost";
}

async function dropLease(lease: Lease): Promise<void> {
  await db
    .update(githubConnections)
    .set({ syncLeaseId: null, syncStartedAt: null })
    .where(
      and(
        eq(githubConnections.id, lease.connectionId),
        eq(githubConnections.syncLeaseId, lease.id)
      )
    );
}

function emptySummary(): GitHubSyncSummary {
  return { created: 0, updated: 0, unchanged: 0, disabled: 0, failed: [] };
}

function statusFor(summary: GitHubSyncSummary): GitHubSyncStatus {
  if (summary.error) {
    return "failed";
  }
  return summary.failed.length > 0 ? "partial" : "ok";
}

// Only the sync holding the lease reports, so a stalled one cannot overwrite a newer result.
async function recordResult(
  lease: Lease,
  summary: GitHubSyncSummary,
  sha: string | null
): Promise<void> {
  await db
    .update(githubConnections)
    .set({
      lastSyncAt: new Date(),
      lastSyncStatus: statusFor(summary),
      lastSyncSummary: summary,
      ...(sha ? { lastSyncSha: sha } : {}),
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(githubConnections.id, lease.connectionId),
        eq(githubConnections.syncLeaseId, lease.id)
      )
    );
}

// Audit metadata is read from a request; a sync has none, so it names itself.
function syncRequest(): Request {
  return new Request("https://keeperhub.internal/github-sync", {
    headers: { "user-agent": "KeeperHub GitHub sync" },
  });
}

async function errorMessage(response: Response): Promise<string> {
  const body = (await response.json().catch(() => null)) as {
    detail?: string;
    message?: string;
    error?: string;
    issues?: { path?: string; message: string }[];
  } | null;
  if (body?.issues && body.issues.length > 0) {
    return body.issues
      .map((issue) =>
        issue.path ? `${issue.path}: ${issue.message}` : issue.message
      )
      .join("; ");
  }
  return (
    body?.detail ?? body?.message ?? body?.error ?? `HTTP ${response.status}`
  );
}

async function markManaged(
  connectionId: string,
  workflowId: string,
  path: string,
  sha: string
): Promise<void> {
  await db
    .insert(githubManagedWorkflows)
    .values({ workflowId, connectionId, path, lastSha: sha })
    .onConflictDoUpdate({
      target: githubManagedWorkflows.workflowId,
      set: { connectionId, path, lastSha: sha, updatedAt: new Date() },
    });
}

async function disableRemoved(
  connection: GitHubConnection,
  workflowId: string
): Promise<boolean> {
  const updated = await db
    .update(workflows)
    .set({ enabled: false, updatedAt: new Date() })
    .where(and(eq(workflows.id, workflowId), eq(workflows.enabled, true)))
    .returning({ id: workflows.id });
  await db
    .delete(githubManagedWorkflows)
    .where(eq(githubManagedWorkflows.workflowId, workflowId));
  if (updated.length > 0) {
    await recordAuditEvent({
      actor: {
        userId: null,
        organizationId: connection.organizationId,
        authMethod: "internal",
        actorLabel: "GitHub sync",
      },
      action: "workflow.disabled_by_github_sync",
      resourceType: "workflow",
      resourceId: workflowId,
      before: { enabled: true },
      after: { enabled: false },
      metadata: { repository: connection.repositoryFullName },
    });
  }
  return updated.length > 0;
}

/** Saves every workflow file at the commit by key and disables removed ones. */
async function applyCommit(
  connection: GitHubConnection,
  connectedBy: string,
  token: string,
  sha: string,
  lease: Lease
): Promise<GitHubSyncSummary> {
  const summary = emptySummary();
  const read = await readRepoFiles(token, connection, sha);
  if ("error" in read) {
    return { ...summary, error: read.error };
  }
  const managed = await managedWorkflows(connection.id);
  if (read.files.length === 0 && managed.length > 0) {
    return {
      ...summary,
      error: `The folder ${connection.folder} on ${connection.branch} has no workflow files, so nothing was turned off. Check the branch and folder in Settings. To stop managing every workflow from GitHub, disconnect it instead.`,
    };
  }
  const { desired, invalid } = await parseRepo(
    connection.organizationId,
    connection.folder,
    read.files
  );
  summary.failed.push(
    ...invalid.map((item) => ({
      path: item.path,
      message: item.messages.join("; "),
    }))
  );

  const principal = {
    organizationId: connection.organizationId,
    userId: connectedBy,
    authMethod: "api-key" as const,
    apiKeyId: null,
  };
  for (const item of desired) {
    await heartbeat(lease, connection);
    const response = await putWorkflowByKey({
      request: syncRequest(),
      principal,
      key: item.key,
      body: item.body,
      ifMatch: null,
      ifNoneMatch: null,
      endpoint: ENDPOINT,
    });
    if (!response.ok) {
      summary.failed.push({
        path: item.path,
        message: await errorMessage(response),
      });
      continue;
    }
    const saved = (await response.json()) as { id: string; changed: boolean };
    // A save that outlived the lease is not claimed; the newer sync claims it.
    await heartbeat(lease, connection);
    await markManaged(connection.id, saved.id, item.path, item.sha);
    if (response.status === 201) {
      summary.created += 1;
    } else if (saved.changed) {
      summary.updated += 1;
    } else {
      summary.unchanged += 1;
    }
  }

  // A file that does not parse keeps its workflow as it is, rather than turning it off.
  const keepKeys = new Set(desired.map((item) => item.key));
  const keepPaths = new Set(invalid.map((item) => item.path));
  for (const row of managed) {
    if (keepPaths.has(row.path) || (row.key && keepKeys.has(row.key))) {
      continue;
    }
    await heartbeat(lease, connection);
    if (await disableRemoved(connection, row.workflowId)) {
      summary.disabled += 1;
    }
  }
  return summary;
}

function syncCheckOutput(summary: GitHubSyncSummary): {
  title: string;
  summary: string;
} {
  if (summary.error) {
    return { title: "Sync failed", summary: summary.error };
  }
  const title = `${summary.created} created, ${summary.updated} updated, ${summary.disabled} disabled`;
  const failures = summary.failed.map(
    (item) => `- \`${item.path}\`: ${item.message}`
  );
  return {
    title:
      summary.failed.length > 0
        ? `${title}, ${summary.failed.length} failed`
        : title,
    summary:
      failures.length > 0
        ? `These files were not applied; their workflows were left as they were:\n\n${failures.join("\n")}`
        : `${summary.unchanged} workflow${summary.unchanged === 1 ? "" : "s"} already matched the repository.`,
  };
}

const NOT_ADMIN_ERROR =
  "The person who connected GitHub is no longer an owner or admin of this organization. Connect GitHub again from Settings.";

/** The user syncs act as, while they are still an owner or admin of the organization. */
async function actingAdmin(
  connection: GitHubConnection
): Promise<string | null> {
  const userId = connection.connectedByUserId;
  if (!(userId && (await isOrgAdmin(userId, connection.organizationId)))) {
    return null;
  }
  return userId;
}

/** Follows a renamed or transferred repository, which GitHub keeps by id. */
async function currentFullName(
  connection: GitHubConnection,
  token: string
): Promise<string> {
  const fullName = connection.repositoryFullName as string;
  if (!connection.repositoryId) {
    return fullName;
  }
  const repository = await getRepository(token, connection.repositoryId);
  if (repository.full_name !== fullName) {
    await db
      .update(githubConnections)
      .set({ repositoryFullName: repository.full_name, updatedAt: new Date() })
      .where(eq(githubConnections.id, connection.id));
  }
  return repository.full_name;
}

async function syncOnce(
  started: GitHubConnection,
  lease: Lease
): Promise<void> {
  const config = getGitHubAppConfig();
  const { branch } = started;
  if (!(config && started.repositoryFullName && branch)) {
    return;
  }
  const connectedBy = await actingAdmin(started);
  if (!connectedBy) {
    await recordResult(
      lease,
      { ...emptySummary(), error: NOT_ADMIN_ERROR },
      null
    );
    return;
  }
  const token = await installationToken(config, started.installationId);
  const fullName = await currentFullName(started, token);
  const connection = { ...started, repositoryFullName: fullName };
  const sha = await getBranchHead(token, fullName, branch);
  const checkRunId = await createCheckRun(
    token,
    fullName,
    sha,
    SYNC_CHECK_NAME
  );
  let summary: GitHubSyncSummary;
  try {
    summary = await applyCommit(connection, connectedBy, token, sha, lease);
  } catch (error) {
    if (error instanceof SyncSuperseded) {
      await completeCheckRun(token, fullName, checkRunId, "neutral", {
        title: "Sync stopped",
        summary:
          "The GitHub settings changed or another sync took over while this one ran.",
      });
      throw error;
    }
    logSystemError(
      ErrorCategory.EXTERNAL_SERVICE,
      "[GitHubSync] Sync failed",
      error,
      { connection_id: connection.id }
    );
    summary = {
      ...emptySummary(),
      error: "The sync stopped on an unexpected error.",
    };
  }
  await recordResult(lease, summary, summary.error ? null : sha);
  await completeCheckRun(
    token,
    fullName,
    checkRunId,
    statusFor(summary) === "ok" ? "success" : "failure",
    syncCheckOutput(summary)
  );
  logInfo("[GitHubSync] Synced", {
    connection_id: connection.id,
    status: statusFor(summary),
  });
}

/**
 * Syncs the branch head. One sync runs per connection at a time; a request that
 * arrives meanwhile makes the running one go round again, so the last push wins.
 */
export async function syncConnection(connectionId: string): Promise<void> {
  let taken: Awaited<ReturnType<typeof takeLease>> = null;
  for (let attempt = 0; attempt < MAX_LEASE_ATTEMPTS && !taken; attempt++) {
    taken = await takeLease(connectionId);
    if (!taken && (await requestAnotherRound(connectionId))) {
      return;
    }
  }
  if (!taken) {
    return;
  }
  const { lease } = taken;
  let connection: GitHubConnection | null = taken.connection;
  try {
    while (connection) {
      await syncOnce(connection, lease);
      const outcome = await releaseOrContinue(lease);
      connection = outcome === "again" ? await renewLease(lease) : null;
    }
  } catch (error) {
    if (!(error instanceof SyncSuperseded)) {
      logSystemError(
        ErrorCategory.EXTERNAL_SERVICE,
        "[GitHubSync] Sync failed",
        error,
        { connection_id: connectionId }
      );
      await recordResult(
        lease,
        {
          ...emptySummary(),
          error: "KeeperHub could not read the repository from GitHub.",
        },
        null
      );
    }
  } finally {
    await dropLease(lease);
  }
}

/** Posts the plan for a pull request's head commit as a GitHub check. */
export async function planPullRequest(
  connection: GitHubConnection,
  headSha: string
): Promise<void> {
  const config = getGitHubAppConfig();
  const fullName = connection.repositoryFullName;
  if (!(config && fullName)) {
    return;
  }
  const token = await installationToken(config, connection.installationId);
  const checkRunId = await createCheckRun(
    token,
    fullName,
    headSha,
    PLAN_CHECK_NAME
  );
  if (!(await actingAdmin(connection))) {
    await completeCheckRun(token, fullName, checkRunId, "failure", {
      title: "GitHub needs to be connected again",
      summary: NOT_ADMIN_ERROR,
    });
    return;
  }
  try {
    const read = await readRepoFiles(token, connection, headSha);
    if ("error" in read) {
      await completeCheckRun(token, fullName, checkRunId, "failure", {
        title: "Could not read the workflow files",
        summary: read.error,
      });
      return;
    }
    const rendered = renderPlan(await planRepo(connection, read.files));
    await completeCheckRun(
      token,
      fullName,
      checkRunId,
      rendered.failed ? "failure" : "success",
      { title: rendered.title, summary: rendered.summary }
    );
  } catch (error) {
    logSystemError(
      ErrorCategory.EXTERNAL_SERVICE,
      "[GitHubSync] Plan failed",
      error,
      { connection_id: connection.id }
    );
    await completeCheckRun(token, fullName, checkRunId, "neutral", {
      title: "KeeperHub could not build the plan",
      summary: "Push again or re-run the check to retry.",
    });
  }
}
