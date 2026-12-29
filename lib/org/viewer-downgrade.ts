import { ErrorCategory, logSystemError } from "@/lib/logging";
import { revokeRefreshTokensForUserOrg } from "@/lib/mcp/oauth-store";
import { bumpScopeEpoch } from "@/lib/mcp/scope-policy";
import { isViewerRole } from "@/lib/organization/role-label";

/**
 * A downgrade to viewer ends the member's MCP connections in the org: their
 * refresh tokens are cleared so no grant renews, and the scope epoch moves so
 * access tokens already handed out stop on their next call. The viewer
 * connects again and is offered read only. A connection granted more than read
 * is also refused per request, so a failure here never leaves write access.
 * Best-effort: a failure is logged and never fails the role change.
 */
export async function revokeMcpGrantsOnViewerDowngrade(params: {
  userId: string;
  organizationId: string;
  previousRole: string | null | undefined;
  role: string | null | undefined;
}): Promise<void> {
  if (!isViewerRole(params.role) || isViewerRole(params.previousRole)) {
    return;
  }
  try {
    await revokeRefreshTokensForUserOrg(params.userId, params.organizationId);
    await bumpScopeEpoch([params.userId], params.organizationId);
  } catch (err) {
    logSystemError(
      ErrorCategory.AUTH,
      "[Org] Failed to end MCP connections after viewer downgrade",
      err,
      { userId: params.userId, organizationId: params.organizationId }
    );
  }
}
