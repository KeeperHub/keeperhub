import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import {
  isAnonymousUserShape,
  logAnonymousExecutionBlock,
} from "@/lib/auth-anonymous-guard";
import { HttpStatus } from "@/lib/http-status";
import { ErrorCategory, logSystemError } from "@/lib/logging";
import {
  clampScope,
  normalizeScope,
  roleScopeCeiling,
  SCOPE_MCP_READ,
  scopeExceeds,
} from "@/lib/mcp/oauth-scopes";
import {
  AUTH_CODE_TTL_MS,
  getOAuthClient,
  storeAuthCode,
} from "@/lib/mcp/oauth-store";
import { isAllowedRedirectUri } from "@/lib/mcp/redirect-uri";
import { getScopePolicyForMint, policyCeiling } from "@/lib/mcp/scope-policy";
import { STEP_UP_ACTIONS } from "@/lib/mfa/step-up-policy";
import { authorizeAction } from "@/lib/middleware/authorize-action";
import { getOrgContext } from "@/lib/middleware/org-context";
import { OrgRoles } from "@/lib/organization/role-label";

const NO_STORE = { headers: { "Cache-Control": "no-store" } };

function refuse(status: number, code: string, error: string): NextResponse {
  return NextResponse.json({ error, code }, { status, ...NO_STORE });
}

function sendTo(
  redirectUri: string,
  params: Record<string, string | undefined>
): NextResponse {
  const url = new URL(redirectUri);
  for (const [name, value] of Object.entries(params)) {
    if (value) {
      url.searchParams.set(name, value);
    }
  }
  return NextResponse.json({ redirectTo: url.toString() }, NO_STORE);
}

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

/**
 * POST /api/user/agent-access: approves an app on the OAuth consent page.
 * Anything above read can send funds, so it asks for the same codes as
 * creating an API key. Not under /api/oauth/, which skips the CSRF check.
 */
export async function POST(request: Request): Promise<NextResponse> {
  try {
    const session = await auth.api.getSession({ headers: request.headers });
    if (!session?.user) {
      return refuse(
        HttpStatus.UNAUTHORIZED,
        "unauthorized",
        "You are signed out. Reload this page to sign in again."
      );
    }
    const parsed: unknown = await request.json().catch(() => null);
    const body = (parsed && typeof parsed === "object" ? parsed : {}) as Record<
      string,
      unknown
    >;
    const clientId = text(body.clientId);
    const redirectUri = text(body.redirectUri);
    const codeChallenge = text(body.codeChallenge);
    const state = text(body.state);
    const client = clientId ? await getOAuthClient(clientId) : null;
    if (
      !(
        clientId &&
        redirectUri &&
        codeChallenge &&
        body.codeChallengeMethod === "S256" &&
        client?.redirectUris.includes(redirectUri) &&
        isAllowedRedirectUri(redirectUri)
      )
    ) {
      return refuse(
        HttpStatus.BAD_REQUEST,
        "invalid_request",
        "This request is not valid. Start again from the app."
      );
    }

    // Anonymous accounts must never be issued an mcp token.
    if (isAnonymousUserShape(session.user)) {
      logAnonymousExecutionBlock("oauth_consent", session.user.id);
      return refuse(
        HttpStatus.FORBIDDEN,
        "anonymous_account",
        "Create an account first, then reload this page."
      );
    }

    // Refused when the active organization is not the one the page showed.
    const orgContext = await getOrgContext();
    const orgId = orgContext.organization?.id;
    const organizationId = orgId ?? session.user.id;
    if (body.organizationId !== organizationId) {
      return refuse(
        HttpStatus.CONFLICT,
        "organization_changed",
        "Your active organization changed. Reload this page to see which one you are approving for."
      );
    }

    // The organization's limit and the person's role apply here too, so a
    // connection never starts above them.
    const scope = clampScope(
      normalizeScope(text(body.scope) ?? ""),
      roleScopeCeiling(orgContext.member?.role) ??
        policyCeiling(
          await getScopePolicyForMint(session.user.id, organizationId)
        )
    );

    if (scopeExceeds(scope, SCOPE_MCP_READ)) {
      const authorized = await authorizeAction({
        session,
        action: STEP_UP_ACTIONS.agentAccess,
        roleFloor: orgId ? OrgRoles.MEMBER : "none",
        organizationId: orgId,
        body: {
          code: text(body.code),
          emailOtp: text(body.emailOtp),
          signature: text(body.signature),
        },
        headers: request.headers,
      });
      if (!authorized.ok) {
        return authorized.response;
      }
    }

    const code = crypto.randomUUID().replace(/-/g, "");
    await storeAuthCode({
      code,
      clientId,
      redirectUri,
      scope,
      userId: session.user.id,
      organizationId,
      codeChallenge,
      codeChallengeMethod: "S256",
      expiresAt: Date.now() + AUTH_CODE_TTL_MS,
    });
    return sendTo(redirectUri, { code, state });
  } catch (error) {
    logSystemError(ErrorCategory.AUTH, "[Agent access] Approve failed", error, {
      endpoint: "/api/user/agent-access",
    });
    return refuse(
      HttpStatus.INTERNAL_SERVER_ERROR,
      "server_error",
      "Could not approve this app"
    );
  }
}
