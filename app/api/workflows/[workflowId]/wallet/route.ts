import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import { STEP_UP_ACTIONS } from "@/lib/mfa/step-up-policy";
import {
  authorizeAction,
  hasTwoFactor,
  secondFactorPending,
} from "@/lib/middleware/authorize-action";
import { getDualAuthContext } from "@/lib/middleware/auth-helpers";
import { isCrossOrgTokenCaller } from "@/lib/middleware/org-binding";
import { isManagerRole } from "@/lib/notifications/failure-alerts/constants";
import { readFields } from "@/lib/org/transfer-body";
import {
  WALLET_AUDIT_ACTION,
  WALLET_ERROR,
} from "@/lib/org-wallets/constants";
import {
  listOrgWallets,
  saveWorkflowWalletSetting,
} from "@/lib/org-wallets/repository";
import {
  checkWorkflowWalletChange,
  loadOrganizationName,
  loadWalletWorkflow,
  workflowWalletDetails,
  workflowWalletView,
} from "@/lib/org-wallets/workflow-wallet";
import { buildAuditMetadata, recordAuditEvent } from "@/lib/security/audit-log";
import { getOrgRole } from "@/lib/security/org-role";
import {
  authenticatorMissing,
  walletRefusal,
} from "../../../organizations/[organizationId]/wallets/_lib/owner";

type Context = {
  params: Promise<{ workflowId: string }>;
};

const ENDPOINT = "/api/workflows/[workflowId]/wallet";

function notFound(): NextResponse {
  return NextResponse.json(
    { error: "Workflow not found.", code: WALLET_ERROR.WORKFLOW_NOT_FOUND },
    { status: 404 }
  );
}

function failed(message: string): NextResponse {
  return NextResponse.json({ error: message }, { status: 500 });
}

// A wallet id, or null for no fallback; anything else is refused.
function walletIdField(value: unknown, nullable: boolean): string | null | undefined {
  if (typeof value === "string" && value.trim() !== "") {
    return value.trim();
  }
  return nullable && value === null ? null : undefined;
}

/**
 * GET /api/workflows/:workflowId/wallet
 *
 * The workflow's wallet and fallback, the org's wallets, and which each may
 * take. Any member of the workflow's org; any token of that org.
 */
export async function GET(
  request: Request,
  context: Context
): Promise<NextResponse> {
  try {
    const { workflowId } = await context.params;
    const authContext = await getDualAuthContext(request);
    if ("error" in authContext) {
      return NextResponse.json(
        { error: authContext.error, code: authContext.code },
        { status: authContext.status }
      );
    }
    const { userId, organizationId: callerOrgId, authMethod } = authContext;
    const workflow = await loadWalletWorkflow(workflowId);
    if (!workflow) {
      return notFound();
    }
    const role =
      authMethod === "session" && userId
        ? await getOrgRole(userId, workflow.organizationId)
        : null;
    // Unknown and other-org workflows answer the same.
    if (
      isCrossOrgTokenCaller(authMethod, callerOrgId, workflow.organizationId) ||
      (authMethod === "session" &&
        (role === null || callerOrgId !== workflow.organizationId))
    ) {
      return notFound();
    }
    const view = await workflowWalletView(
      workflow,
      authMethod === "session" && role !== null && isManagerRole(role)
    );
    if (!view) {
      return NextResponse.json(
        {
          error: "This organization has no wallet yet.",
          code: WALLET_ERROR.NO_PRIMARY,
        },
        { status: 409 }
      );
    }
    return NextResponse.json(view);
  } catch (error) {
    logSystemError(
      ErrorCategory.DATABASE,
      "[OrgWallets] Failed to load a workflow's wallet",
      error,
      { endpoint: ENDPOINT, operation: "get" }
    );
    return failed("Could not load the workflow's wallet. Try again in a minute.");
  }
}

/**
 * PUT /api/workflows/:workflowId/wallet
 *
 * Sets the workflow's wallet and fallback: body { walletId, fallbackWalletId
 * (null for none), code, signature? }. Owners and admins of the workflow's
 * org, browser session only, with an authenticator code (wallet accounts also
 * sign). A run that has already signed keeps the wallets it signed with.
 * With check: true it saves nothing and asks for no code.
 */
