import { and, eq, isNull, or } from "drizzle-orm";
import type { NextResponse } from "next/server";
import { authenticateApiKey } from "@/lib/api-key-auth";
import { auth } from "@/lib/auth";
import { isAnonymousUserShape } from "@/lib/auth-anonymous-guard";
import { db } from "@/lib/db";
import { member, organization } from "@/lib/db/schema";
import {
  type ApiErrorCode,
  ApiErrorCodes,
  apiError,
} from "@/lib/errors/api-envelope";
import { authenticateOAuthToken } from "@/lib/mcp/oauth-auth";
import { getOrgContext } from "@/lib/middleware/org-context";
import { isViewerRole } from "@/lib/organization/role-label";
import {
  isStateChangingMethod,
  isViewerExemptMutation,
  VIEWER_READ_ONLY_ERROR,
} from "@/lib/security/viewer-policy";
import {
  hasSessionCookie,
  isTrustedOrigin,
  normaliseOrigin,
} from "@/lib/trusted-origins";

/**
 * An auth rejection, carrying both halves the documented error envelope needs.
 *
 * `code` is the stable value an integrator branches on; `error` stays the human
 * sentence and becomes `detail` once a route emits the envelope via `apiError`.
 * Routes not yet migrated keep returning `error` as-is, so adopting the code is
 * incremental rather than a flag day.
 */
export type AuthFailure = {
  error: string;
  // `mfa_required` sits outside the documented set on purpose: the dialog
  // branches on it to route into step-up rather than showing a dead error, and
  // the docs already allow a route to raise a more specific code.
  code:
    | ApiErrorCode
    | "mfa_required"
    | "policy_denied"
    | typeof VIEWER_READ_ONLY_ERROR.code;
  status: number;
};

/**
 * Defence-in-depth CSRF check for session-authed routes. The root proxy
 * (`proxy.ts`) is the primary enforcement; this runs again on the small
 * set of routes that resolve auth via `getDualAuthContext`, so a misconfigured
 * matcher can't silently bypass the protection. See KEEP-240.
 *
 * Skipped for OAuth Bearer and API-key callers because those auth methods are
 * intentionally cross-origin and not vulnerable to cookie CSRF.
 */
function checkSessionOrigin(request: Request): AuthFailure | null {
  const method = request.method.toUpperCase();
  if (!isStateChangingMethod(method)) {
    return null;
  }
  // Only enforce when the request actually carries the better-auth session
  // cookie. Bearer/API-key callers that traverse Cloudflare Access carry
  // CF tokens but no session token, and shouldn't be gated.
  if (!hasSessionCookie(request.headers)) {
    return null;
  }

  const raw = request.headers.get("origin") ?? request.headers.get("referer");
  const origin = normaliseOrigin(raw);
  const path = (() => {
    try {
      return new URL(request.url).pathname;
    } catch {
      return "<unparseable>";
    }
  })();

  if (!origin) {
    console.info("[csrf] blocked: missing origin (session)", { method, path });
    return {
      error: "Invalid origin",
      code: ApiErrorCodes.UNAUTHORIZED,
      status: 403,
    };
  }
  if (!isTrustedOrigin(origin)) {
    console.info("[csrf] blocked: untrusted origin (session)", {
      method,
      path,
      origin,
    });
    return {
      error: "Invalid origin",
      code: ApiErrorCodes.UNAUTHORIZED,
      status: 403,
    };
  }
  return null;
}

export type AuthMethod = "oauth" | "api-key" | "session";

export const ORG_HEADER = "x-organization-id";

/**
 * KEEP-563: resolve the session-auth caller's effective organization, taking
 * an optional `X-Organization-Id` request header into account.
 *
 * The header accepts either an organization id (`UvQQ...`) or a slug
 * (`keeperhub-observability`). When set, we require the caller to be a
 * member of the target org; otherwise we return an error so the route can
 * reject the request rather than silently fall back to the session default.
 *
 * Hard org-scoping for API keys and OAuth tokens is unchanged: those callers
 * never read this header. Only session auth honors it, because only session
 * auth carries a multi-org identity.
 *
 * Also returns the caller's role in the resolved org from the same query, so
 * the proxy's viewer gate and the routes agree on both the org and the role.
 */
export async function resolveSessionOrg(
  request: Request,
  userId: string,
  defaultOrgId: string | null
): Promise<
  { organizationId: string | null; role: string | null } | AuthFailure
