import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { keepCliLoginOrganization } from "@/lib/cli-login-organization";
import { db } from "@/lib/db";
import { organization } from "@/lib/db/schema";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import { SCOPE_MCP_ADMIN, scopeLabel } from "@/lib/mcp/oauth-scopes";
import { STEP_UP_ACTIONS } from "@/lib/mfa/step-up-policy";
import { authorizeAction } from "@/lib/middleware/authorize-action";
import { defaultMembership } from "@/lib/organization/default-membership";
import { canEditOrg, OrgRoles } from "@/lib/organization/role-label";
import { CLI_KEY_DAYS, cliKeyScope } from "@/lib/organization-api-key";
import { getOrgRole } from "@/lib/security/org-role";

const NO_STORE = { headers: { "Cache-Control": "no-store" } };

function refuse(status: number, code: string, error: string): NextResponse {
  return NextResponse.json({ error, code }, { status, ...NO_STORE });
}

const signInFirst = (): NextResponse =>
  refuse(401, "unauthorized", "Sign in to authorize the CLI");

const noAccess = (): NextResponse =>
  refuse(
    403,
    "cli_not_available",
    "CLI login needs the Member role or higher. Ask an Admin of your organization to change your role."
  );

const codeUnusable = (): NextResponse =>
  refuse(
    409,
    "code_unusable",
    "This code is wrong, expired or already used. Run kh auth login again."
  );

/** The organization a CLI login by this person gets its key for. */
async function cliTarget(
  userId: string
): Promise<{ organizationId: string; role: string } | null> {
  const membership = await defaultMembership(userId);
  if (!membership) {
    return null;
  }
  const { organizationId } = membership;
  const role = await getOrgRole(userId, organizationId);
  return role && canEditOrg(role) ? { organizationId, role } : null;
}

/** GET /api/user/cli-login: what approving a CLI login would hand out. */
export async function GET(request: Request): Promise<NextResponse> {
  try {
    const session = await auth.api.getSession({ headers: request.headers });
    if (!session?.user) {
      return signInFirst();
    }
    const userId = session.user.id;
    const target = await cliTarget(userId);
    if (!target) {
      return noAccess();
    }
    const [org] = await db
      .select({ name: organization.name })
      .from(organization)
      .where(eq(organization.id, target.organizationId))
      .limit(1);
    const scope = await cliKeyScope({ userId, ...target });
    return NextResponse.json(
      {
        organizationId: target.organizationId,
        organizationName: org?.name ?? "",
        access: scopeLabel(scope ?? SCOPE_MCP_ADMIN),
        days: CLI_KEY_DAYS,
      },
      NO_STORE
    );
  } catch (error) {
    logSystemError(ErrorCategory.AUTH, "[CLI login] Details failed", error, {
      endpoint: "/api/user/cli-login",
    });
    return refuse(500, "server_error", "Could not load the CLI login");
  }
}

/** Ties the code to this account; false when it cannot be approved here. */
async function claimCode(userCode: string, headers: Headers): Promise<boolean> {
  const claimed = await auth.api
    .deviceVerify({ query: { user_code: userCode }, headers })
    .catch(() => null);
  // client_id is only returned to the account that holds the code.
  return claimed?.status === "pending" && "client_id" in claimed;
}

/**
 * POST /api/user/cli-login: approves a CLI login behind the same step-up as
 * creating an API key. The built-in approve endpoint is switched off.
 */
export async function POST(request: Request): Promise<NextResponse> {
  try {
    const session = await auth.api.getSession({ headers: request.headers });
    if (!session?.user) {
      return signInFirst();
    }
    const body = (await request.json().catch(() => null)) as {
      userCode?: unknown;
      organizationId?: unknown;
      code?: string;
      emailOtp?: string;
      signature?: string;
    } | null;
    const userCode = body?.userCode;
    if (!body || typeof userCode !== "string" || userCode === "") {
      return codeUnusable();
    }
    const target = await cliTarget(session.user.id);
    if (!target) {
      return noAccess();
    }
    if (body.organizationId !== target.organizationId) {
      return refuse(
        409,
        "organization_changed",
        "Your organizations changed. Reload this page to see which one the CLI gets access to."
      );
    }
    // Checked first, so nobody enters codes for a login that already expired.
    if (!(await claimCode(userCode, request.headers))) {
      return codeUnusable();
    }
    const authorized = await authorizeAction({
      session,
      action: STEP_UP_ACTIONS.cliLogin,
      roleFloor: OrgRoles.MEMBER,
      organizationId: target.organizationId,
      body,
      headers: request.headers,
    });
    if (!authorized.ok) {
      return authorized.response;
    }
    // Before the approval, so the CLI never collects a login without it.
    const kept = await keepCliLoginOrganization({
      userCode,
      userId: session.user.id,
      organizationId: target.organizationId,
    });
    if (!kept) {
      return codeUnusable();
    }
    const approved = await auth.api
      .deviceApprove({ body: { userCode }, headers: request.headers })
      .catch(() => null);
    return approved?.success
      ? NextResponse.json({ success: true }, NO_STORE)
      : codeUnusable();
  } catch (error) {
    logSystemError(ErrorCategory.AUTH, "[CLI login] Approve failed", error, {
      endpoint: "/api/user/cli-login",
    });
    return refuse(500, "server_error", "Could not authorize the CLI");
  }
}
