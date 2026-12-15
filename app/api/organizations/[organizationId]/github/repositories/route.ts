import { NextResponse } from "next/server";
import {
  getGitHubAppConfig,
  installationToken,
  listInstallationRepositories,
} from "@/lib/github/app";
import { connectionForOrg } from "@/lib/github/connection";
import { requireGitHubAdmin } from "@/lib/github/org-admin";
import { ErrorCategory, logSystemError } from "@/lib/logging";

type RouteContext = { params: Promise<{ organizationId: string }> };

/** The repositories the installation linked to this org can reach. */
export async function GET(
  request: Request,
  context: RouteContext
): Promise<NextResponse> {
  const { organizationId } = await context.params;
  const guard = await requireGitHubAdmin(request, organizationId);
  if ("response" in guard) {
    return guard.response;
  }
  const config = getGitHubAppConfig();
  const connection = await connectionForOrg(organizationId);
  if (!(config && connection)) {
    return NextResponse.json({ repositories: [] });
  }
  try {
    const token = await installationToken(config, connection.installationId);
    const repositories = await listInstallationRepositories(token);
    return NextResponse.json({
      repositories: repositories.map((repo) => ({
        id: repo.id,
        fullName: repo.full_name,
        defaultBranch: repo.default_branch,
        private: repo.private,
      })),
    });
  } catch (error) {
    logSystemError(
      ErrorCategory.EXTERNAL_SERVICE,
      "[GitHub] Failed to list repositories",
      error,
      {
        endpoint: "/api/organizations/[organizationId]/github/repositories",
      }
    );
    return NextResponse.json(
      { error: "Failed to list repositories" },
      { status: 502 }
    );
  }
}