> {
  const raw = request.headers.get(ORG_HEADER)?.trim();
  if (!raw) {
    if (!defaultOrgId) {
      // No active org on the session yet (e.g. a brand-new signup whose
      // session.create active-org backfill has not landed). Fall back to the
      // caller's first non-deactivated membership so their own writes are not
      // rejected with a spurious "no active organization". This only ever
      // resolves an org the user already belongs to.
      const [membership] = await db
        .select({ organizationId: member.organizationId, role: member.role })
        .from(member)
        .innerJoin(organization, eq(organization.id, member.organizationId))
        .where(
          and(eq(member.userId, userId), isNull(organization.deactivatedAt))
        )
        .limit(1);
      return {
        organizationId: membership?.organizationId ?? null,
        role: membership?.role ?? null,
      };
    }
    // A deactivated org (its owner was deactivated and the cascade fired) is
    // inaccessible to its members even though their session still points at
    // it. Surface it as not-found, matching the header path's enumeration-safe
    // response, so members lose access without leaking the deactivated state.
    const [defaultOrg] = await db
      .select({ deactivatedAt: organization.deactivatedAt, role: member.role })
      .from(organization)
      .leftJoin(
        member,
        and(
          eq(member.organizationId, organization.id),
          eq(member.userId, userId)
        )
      )
      .where(eq(organization.id, defaultOrgId))
      .limit(1);
    if (!defaultOrg || defaultOrg.deactivatedAt) {
      return {
        error: "Organization not found",
        code: ApiErrorCodes.NOT_FOUND,
        status: 404,
      };
    }
    return { organizationId: defaultOrgId, role: defaultOrg.role ?? null };
  }

  // Single query joining organization to the caller's membership row. We can't
  // branch on "org exists but you're not a member" vs "org does not exist"
  // because the difference between those two responses would let any
  // authenticated user enumerate org ids and slugs. A deactivated org is
  // excluded here too, so it reads as not-found rather than accessible.
  const match = await db
    .select({ id: organization.id, role: member.role })
    .from(organization)
    .innerJoin(
      member,
      and(eq(member.organizationId, organization.id), eq(member.userId, userId))
    )
    .where(
      and(
        or(eq(organization.id, raw), eq(organization.slug, raw)),
        isNull(organization.deactivatedAt)
      )
    )
    .limit(1);

  const targetOrgId = match[0]?.id;
  if (!targetOrgId) {
    return {
      error: "Organization not found",
      code: ApiErrorCodes.NOT_FOUND,
      status: 404,
    };
  }

  return { organizationId: targetOrgId, role: match[0]?.role ?? null };
}

function viewerRefusal(): AuthFailure {
  return {
    error: VIEWER_READ_ONLY_ERROR.error,
    code: VIEWER_READ_ONLY_ERROR.code,
    status: 403,
  };
}

/**
 * Refuses a viewer's state-changing session request in the route itself, so a
 * write never depends on the proxy gate (or its cache) alone. Paths a viewer
 * may write to use the same allowlist as the proxy.
 */
function viewerSessionRefusal(
  request: Request,
  role: string | null
): AuthFailure | null {
  if (
    isViewerRole(role) &&
    isStateChangingMethod(request.method) &&
    !isViewerExemptMutation(new URL(request.url).pathname)
  ) {
    return viewerRefusal();
  }
  return null;
}

/**
 * A viewer's API key or MCP token refused for a write, returned as the same 403
 * a viewer's session gets rather than falling through to a bare 401.
 */
function bearerViewerRefusal(result: { code?: string }): AuthFailure | null {
  return result.code === VIEWER_READ_ONLY_ERROR.code ? viewerRefusal() : null;
}

export type DualAuthContext =
  | {
      userId: string | null;
      organizationId: string | null;
      authMethod: AuthMethod;
      apiKeyId: string | null;
      scope?: string;
      isAnonymous: boolean;
    }
  | AuthFailure;

export type ResolvedAuthContext = Exclude<DualAuthContext, { error: string }>;

/**
 * True when a credential resolved to a principal (user and/or organization)
 * that authorization can be evaluated against. `required: false` callers get a
 * null-principal context both when no credential was sent and when one was
 * sent but failed, so this is the check that separates "somebody" from
 * "nobody" - it is not evidence that the credential was valid.
 *
 * Note it does not exclude `isAnonymous`: a better-auth anonymous account is a
 * real principal with its own organization, and every authorization helper
 * (getWorkflowAccess) treats it as one.
 */
