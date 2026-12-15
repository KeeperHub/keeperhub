import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { isOrgAdmin } from "@/lib/security/org-role";

/**
 * The GitHub link is managed from a signed-in browser by an owner or admin of
 * the organization named in the path. API keys and other orgs' members get nothing.
 */
export async function requireGitHubAdmin(
  request: Request,
  organizationId: string
): Promise<{ userId: string } | { response: NextResponse }> {
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session?.user) {
    return {
      response: NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
    };
  }
  if (!(await isOrgAdmin(session.user.id, organizationId))) {
    return {
      response: NextResponse.json(
        {
          error: "Only organization owners and admins can manage GitHub",
          code: "not_admin_or_owner",
        },
        { status: 403 }
      ),
    };
  }
  return { userId: session.user.id };
}
