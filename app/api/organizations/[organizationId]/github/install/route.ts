import { NextResponse } from "next/server";
import { getGitHubAppConfig, installUrl } from "@/lib/github/app";
import { requireGitHubAdmin } from "@/lib/github/org-admin";
import { encodeInstallState } from "@/lib/github/signatures";

type RouteContext = { params: Promise<{ organizationId: string }> };

/** Where to send the admin to install the app; the state ties the install to this org and user. */
export async function POST(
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
  return NextResponse.json({
    url: installUrl(config, encodeInstallState(organizationId, guard.userId)),
  });
}