export function hasResolvedPrincipal(
  authContext: DualAuthContext
): authContext is ResolvedAuthContext {
  if ("error" in authContext) {
    return false;
  }
  return Boolean(authContext.userId || authContext.organizationId);
}

/**
 * Sentinel error returned by getDualAuthContext when the user holds a
 * session that login-risk detection flagged and they have TOTP enrolled.
 * The session itself is valid (and the cookie still authenticates them
 * for step-up routes), but every other route refuses the request until
 * the step-up flow at /verify-mfa flips sessions.requires_mfa back off.
 * Client code branches on `code === "mfa_required"` to redirect to the
 * verify page rather than treating it as a generic 403.
 */
export const MFA_REQUIRED_ERROR = {
  error: "MFA verification required",
  status: 403,
  code: "mfa_required",
} as const satisfies AuthFailure;

/**
 * Stable label set to attach to log entries on dual-auth routes so we can
 * answer "which credential made this call" in incident review. Routes pass
 * the spread of this into their existing logSystemError / logUserError
 * label objects.
 *
 * Two design choices worth calling out:
 *
 * - `authMethod` widens to "unknown" for the pre-auth / auth-failure case,
 *   so log entries can never falsely claim a request authenticated as a
 *   session when auth never resolved.
 * - `apiKeyId` is omitted entirely when no key authenticated the request,
 *   rather than emitting a sentinel like "none" which would be
 *   indistinguishable in structured-log indexes from a real key id
 *   literally named "none".
 *
 * Shaped as Record<string, string> so it spreads directly into label
 * argument types without further coercion.
 */
export type AuthAuditLabels = Record<string, string>;

/**
 * Default audit labels for a code path that has not yet resolved an auth
 * context (or whose context resolution failed). Routes hoist this above
 * their try block so a catch fired before auth populates the audit gets a
 * non-misleading value.
 */
export const UNAUTHENTICATED_AUDIT: AuthAuditLabels = {
  authMethod: "unknown",
};

export function auditFromAuth(
  ctx:
    | DualAuthContext
    | { authMethod: AuthMethod; apiKeyId: string | null }
    | null
    | undefined
): AuthAuditLabels {
  if (!ctx || "error" in ctx) {
    return UNAUTHENTICATED_AUDIT;
  }
  if (ctx.apiKeyId) {
    return { authMethod: ctx.authMethod, apiKeyId: ctx.apiKeyId };
  }
  return { authMethod: ctx.authMethod };
}

/**
 * Check for MCP OAuth JWT token authentication.
 * These tokens are issued by the MCP OAuth flow and forwarded
 * by the MCP server when calling downstream API endpoints.
 */
async function resolveOAuthToken(request: Request): Promise<
  | {
      userId: string | null;
      organizationId: string | null;
      scope?: string;
    }
  | AuthFailure
  | null
> {
  const result = await authenticateOAuthToken(request);
  if (!result.authenticated) {
    return bearerViewerRefusal(result);
  }
  return {
    userId: result.userId ?? null,
    organizationId: result.organizationId ?? null,
    scope: result.scope,
  };
}

/**
 * Resolves user and organization context from OAuth token, API key, or session auth.
 * For API key auth, userId is the key creator (if available).
 * API keys are hard-scoped to their creation org (no cross-org override).
 *
 * @param required - If true (default), returns 401 when no auth method succeeds.
 *   Set to false for routes that allow unauthenticated access (e.g. public workflows).
 */
