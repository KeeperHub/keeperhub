import { and, eq } from "drizzle-orm";
import { after, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { type GitHubConnection, githubConnections } from "@/lib/db/schema";
import { getGitHubAppConfig } from "@/lib/github/app";
import { releaseManagedWorkflows } from "@/lib/github/connection";
import { isValidWebhookSignature } from "@/lib/github/signatures";
import { planPullRequest, syncConnection } from "@/lib/github/sync";
import { ErrorCategory, logSystemError, logUserError } from "@/lib/logging";
import { recordAuditEvent } from "@/lib/security/audit-log";

const ENDPOINT = "/api/github/webhook";
// GitHub caps payloads at 25 MB; anything near that is not a push we act on.
const MAX_BODY_BYTES = 5 * 1024 * 1024;
const PLANNED_ACTIONS = new Set(["opened", "synchronize", "reopened"]);

type Payload = {
  action?: string;
  ref?: string;
  installation?: { id: number };
  repository?: { id: number };
  pull_request?: {
    head: { sha: string; repo: { id: number } | null };
    base: { ref: string };
  };
  repositories_removed?: { id: number }[];
};

async function connectionsFor(
  installationId: number,
  repositoryId: number
): Promise<GitHubConnection[]> {
  return await db
    .select()
    .from(githubConnections)
    .where(
      and(
        eq(githubConnections.installationId, installationId),
        eq(githubConnections.repositoryId, repositoryId)
      )
    );
}

async function auditAccessRemoved(
  connection: GitHubConnection,
  action: string
): Promise<void> {
  await recordAuditEvent({
    actor: {
      userId: null,
      organizationId: connection.organizationId,
      authMethod: "internal",
      actorLabel: "GitHub",
    },
    action,
    resourceType: "github_connection",
    resourceId: connection.id,
    before: { repository: connection.repositoryFullName },
    after: null,
  });
}

async function handleInstallationDeleted(
  installationId: number
): Promise<void> {
  const removed = await db
    .delete(githubConnections)
    .where(eq(githubConnections.installationId, installationId))
    .returning();
  for (const connection of removed) {
    await auditAccessRemoved(connection, "github.app_uninstalled");
  }
}

async function handleRepositoriesRemoved(
  installationId: number,
  repositories: { id: number }[]
): Promise<void> {
  for (const repo of repositories) {
    for (const connection of await connectionsFor(installationId, repo.id)) {
      await releaseManagedWorkflows(connection.id);
      await db
        .update(githubConnections)
        .set({
          repositoryId: null,
          repositoryFullName: null,
          branch: null,
          lastSyncSha: null,
          updatedAt: new Date(),
        })
        .where(eq(githubConnections.id, connection.id));
      await auditAccessRemoved(connection, "github.repository_access_removed");
    }
  }
}

async function handle(event: string, payload: Payload): Promise<void> {
  const installationId = payload.installation?.id;
  if (!installationId) {
    return;
  }
  if (event === "installation" && payload.action === "deleted") {
    await handleInstallationDeleted(installationId);
    return;
  }
  if (event === "installation_repositories" && payload.action === "removed") {
    await handleRepositoriesRemoved(
      installationId,
      payload.repositories_removed ?? []
    );
    return;
  }
  const repositoryId = payload.repository?.id;
  if (!repositoryId) {
    return;
  }
  const pr = payload.pull_request;
  for (const connection of await connectionsFor(installationId, repositoryId)) {
    if (event === "push" && payload.ref === `refs/heads/${connection.branch}`) {
      await syncConnection(connection.id);
    }
    // Pull requests from forks come from people outside the repository; they get no plan.
    if (
      event === "pull_request" &&
      pr &&
      PLANNED_ACTIONS.has(payload.action ?? "") &&
      pr.base.ref === connection.branch &&
      pr.head.repo?.id === repositoryId
    ) {
      await planPullRequest(connection, pr.head.sha);
    }
  }
}

/** Reads the body, refusing it as soon as it passes the limit. */
async function readCapped(request: Request): Promise<string | null> {
  const reader = request.body?.getReader();
  if (!reader) {
    return "";
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function POST(request: Request): Promise<NextResponse> {
  const config = getGitHubAppConfig();
  if (!config) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  const raw = await readCapped(request);
  if (raw === null) {
    return NextResponse.json({ error: "Payload too large" }, { status: 413 });
  }
  if (
    !isValidWebhookSignature(
      raw,
      request.headers.get("x-hub-signature-256"),
      config.webhookSecret
    )
  ) {
    logUserError(
      ErrorCategory.AUTH,
      "[GitHubWebhook] Bad signature",
      undefined,
      { endpoint: ENDPOINT }
    );
    return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
  }
  const event = request.headers.get("x-github-event") ?? "";
  let payload: Payload;
  try {
    payload = JSON.parse(raw) as Payload;
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }
  // GitHub waits ten seconds for an answer; the sync runs after it has one.
  after(async () => {
    try {
      await handle(event, payload);
    } catch (error) {
      logSystemError(
        ErrorCategory.EXTERNAL_SERVICE,
        "[GitHubWebhook] Handling failed",
        error,
        { endpoint: ENDPOINT, event }
      );
    }
  });
  return NextResponse.json({ received: true }, { status: 202 });
}
