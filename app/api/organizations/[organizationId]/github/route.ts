import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { githubConnections } from "@/lib/db/schema";
import {
  getGitHubAppConfig,
  installationToken,
  listInstallationRepositories,
} from "@/lib/github/app";
import {
  connectionForOrg,
  publicConnection,
  releaseManagedWorkflows,
} from "@/lib/github/connection";
import { requireGitHubAdmin } from "@/lib/github/org-admin";
import {
  clearSetupResultCookie,
  readSetupResult,
} from "@/lib/github/signatures";
import { isSyncRunning } from "@/lib/github/sync";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import { buildAuditMetadata, recordAuditEvent } from "@/lib/security/audit-log";

type RouteContext = { params: Promise<{ organizationId: string }> };

const ENDPOINT = "/api/organizations/[organizationId]/github";
const FOLDER_PATTERN = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;
const BRANCH_PATTERN = /^[A-Za-z0-9._/-]{1,200}$/;

function badRequest(error: string): NextResponse {
  return NextResponse.json({ error }, { status: 400 });
}

export async function GET(
  request: Request,
  context: RouteContext
): Promise<NextResponse> {
  const { organizationId } = await context.params;
  const guard = await requireGitHubAdmin(request, organizationId);
  if ("response" in guard) {
    return guard.response;
  }
  try {
    const connection = await connectionForOrg(organizationId);
    // The install outcome comes from the signed cookie the callback set, never the URL.
    const setupResult = readSetupResult(
      request.headers,
      organizationId,
      guard.userId
    );
    const response = NextResponse.json({
      available: getGitHubAppConfig() !== null,
      connection: connection ? publicConnection(connection) : null,
      setupResult,
    });
    if (setupResult) {
      response.headers.append("Set-Cookie", clearSetupResultCookie());
    }
    return response;
  } catch (error) {
    logSystemError(
      ErrorCategory.DATABASE,
      "[GitHub] Failed to read connection",
      error,
      {
        endpoint: ENDPOINT,
      }
    );
    return NextResponse.json(
      { error: "Failed to load GitHub" },
      { status: 500 }
    );
  }
}

type UpdateBody = {
  repositoryId?: unknown;
  branch?: unknown;
  folder?: unknown;
};

/** Picks the repository, branch and folder; the repository must be one the installation can reach. */
export async function PUT(
  request: Request,
  context: RouteContext
): Promise<NextResponse> {
  const { organizationId } = await context.params;
  const guard = await requireGitHubAdmin(request, organizationId);
  if ("response" in guard) {
    return guard.response;
  }
  const config = getGitHubAppConfig();
  if (!config) {
    return NextResponse.json(
      { error: "GitHub is not available" },
      { status: 404 }
    );
  }
  let body: UpdateBody;
  try {
    body = (await request.json()) as UpdateBody;
  } catch {
    return badRequest("The body is not valid JSON.");
  }
  if (typeof body.repositoryId !== "number") {
    return badRequest("repositoryId is required.");
  }
  const folder =
    typeof body.folder === "string" ? body.folder.trim() : "keeperhub";
  if (
    !(FOLDER_PATTERN.test(folder) && folder.length <= 200) ||
    folder.split("/").includes("..")
  ) {
    return badRequest(
      "folder must be a relative path such as keeperhub or ops/workflows."
    );
  }
  if (
    body.branch !== undefined &&
    !(typeof body.branch === "string" && BRANCH_PATTERN.test(body.branch))
  ) {
    return badRequest("branch is not a valid branch name.");
  }

  try {
    const connection = await connectionForOrg(organizationId);
    if (!connection) {
      return NextResponse.json(
        { error: "Connect GitHub first" },
        { status: 409 }
      );
    }
    if (isSyncRunning(connection)) {
      return NextResponse.json(
        { error: "A sync is running. Try again when it finishes." },
        { status: 409 }
      );
    }
    const token = await installationToken(config, connection.installationId);
    const repository = (await listInstallationRepositories(token)).find(
      (repo) => repo.id === body.repositoryId
    );
    if (!repository) {
      return badRequest("The GitHub App cannot access that repository.");
    }
    const branch =
      (body.branch as string | undefined) ?? repository.default_branch;
    // Workflows from the old place stay as they are and become editable here again,
    // rather than being turned off by the first sync of the new place.
    const moved =
      connection.repositoryId !== repository.id ||
      connection.branch !== branch ||
      connection.folder !== folder;
    if (moved) {
      await releaseManagedWorkflows(connection.id);
    }
    const [updated] = await db
      .update(githubConnections)
      .set({
        repositoryId: repository.id,
        repositoryFullName: repository.full_name,
        branch,
        folder,
        ...(moved ? { lastSyncSha: null } : {}),
        updatedAt: new Date(),
      })
      .where(eq(githubConnections.id, connection.id))
      .returning();
    await recordAuditEvent({
      actor: { userId: guard.userId, organizationId, authMethod: "session" },
      action: "github.repository_linked",
      resourceType: "github_connection",
      resourceId: connection.id,
      before: {
        repository: connection.repositoryFullName,
        branch: connection.branch,
        folder: connection.folder,
      },
      after: { repository: repository.full_name, branch, folder },
      metadata: buildAuditMetadata(request),
    });
    return NextResponse.json({ connection: publicConnection(updated) });
  } catch (error) {
    logSystemError(
      ErrorCategory.EXTERNAL_SERVICE,
      "[GitHub] Failed to link repository",
      error,
      {
        endpoint: ENDPOINT,
      }
    );
    return NextResponse.json(
      { error: "Failed to link the repository" },
      { status: 502 }
    );
  }
}

/** Unlinks GitHub here. The app stays installed on GitHub until removed there. */
export async function DELETE(
  request: Request,
  context: RouteContext
): Promise<NextResponse> {
  const { organizationId } = await context.params;
  const guard = await requireGitHubAdmin(request, organizationId);
  if ("response" in guard) {
    return guard.response;
  }
  try {
    const connection = await connectionForOrg(organizationId);
    if (!connection) {
      return new NextResponse(null, { status: 204 });
    }
    await db
      .delete(githubConnections)
      .where(eq(githubConnections.id, connection.id));
    await recordAuditEvent({
      actor: { userId: guard.userId, organizationId, authMethod: "session" },
      action: "github.disconnected",
      resourceType: "github_connection",
      resourceId: connection.id,
      before: { repository: connection.repositoryFullName },
      after: null,
      metadata: buildAuditMetadata(request),
    });
    return new NextResponse(null, { status: 204 });
  } catch (error) {
    logSystemError(
      ErrorCategory.DATABASE,
      "[GitHub] Failed to disconnect",
      error,
      {
        endpoint: ENDPOINT,
      }
    );
    return NextResponse.json(
      { error: "Failed to disconnect GitHub" },
      { status: 500 }
    );
  }
}