async function getDualAuthContextInner(
  request: Request,
  options?: { required?: boolean }
): Promise<DualAuthContext> {
  const required = options?.required ?? true;

  const oauthAuth = await resolveOAuthToken(request);
  if (oauthAuth && "error" in oauthAuth) {
    return oauthAuth;
  }
  if (oauthAuth) {
    // Anonymous subjects are rejected inside authenticateOAuthToken, so a
    // resolved token always belongs to a real account.
    return {
      ...oauthAuth,
      authMethod: "oauth",
      apiKeyId: null,
      isAnonymous: false,
    };
  }

  const apiKeyAuth = await authenticateApiKey(request);
  if (apiKeyAuth.authenticated) {
    return resolveApiKeyContext(apiKeyAuth);
  }
  const keyRefusal = bearerViewerRefusal(apiKeyAuth);
  if (keyRefusal) {
    return keyRefusal;
  }

  const originError = checkSessionOrigin(request);
  if (originError) {
    return originError;
  }

  const session = await auth.api.getSession({ headers: request.headers });
  if (!session?.user && required) {
    return {
      error: "Unauthorized",
      code: ApiErrorCodes.UNAUTHORIZED,
      status: 401,
    };
  }
  if (!session?.user) {
    return {
      userId: null,
      organizationId: null,
      authMethod: "session",
      apiKeyId: null,
      isAnonymous: false,
    };
  }

  // Quarantined session: login risk detection flagged the sign-in and the
  // user has TOTP enrolled. Refuse the request until /verify-mfa clears
  // the flag. The session is still usable on the step-up endpoints
  // themselves; those resolve auth directly via auth.api.getSession
  // rather than getDualAuthContext.
  const sessionRow = (session as { session?: { requiresMfa?: boolean } })
    .session;
  if (sessionRow?.requiresMfa === true) {
    return MFA_REQUIRED_ERROR;
  }

  const orgContext = await getOrgContext();
  const orgResult = await resolveSessionOrg(
    request,
    session.user.id,
    orgContext.organization?.id ?? null
  );
  if ("error" in orgResult) {
    return orgResult;
  }
  const viewerRefusal = viewerSessionRefusal(request, orgResult.role);
  if (viewerRefusal) {
    return viewerRefusal;
  }
  return {
    userId: session.user.id,
    organizationId: orgResult.organizationId,
    authMethod: "session",
    apiKeyId: null,
    isAnonymous: isAnonymousUserShape(session.user),
  };
}

function resolveApiKeyContext(apiKeyAuth: {
  organizationId?: string;
  userId?: string;
  apiKeyId?: string;
  scope?: string;
}): DualAuthContext {
  return {
    userId: apiKeyAuth.userId ?? null,
    organizationId: apiKeyAuth.organizationId ?? null,
    authMethod: "api-key",
    apiKeyId: apiKeyAuth.apiKeyId ?? null,
    scope: apiKeyAuth.scope,
    // Anonymous creators are rejected inside authenticateApiKey.
    isAnonymous: false,
  };
}

export type OrganizationAuthContext =
  | {
      organizationId: string;
      /**
       * Who is acting. Carried because the policy gate identifies its principal
       * from this shape, and without it the gate has nobody to decide about and
       * returns the context untouched. Every route resolved this way was
       * therefore ungoverned whatever the route manifest said about it.
       */
      userId: string;
      authMethod: AuthMethod;
      apiKeyId: string | null;
      // OAuth token scope (mcp:read|write|admin). Also set for scoped API keys.
      // Undefined for session callers and unscoped keys, which scopeSatisfies()
      // treats as full access. A viewer's session is mcp:read on writes.
      scope?: string;
    }
  | AuthFailure;

/**
 * Resolves the organization ID and audit context from OAuth, API key, or
 * session. Used by routes that only need org-level authorization but still
 * want authMethod / apiKeyId for logging.
 */
async function resolveOrganizationIdInner(
  request: Request
): Promise<OrganizationAuthContext> {
  const oauthAuth = await resolveOAuthToken(request);
  if (oauthAuth && "error" in oauthAuth) {
    return oauthAuth;
  }
  if (oauthAuth?.organizationId) {
    return {
      organizationId: oauthAuth.organizationId,
      userId: oauthAuth.userId ?? "",
      authMethod: "oauth",
      apiKeyId: null,
      scope: oauthAuth.scope,
    };
  }

  const apiKeyAuth = await authenticateApiKey(request);

  if (apiKeyAuth.authenticated) {
    const organizationId = apiKeyAuth.organizationId;
    if (!organizationId) {
      return {
        error: "No active organization",
        code: ApiErrorCodes.INVALID_INPUT,
        status: 400,
      };
    }
    return {
      organizationId,
      userId: apiKeyAuth.userId ?? "",
      authMethod: "api-key",
      apiKeyId: apiKeyAuth.apiKeyId ?? null,
      scope: apiKeyAuth.scope,
    };
  }
  const keyRefusal = bearerViewerRefusal(apiKeyAuth);
  if (keyRefusal) {
    return keyRefusal;
  }

  const originError = checkSessionOrigin(request);
  if (originError) {
    return originError;
  }

  const session = await auth.api.getSession({ headers: request.headers });
  if (!session?.user) {
    return {
      error: "Unauthorized",
      code: ApiErrorCodes.UNAUTHORIZED,
      status: 401,
    };
  }

  const orgContext = await getOrgContext();
  const orgResult = await resolveSessionOrg(
    request,
    session.user.id,
    orgContext.organization?.id ?? null
  );
  if ("error" in orgResult) {
    return orgResult;
  }
  if (!orgResult.organizationId) {
    return {
      error: "No active organization",
      code: ApiErrorCodes.INVALID_INPUT,
      status: 400,
    };
  }
  const viewerRefusal = viewerSessionRefusal(request, orgResult.role);
  if (viewerRefusal) {
    return viewerRefusal;
  }
  return {
    organizationId: orgResult.organizationId,
    userId: session.user.id,
    authMethod: "session",
    apiKeyId: null,
  };
}

