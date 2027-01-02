import { NextResponse } from "next/server";
import { isWalletEmail } from "@/lib/auth/wallet-constants";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import { personLabel } from "@/lib/org/person-label";
import { offersDigest } from "@/lib/org/transfer-digest";
import { openLink } from "@/lib/org/transfer-link";

/**
 * GET /api/ownership-transfers/:token
 *
 * What the emailed link asks: which organization, who asked, until when.
 * Only for the signed-in admin it was sent to.
 */
export async function GET(
  request: Request,
  context: { params: Promise<{ token: string }> }
): Promise<NextResponse> {
  try {
    const { token } = await context.params;
    const opened = await openLink(request, token);
    if (!opened.ok) {
      return opened.response;
    }
    const { request: found } = opened;
    // Optional extra: when it cannot be read, the link still opens without it.
    const offerDigest = await offersDigest({
      organizationId: found.organizationId,
      previousOwnerUserId: found.fromUserId,
      newOwnerUserId: found.toUserId,
    }).catch((error: unknown) => {
      logSystemError(
        ErrorCategory.DATABASE,
        "[Transfer ownership] Digest lookup failed",
        error,
        { endpoint: "/api/ownership-transfers/[token]", operation: "digest" }
      );
      return false;
    });
    return NextResponse.json({
      organizationId: found.organizationId,
      organizationName: found.organizationName,
      fromName: personLabel({ name: found.fromName, email: found.fromEmail }),
      // Shown beside the name, which anyone can set; wallet logins are not mail.
      fromEmail: isWalletEmail(found.fromEmail) ? null : found.fromEmail,
      expiresAt: found.expiresAt.toISOString(),
      offerDigest,
    });
  } catch (error) {
    logSystemError(
      ErrorCategory.DATABASE,
      "[Transfer ownership] Link lookup failed",
      error,
      { endpoint: "/api/ownership-transfers/[token]", operation: "view" }
    );
    return NextResponse.json(
      { error: "Failed to load the ownership request" },
      { status: 500 }
    );
  }
}
