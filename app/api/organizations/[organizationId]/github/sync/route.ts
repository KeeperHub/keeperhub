import { after, NextResponse } from "next/server";
import { connectionForOrg } from "@/lib/github/connection";
import { requireGitHubAdmin } from "@/lib/github/org-admin";
import { syncConnection } from "@/lib/github/sync";

type RouteContext = { params: Promise<{ organizationId: string }> };

/** Syncs the branch head now, in the background. */
export async function POST(
  request: Request,
  context: RouteContext
): Promise<NextResponse> {
  const { organizationId } = await context.params;
  const guard = await requireGitHubAdmin(request, organizationId);
  if ("response" in guard) {
    return guard.response;
  }
  const connection = await connectionForOrg(organizationId);
  if (!connection?.repositoryFullName) {
    return NextResponse.json(
      { error: "Pick a repository first" },
      { status: 409 }
    );
  }
  after(() => syncConnection(connection.id));
  return NextResponse.json({ started: true }, { status: 202 });
}