/**
 * Resolves both organization ID and user ID from either OAuth, API key, or session.
 * Used by POST routes that need to track the creator.
 */
async function resolveCreatorContextInner(request: Request): Promise<
  | {
      organizationId: string;
      userId: string;
      authMethod: AuthMethod;
      apiKeyId: string | null;
      // OAuth token scope (mcp:read|write|admin). Also set for scoped API keys.
      // Undefined for session callers and unscoped keys, which scopeSatisfies()
      // treats as full access for backwards compatibility. A viewer's session
      // is mcp:read on writes.
      scope?: string;
    }
  | AuthFailure
> {
  const oauthAuth = await resolveOAuthToken(request);
  if (oauthAuth && "error" in oauthAuth) {
    return oauthAuth;
  }
  if (oauthAuth) {
    return validateCreatorFields(
      oauthAuth.organizationId,
      oauthAuth.userId,
      "oauth",
      null,
      oauthAuth.scope
    );
  }

  const apiKeyAuth = await authenticateApiKey(request);
  if (apiKeyAuth.authenticated) {
    return validateCreatorFields(
      apiKeyAuth.organizationId ?? null,
      apiKeyAuth.userId ?? null,
      "api-key",
      apiKeyAuth.apiKeyId ?? null,
      apiKeyAuth.scope
    );
  }
  const keyRefusal = bearerViewerRefusal(apiKeyAuth);
  if (keyRefusal) {
    return keyRefusal;
  }

  const originError = checkSessionOrigin(request);
  if (originError) {
    return originError;
  }

  const session = await auth.api.getSession({ headers: request.headers });
  if (!session?.user) {
    return {
      error: "Unauthorized",
      code: ApiErrorCodes.UNAUTHORIZED,
      status: 401,
    };
  }

  const context = await getOrgContext();
  const orgResult = await resolveSessionOrg(
    request,
    session.user.id,
    context.organization?.id ?? null
  );
  if ("error" in orgResult) {
    return orgResult;
  }
  if (!orgResult.organizationId) {
    return {
      error: "No active organization",
      code: ApiErrorCodes.INVALID_INPUT,
      status: 400,
    };
  }
  const viewerRefusal = viewerSessionRefusal(request, orgResult.role);
  if (viewerRefusal) {
    return viewerRefusal;
  }
  return {
    organizationId: orgResult.organizationId,
    userId: session.user.id,
    authMethod: "session",
    apiKeyId: null,
  };
}

function validateCreatorFields(
  organizationId: string | null | undefined,
  userId: string | null | undefined,
  authMethod: AuthMethod,
  apiKeyId: string | null,
  scope?: string
):
  | {
      organizationId: string;
      userId: string;
      authMethod: AuthMethod;
      apiKeyId: string | null;
      scope?: string;
    }
  | AuthFailure {
  if (!organizationId) {
    return {
      error: "No active organization",
      code: ApiErrorCodes.INVALID_INPUT,
      status: 400,
    };
  }
  if (!userId) {
    return {
      error: "Auth context missing user. Please recreate the API key.",
      code: ApiErrorCodes.UNAUTHORIZED,
      status: 400,
    };
  }
  return { organizationId, userId, authMethod, apiKeyId, scope };
}

/**
 * getDualAuthContext for routes that need both a user and an active
 * organization, as the creator-tracking routes do. A missing one comes back as
 * an AuthFailure, so the caller renders it with `authFailureResponse`.
 */
