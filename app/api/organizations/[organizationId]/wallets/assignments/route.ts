import { NextResponse } from "next/server";
import { toChecksumAddress } from "@/lib/address-utils";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import { getDualAuthContext } from "@/lib/middleware/auth-helpers";
import { isCrossOrgTokenCaller } from "@/lib/middleware/org-binding";
import { WALLET_ERROR } from "@/lib/org-wallets/constants";
import { checkMultiWalletPlan } from "@/lib/org-wallets/policy";
import {
  findPrimaryWallet,
  hasSenderSafe,
  listOrgWallets,
  listWorkflowWalletAssignments,
} from "@/lib/org-wallets/repository";
import { planStateOf } from "@/lib/org-wallets/workflow-wallet-shared";
import { getOrgRole } from "@/lib/security/org-role";

type Context = { params: Promise<{ organizationId: string }> };

/**
 * GET /api/organizations/:organizationId/wallets/assignments
 *
 * Every live workflow of the org with its wallet, fallback and the wallet its
 * latest signing run started on. Any member; any token of the org.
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
    const primary = await findPrimaryWallet(organizationId);
    // Owners and admins in the browser change wallets, through the workflow's
    // PUT, which also needs this org to be the session's active one.
    const canChange =
      authMethod === "session" &&
      callerOrgId === organizationId &&
      (role === "owner" || role === "admin");
    if (!primary) {
      return NextResponse.json({
        assignments: [],
        wallets: [],
        canChange,
        choicesOpen: false,
        planState: "locked",
        safeSender: false,
      });
    }
    const [assignments, wallets, plan, safeSender] = await Promise.all([
      listWorkflowWalletAssignments(organizationId, primary.id),
      listOrgWallets(organizationId),
      checkMultiWalletPlan(organizationId),
      hasSenderSafe(organizationId),
    ]);
    return NextResponse.json({
      assignments,
      wallets: wallets.map((wallet) => ({
        id: wallet.id,
        label: wallet.label,
        address: toChecksumAddress(wallet.address),
        isPrimary: wallet.isPrimary,
      })),
      canChange,
      // Off the plan a workflow keeps its wallets or moves to the primary.
      choicesOpen: plan.ok,
      planState: planStateOf(plan),
      safeSender,
    });
  } catch (error) {
    logSystemError(
      ErrorCategory.DATABASE,
      "[OrgWallets] Failed to list workflow wallets",
      error,
      {
        endpoint: "/api/organizations/[organizationId]/wallets/assignments",
        operation: "get",
      }
    );
    return NextResponse.json(
      { error: "Could not load workflow wallets. Try again in a minute." },
      { status: 500 }
    );
  }
}
