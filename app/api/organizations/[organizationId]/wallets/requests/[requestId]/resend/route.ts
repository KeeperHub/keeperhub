import { NextResponse } from "next/server";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import { resendWalletCode } from "@/lib/org-wallets/provisioning";
import { requireOwnerSession, walletRefusal } from "../../../_lib/owner";

type Context = {
  params: Promise<{ organizationId: string; requestId: string }>;
};

/**
 * POST /api/organizations/:organizationId/wallets/requests/:requestId/resend
 *
 * Emails a new code for the same request; the old code stops working. At most
 * two per request. Owner, browser session only.
 */
export async function POST(
  request: Request,
  context: Context
): Promise<NextResponse> {
  try {
    const { organizationId, requestId } = await context.params;
    const found = await requireOwnerSession(request, organizationId);
    if (!found.ok) {
      return found.response;
    }
    const resent = await resendWalletCode(found.owner, requestId);
    if (!resent.ok) {
      return walletRefusal(resent);
    }
    return NextResponse.json({
      codeExpiresAt: resent.codeExpiresAt.toISOString(),
      resendsLeft: resent.resendsLeft,
    });
  } catch (error) {
    logSystemError(
      ErrorCategory.DATABASE,
      "[OrgWallets] Failed to resend a wallet code",
      error,
      {
        endpoint:
          "/api/organizations/[organizationId]/wallets/requests/[requestId]/resend",
        operation: "post",
      }
    );
    return NextResponse.json(
      { error: "Could not send a new code. Try again in a minute." },
      { status: 500 }
    );
  }
}