export async function getDualCreatorContext(request: Request): Promise<
  | {
      organizationId: string;
      userId: string;
      authMethod: AuthMethod;
      apiKeyId: string | null;
      scope?: string;
    }
  | AuthFailure
> {
  const context = await getDualAuthContext(request);
  if ("error" in context) {
    return context;
  }
  return validateCreatorFields(
    context.organizationId,
    context.userId,
    context.authMethod,
    context.apiKeyId,
    context.scope
  );
}

/**
 * Render an auth rejection as the documented error envelope.
 *
 * Routes that resolve auth through this module reject in the same shape, so
 * this is the one-liner that turns that rejection into `{error, detail,
 * request_id}` plus the `x-request-id` response header. Migrating a route is
 * swapping its `NextResponse.json({ error: ctx.error }, ...)` for this.
 */
export function authFailureResponse(
  failure: AuthFailure,
  requestHeaders: Headers
): NextResponse {
  return apiError({
    status: failure.status,
    code: failure.code,
    detail: failure.error,
    requestHeaders,
  });
}

/**
 * Policy runs after the principal is known and before the route body runs.
 *
 * Every route reaches an organization through one of these resolvers, so
 * wrapping them is what makes governance a property of the request rather than
 * of whether a route author remembered. A resolver that already refused is
 * returned untouched: the role floor decided first, and policy only subtracts.
 */
async function withPolicyGate<T>(
  request: Request,
  context: T
): Promise<T | AuthFailure> {
  if (context === null || typeof context !== "object") {
    return context;
  }
  if ("error" in context) {
    return context;
  }
  // Policy governs what an organization changes, so a read is not its business.
  // Deciding that from the method, before the policy module is even loaded,
  // keeps every read off this path entirely: nothing to import, nothing to
  // throw, and no cost on the requests that make up most of the traffic.
  if (!isStateChangingMethod(request.method)) {
    return context;
  }
  const { userId, organizationId } = context as unknown as {
    userId?: string | null;
    organizationId?: string | null;
  };
  // An organization with nobody acting in it is not a request policy can be
  // asked about, and letting it past makes every governed classification inert
  // for that credential. An organization API key whose creator row was deleted
  // arrives exactly this way, because the column is set null on delete and such
  // a key is deliberately still honoured. Refusing matches the gate itself,
  // which already refuses when the role cannot be established.
  if (organizationId && !userId) {
    return {
      error: "This action could not be attributed to anyone, so it is refused",
      code: "policy_denied",
      status: 403,
    };
  }
  // No organization resolved: there is no policy set to consult, and the route's
  // own auth decides whether that is allowed at all.
  if (!(userId && organizationId)) {
    return context;
  }
  try {
    const { policyRefusalFor } = await import("./policy-gate");
    const refusal = await policyRefusalFor(request, {
      organizationId,
      userId,
      authMethod: (context as unknown as { authMethod?: AuthMethod })
        .authMethod,
      apiKeyId: (context as unknown as { apiKeyId?: string | null }).apiKeyId,
    });
    return refusal ?? context;
  } catch {
    // The gate could not reach a decision. Letting this escape makes the route
    // report a fault of its own, which is both wrong about the cause and, for a
    // route that catches broadly, a way for an unreachable policy to end up
    // looking like a server error instead of a refusal. A check that cannot run
    // refuses, the same as one that runs and refuses.
    return {
      error:
        "This action could not be checked against the policy that governs it",
      code: "policy_denied",
      status: 403,
    };
  }
}

export async function getDualAuthContext(
  request: Request,
  options?: { required?: boolean }
): Promise<DualAuthContext> {
  return (await withPolicyGate(
    request,
    await getDualAuthContextInner(request, options)
  )) as DualAuthContext;
}

export async function resolveOrganizationId(
  request: Request
): Promise<OrganizationAuthContext> {
  return (await withPolicyGate(
    request,
    await resolveOrganizationIdInner(request)
  )) as OrganizationAuthContext;
}

export async function resolveCreatorContext(
  request: Request
): Promise<Awaited<ReturnType<typeof resolveCreatorContextInner>>> {
  return (await withPolicyGate(
    request,
    await resolveCreatorContextInner(request)
  )) as Awaited<ReturnType<typeof resolveCreatorContextInner>>;
}
