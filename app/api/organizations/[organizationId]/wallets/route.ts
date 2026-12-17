import { NextResponse } from "next/server";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import { getDualAuthContext } from "@/lib/middleware/auth-helpers";
import { isCrossOrgTokenCaller } from "@/lib/middleware/org-binding";
import { WALLET_ERROR } from "@/lib/org-wallets/constants";
import { addWalletStatus } from "@/lib/org-wallets/policy";
import { listOrgWallets } from "@/lib/org-wallets/repository";
import { getOrgRole } from "@/lib/security/org-role";

type Context = { params: Promise<{ organizationId: string }> };

/**
 * GET /api/organizations/:organizationId/wallets
 *
 * Every active EVM wallet of the org, and whether it can add one. Any member;
 * owners also get each wallet's full recovery email.
 */
export async function GET(
  request: Request,
  context: Context
): Promise<NextResponse> {
  try {
    const { organizationId } = await context.params;
    const authContext = await getDualAuthContext(request);
    if ("error" in authContext) {
      return NextResponse.json(
        { error: authContext.error, code: authContext.code },
        { status: authContext.status }
      );
    }
    const { userId, organizationId: callerOrgId, authMethod } = authContext;
    const role =
      authMethod === "session" && userId
        ? await getOrgRole(userId, organizationId)
        : null;
    // Any token of this org may list, even an old key with no creator.
    if (
      isCrossOrgTokenCaller(authMethod, callerOrgId, organizationId) ||
      (authMethod === "session" && role === null)
    ) {
      return NextResponse.json(
        {
          error: "You are not a member of this organization.",
          code: WALLET_ERROR.FORBIDDEN,
        },
        { status: 403 }
      );
    }
    const [wallets, addWallet] = await Promise.all([
      // Full emails for owners in the browser, not for API keys they made.
      listOrgWallets(
        organizationId,
        role === "owner" && authMethod === "session"
      ),
      addWalletStatus(organizationId),
    ]);
    return NextResponse.json({ wallets, addWallet });
  } catch (error) {
    logSystemError(
      ErrorCategory.DATABASE,
      "[OrgWallets] Failed to list wallets",
      error,
      {
        endpoint: "/api/organizations/[organizationId]/wallets",
        operation: "get",
      }
    );
    return NextResponse.json(
      { error: "Could not load wallets. Try again in a minute." },
      { status: 500 }
    );
  }
}