export async function PUT(
  request: Request,
  context: Context
): Promise<NextResponse> {
  try {
    const { workflowId } = await context.params;
    const session = await auth.api.getSession({ headers: request.headers });
    if (!session?.user?.id) {
      return NextResponse.json(
        { error: "Sign in to continue.", code: "unauthorized" },
        { status: 401 }
      );
    }
    const workflow = await loadWalletWorkflow(workflowId);
    const activeOrgId = (
      session.session as { activeOrganizationId?: string | null }
    ).activeOrganizationId;
    if (!workflow || activeOrgId !== workflow.organizationId) {
      return notFound();
    }
    const { organizationId } = workflow;
    const role = await getOrgRole(session.user.id, organizationId);
    if (role === null) {
      return notFound();
    }
    if (!isManagerRole(role)) {
      return walletRefusal({
        ok: false,
        code: WALLET_ERROR.NOT_MANAGER,
        message: "Only owners and admins can change a workflow's wallet.",
      });
    }

    const pending = secondFactorPending(session);
    if (pending) {
      return pending;
    }

    const { fields, factors } = await readFields(request);
    const walletId = walletIdField(fields.walletId, false);
    const fallbackWalletId = walletIdField(fields.fallbackWalletId, true);
    if (typeof walletId !== "string" || fallbackWalletId === undefined) {
      return NextResponse.json(
        {
          error:
            "Send walletId, and fallbackWalletId as a wallet id or null.",
          code: "invalid_body",
        },
        { status: 400 }
      );
    }
    const next = { walletId, fallbackWalletId };
    const checked = await checkWorkflowWalletChange({
      organizationId,
      workflowId,
      nodes: workflow.nodes,
      next,
    });
    if (!checked.ok) {
      return walletRefusal(checked);
    }
    if (!checked.changed) {
      return NextResponse.json({ workflowId, ...next, changed: false });
    }
    if (!(await hasTwoFactor(session.user.id))) {
      return authenticatorMissing();
    }
    // A check asks only whether the change would be accepted, before any code.
    if (fields.check === true) {
      return NextResponse.json({
        workflowId,
        ...next,
        changed: true,
        checked: true,
        ...(checked.notice && { notice: checked.notice }),
      });
    }
    const [wallets, organizationName] = await Promise.all([
      listOrgWallets(organizationId),
      loadOrganizationName(organizationId),
    ]);
    const authorized = await authorizeAction({
      session,
      action: STEP_UP_ACTIONS.workflowWalletSet,
      roleFloor: "admin",
      organizationId,
      body: { code: factors.code, signature: factors.signature },
      headers: request.headers,
      details: workflowWalletDetails(
        { ...workflow, organizationName },
        wallets,
        next
      ),
    });
    if (!authorized.ok) {
      return authorized.response;
    }

    await saveWorkflowWalletSetting({
      workflowId,
      organizationId,
      primaryWalletId: checked.primaryWalletId,
      setByUserId: session.user.id,
      ...next,
    });
    await recordAuditEvent({
      actor: {
        userId: session.user.id,
        organizationId,
        authMethod: "session",
      },
      action: WALLET_AUDIT_ACTION.WORKFLOW_WALLET_CHANGED,
      resourceType: "workflow",
      resourceId: workflowId,
      before: {
        walletId: checked.current.walletId,
        fallbackWalletId: checked.current.fallbackWalletId,
      },
      after: next,
      metadata: {
        ...buildAuditMetadata(request),
        workflowId,
        fromWalletId: checked.current.walletId,
        toWalletId: next.walletId,
        fromFallbackWalletId: checked.current.fallbackWalletId,
        toFallbackWalletId: next.fallbackWalletId,
      },
    });
    return NextResponse.json({
      workflowId,
      ...next,
      changed: true,
      ...(checked.notice && { notice: checked.notice }),
    });
  } catch (error) {
    logSystemError(
      ErrorCategory.DATABASE,
      "[OrgWallets] Failed to set a workflow's wallet",
      error,
      { endpoint: ENDPOINT, operation: "put" }
    );
    return failed("Could not change the workflow's wallet. Try again in a minute.");
  }
}
