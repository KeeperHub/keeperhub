import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  mockAuthenticateApiKey,
  mockAuthenticateOAuthToken,
  mockGetSession,
  mockGetOrgContext,
  mockOrgLookup,
  mockDefaultOrgLookup,
} = vi.hoisted(() => ({
  mockAuthenticateApiKey: vi.fn(),
  mockAuthenticateOAuthToken: vi.fn(),
  mockGetSession: vi.fn(),
  mockGetOrgContext: vi.fn(),
  // resolveSessionOrg header path: a single org+member inner-join lookup.
  // The select chain is select().from().innerJoin().where().limit(). The result
  // is empty when either the org is unknown OR the caller is not a member --
  // both cases must be indistinguishable to avoid org enumeration.
  mockOrgLookup: vi.fn(),
  // resolveSessionOrg default path (no X-Organization-Id header): a separate
  // lookup of the session's default org to check it still exists and is not
  // deactivated. Chain is select().from().where().limit() (no innerJoin). A
  // missing row or a deactivatedAt value reads as not-found.
  mockDefaultOrgLookup: vi.fn(),
}));

vi.mock("@/lib/api-key-auth", () => ({
  authenticateApiKey: mockAuthenticateApiKey,
}));

vi.mock("@/lib/auth", () => ({
  auth: {
    api: {
      getSession: mockGetSession,
    },
  },
}));

vi.mock("@/lib/middleware/org-context", () => ({
  getOrgContext: mockGetOrgContext,
}));

vi.mock("@/lib/mcp/oauth-auth", () => ({
  authenticateOAuthToken: mockAuthenticateOAuthToken,
}));

vi.mock("@/lib/db", () => ({
  db: {
    select: () => ({
      from: () => ({
        // Header path: org joined to the caller's membership row.
        innerJoin: () => ({
          where: () => ({
            limit: () => mockOrgLookup(),
          }),
        }),
        // Default path: the session's default org (deactivation check) with
        // the caller's membership role left-joined in.
        leftJoin: () => ({
          where: () => ({
            limit: () => mockDefaultOrgLookup(),
          }),
        }),
      }),
    }),
  },
}));

vi.mock("@/lib/db/schema", () => ({
  member: {},
  organization: {},
}));

vi.mock("server-only", () => ({}));
// The gate has its own tests; here it must not stand between the resolver and
// what this file is about, which is how a principal is resolved.
vi.mock("@/lib/middleware/policy-gate", () => ({
  policyRefusalFor: async () => null,
}));

import {
  getDualAuthContext,
  getDualCreatorContext,
  resolveCreatorContext,
  resolveOrganizationId,
} from "@/lib/middleware/auth-helpers";

function makeRequest(
  headers: Record<string, string> = {},
  init: { method?: string; url?: string } = {}
): Request {
  return new Request(init.url ?? "http://localhost/test", {
    method: init.method ?? "GET",
    headers: new Headers(headers),
  });
}

describe("getDualAuthContext", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuthenticateOAuthToken.mockResolvedValue({ authenticated: false });
    // Default path: session default org exists and is active (deactivatedAt
    // null). Tests covering a deactivated/missing default org override this.
    mockDefaultOrgLookup.mockResolvedValue([{ deactivatedAt: null }]);
    // Membership fallback (no header, no default org): no membership by
    // default, so the session resolves to a null org. Header-path tests that
    // need a resolved org override this.
    mockOrgLookup.mockResolvedValue([]);
  });

  describe("OAuth authentication", () => {
    it("returns userId and organizationId from OAuth token", async () => {
      mockAuthenticateOAuthToken.mockResolvedValue({
        authenticated: true,
        userId: "user_oauth",
        organizationId: "org_oauth",
      });

      const result = await getDualAuthContext(makeRequest());

      expect(result).toEqual({
        userId: "user_oauth",
        organizationId: "org_oauth",
        authMethod: "oauth",
        isAnonymous: false,
        apiKeyId: null,
      });
      expect(mockAuthenticateApiKey).not.toHaveBeenCalled();
      expect(mockGetSession).not.toHaveBeenCalled();
    });

    it("propagates the OAuth token scope onto the context", async () => {
      mockAuthenticateOAuthToken.mockResolvedValue({
        authenticated: true,
        userId: "user_oauth",
        organizationId: "org_oauth",
        scope: "mcp:read",
      });

      const result = await getDualAuthContext(makeRequest());

      expect(result).toMatchObject({
        userId: "user_oauth",
        organizationId: "org_oauth",
        authMethod: "oauth",
        isAnonymous: false,
        apiKeyId: null,
        scope: "mcp:read",
      });
    });
  });

  describe("API key authentication", () => {
    it("returns userId and organizationId from API key", async () => {
      mockAuthenticateApiKey.mockResolvedValue({
        authenticated: true,
        organizationId: "org_123",
        userId: "user_creator",
      });

      const result = await getDualAuthContext(
        makeRequest({ Authorization: "Bearer kh_test" })
      );

      expect(result).toEqual({
        userId: "user_creator",
        organizationId: "org_123",
        authMethod: "api-key",
        isAnonymous: false,
        apiKeyId: null,
      });
      expect(mockGetSession).not.toHaveBeenCalled();
    });

    it("returns null userId when API key has no creator", async () => {
      mockAuthenticateApiKey.mockResolvedValue({
        authenticated: true,
        organizationId: "org_123",
      });

      const result = await getDualAuthContext(makeRequest());

      expect(result).toEqual({
        userId: null,
        organizationId: "org_123",
        authMethod: "api-key",
        isAnonymous: false,
        apiKeyId: null,
      });
    });

    it("propagates apiKeyId through to the auth context", async () => {
      mockAuthenticateApiKey.mockResolvedValue({
        authenticated: true,
        organizationId: "org_123",
        userId: "user_creator",
        apiKeyId: "key-abc",
      });

      const result = await getDualAuthContext(makeRequest());

      expect(result).toEqual({
        userId: "user_creator",
        organizationId: "org_123",
        authMethod: "api-key",
        isAnonymous: false,
        apiKeyId: "key-abc",
      });
    });

    it("ignores X-Organization-Id header (hard org-scoping)", async () => {
      mockAuthenticateApiKey.mockResolvedValue({
        authenticated: true,
        organizationId: "org_native",
        userId: "user_creator",
      });

      const result = await getDualAuthContext(
        makeRequest({
          Authorization: "Bearer kh_test",
          "X-Organization-Id": "org_other",
        })
      );

      expect(result).toEqual({
        userId: "user_creator",
        organizationId: "org_native",
        authMethod: "api-key",
        isAnonymous: false,
        apiKeyId: null,
      });
    });
  });

  describe("session authentication", () => {
    beforeEach(() => {
      mockAuthenticateApiKey.mockResolvedValue({ authenticated: false });
    });

    it("returns userId and organizationId from session", async () => {
      mockGetSession.mockResolvedValue({
        user: { id: "user_session" },
      });
      mockGetOrgContext.mockResolvedValue({
        organization: { id: "org_session" },
      });

      const result = await getDualAuthContext(makeRequest());

      expect(result).toEqual({
        userId: "user_session",
        organizationId: "org_session",
        authMethod: "session",
        isAnonymous: false,
        apiKeyId: null,
      });
    });

    it("returns null organizationId when user has no org", async () => {
      mockGetSession.mockResolvedValue({
        user: { id: "user_no_org" },
      });
      mockGetOrgContext.mockResolvedValue({ organization: null });

      const result = await getDualAuthContext(makeRequest());

      expect(result).toEqual({
        userId: "user_no_org",
        organizationId: null,
        authMethod: "session",
        isAnonymous: false,
        apiKeyId: null,
      });
    });

    describe("KEEP-563: X-Organization-Id override (session only)", () => {
      beforeEach(() => {
        mockGetSession.mockResolvedValue({ user: { id: "user_session" } });
        mockGetOrgContext.mockResolvedValue({
          organization: { id: "org_default" },
        });
      });

      it("honors header pointing at a different org the user is a member of", async () => {
        mockOrgLookup.mockResolvedValueOnce([{ id: "org_target" }]);

        const result = await getDualAuthContext(
          makeRequest({ "X-Organization-Id": "target-slug" })
        );

        expect(result).toEqual({
          userId: "user_session",
          organizationId: "org_target",
          authMethod: "session",
          isAnonymous: false,
          apiKeyId: null,
        });
      });

      it("returns 404 (no enumeration leak) when caller is not a member", async () => {
        mockOrgLookup.mockResolvedValueOnce([]);

        const result = await getDualAuthContext(
          makeRequest({ "X-Organization-Id": "other-org" })
        );

        expect(result).toEqual({
          error: "Organization not found",
          code: "not_found",
          status: 404,
        });
      });

      it("returns 404 (no enumeration leak) when the org id/slug is unknown", async () => {
        mockOrgLookup.mockResolvedValueOnce([]);

        const result = await getDualAuthContext(
          makeRequest({ "X-Organization-Id": "ghost-org" })
        );

        expect(result).toEqual({
          error: "Organization not found",
          code: "not_found",
          status: 404,
        });
      });

      it("falls back to session default when header is absent (active org)", async () => {
        mockDefaultOrgLookup.mockResolvedValueOnce([{ deactivatedAt: null }]);

        const result = await getDualAuthContext(makeRequest());

        expect(result).toEqual({
          userId: "user_session",
          organizationId: "org_default",
          authMethod: "session",
          isAnonymous: false,
          apiKeyId: null,
        });
        // Default path uses its own org-existence lookup, never the member
        // inner-join the header path runs.
        expect(mockOrgLookup).not.toHaveBeenCalled();
      });

      it("returns 404 when the session default org has been deactivated", async () => {
        mockDefaultOrgLookup.mockResolvedValueOnce([
          { deactivatedAt: new Date() },
        ]);

        const result = await getDualAuthContext(makeRequest());

        expect(result).toEqual({
          error: "Organization not found",
          code: "not_found",
          status: 404,
        });
        expect(mockOrgLookup).not.toHaveBeenCalled();
      });
    });
  });

  describe("no authentication", () => {
    beforeEach(() => {
      mockAuthenticateApiKey.mockResolvedValue({ authenticated: false });
      mockGetSession.mockResolvedValue(null);
    });

    it("returns 401 error when required (default)", async () => {
      const result = await getDualAuthContext(makeRequest());

      expect(result).toEqual({
        error: "Unauthorized",
        code: "unauthorized",
        status: 401,
      });
    });

    it("returns null values when not required", async () => {
      const result = await getDualAuthContext(makeRequest(), {
        required: false,
      });

      expect(result).toEqual({
        userId: null,
        organizationId: null,
        authMethod: "session",
        isAnonymous: false,
        apiKeyId: null,
      });
    });
  });

  describe("auth priority", () => {
    it("prefers OAuth over API key and session", async () => {
      mockAuthenticateOAuthToken.mockResolvedValue({
        authenticated: true,
        userId: "user_oauth",
        organizationId: "org_oauth",
      });
      mockAuthenticateApiKey.mockResolvedValue({
        authenticated: true,
        organizationId: "org_apikey",
        userId: "user_apikey",
      });

      const result = await getDualAuthContext(makeRequest());

      expect(result).toEqual({
        userId: "user_oauth",
        organizationId: "org_oauth",
        authMethod: "oauth",
        isAnonymous: false,
        apiKeyId: null,
      });
      expect(mockAuthenticateApiKey).not.toHaveBeenCalled();
    });

    it("prefers API key over session when both present", async () => {
      mockAuthenticateApiKey.mockResolvedValue({
        authenticated: true,
        organizationId: "org_apikey",
        userId: "user_apikey",
      });
      mockGetSession.mockResolvedValue({
        user: { id: "user_session" },
      });

      const result = await getDualAuthContext(makeRequest());

      expect(result).toEqual({
        userId: "user_apikey",
        organizationId: "org_apikey",
        authMethod: "api-key",
        isAnonymous: false,
        apiKeyId: null,
      });
      expect(mockGetSession).not.toHaveBeenCalled();
    });
  });

  describe("session origin (CSRF defence-in-depth)", () => {
    beforeEach(() => {
      mockAuthenticateApiKey.mockResolvedValue({ authenticated: false });
      mockGetSession.mockResolvedValue({ user: { id: "user_session" } });
      mockGetOrgContext.mockResolvedValue({
        organization: { id: "org_session" },
      });
    });

    it("allows state-changing request with cookie and trusted origin", async () => {
      const result = await getDualAuthContext(
        makeRequest(
          {
            cookie: "better-auth.session_token=abc",
            origin: "http://localhost:3000",
          },
          { method: "POST" }
        )
      );

      expect(result).toEqual({
        userId: "user_session",
        organizationId: "org_session",
        authMethod: "session",
        isAnonymous: false,
        apiKeyId: null,
      });
    });

    it("allows wildcard match (https://*.keeperhub.com)", async () => {
      const result = await getDualAuthContext(
        makeRequest(
          {
            cookie: "better-auth.session_token=abc",
            origin: "https://app.keeperhub.com",
          },
          { method: "POST" }
        )
      );

      expect(result).toEqual({
        userId: "user_session",
        organizationId: "org_session",
        authMethod: "session",
        isAnonymous: false,
        apiKeyId: null,
      });
    });

    it("rejects state-changing request with cookie and untrusted origin", async () => {
      const result = await getDualAuthContext(
        makeRequest(
          {
            cookie: "better-auth.session_token=abc",
            origin: "https://evil.example.com",
          },
          { method: "POST" }
        )
      );

      expect(result).toEqual({
        error: "Invalid origin",
        code: "unauthorized",
        status: 403,
      });
    });

    it("rejects state-changing request with cookie and no origin/referer", async () => {
      const result = await getDualAuthContext(
        makeRequest(
          { cookie: "better-auth.session_token=abc" },
          { method: "POST" }
        )
      );

      expect(result).toEqual({
        error: "Invalid origin",
        code: "unauthorized",
        status: 403,
      });
    });

    it("falls back to Referer when Origin is missing", async () => {
      const result = await getDualAuthContext(
        makeRequest(
          {
            cookie: "better-auth.session_token=abc",
            referer: "http://localhost:3000/some/page",
          },
          { method: "POST" }
        )
      );

      expect(result).toEqual({
        userId: "user_session",
        organizationId: "org_session",
        authMethod: "session",
        isAnonymous: false,
        apiKeyId: null,
      });
    });

    it("allows GET requests regardless of origin (CSRF only blocks mutations)", async () => {
      const result = await getDualAuthContext(
        makeRequest(
          {
            cookie: "better-auth.session_token=abc",
            origin: "https://evil.example.com",
          },
          { method: "GET" }
        )
      );

      expect(result).toEqual({
        userId: "user_session",
        organizationId: "org_session",
        authMethod: "session",
        isAnonymous: false,
        apiKeyId: null,
      });
    });

    it("allows cookieless POST (Bearer-only callers)", async () => {
      const result = await getDualAuthContext(
        makeRequest({ origin: "https://evil.example.com" }, { method: "POST" })
      );

      expect(result).toEqual({
        userId: "user_session",
        organizationId: "org_session",
        authMethod: "session",
        isAnonymous: false,
        apiKeyId: null,
      });
    });

    it("treats empty Cookie: header as no cookies", async () => {
      const result = await getDualAuthContext(
        makeRequest(
          { cookie: "", origin: "https://evil.example.com" },
          { method: "POST" }
        )
      );

      expect(result).toEqual({
        userId: "user_session",
        organizationId: "org_session",
        authMethod: "session",
        isAnonymous: false,
        apiKeyId: null,
      });
    });

    it("bypasses origin check when only non-session cookies are present", async () => {
      // Bearer-API-key callers behind Cloudflare Access carry CF cookies but
      // no better-auth session. They reach getDualAuthContext as session-fall-
      // through (auth methods above already returned), but origin should not
      // gate them.
      const result = await getDualAuthContext(
        makeRequest(
          {
            cookie: "CF_AppSession=abc; CF_Authorization=xyz",
            origin: "https://evil.example.com",
          },
          { method: "POST" }
        )
      );

      expect(result).toEqual({
        userId: "user_session",
        organizationId: "org_session",
        authMethod: "session",
        isAnonymous: false,
        apiKeyId: null,
      });
    });

    it("does not gate OAuth Bearer requests on origin", async () => {
      mockAuthenticateOAuthToken.mockResolvedValue({
        authenticated: true,
        userId: "user_oauth",
        organizationId: "org_oauth",
      });

      const result = await getDualAuthContext(
        makeRequest(
          {
            cookie: "better-auth.session_token=abc",
            origin: "https://evil.example.com",
            Authorization: "Bearer token",
          },
          { method: "POST" }
        )
      );

      expect(result).toEqual({
        userId: "user_oauth",
        organizationId: "org_oauth",
        authMethod: "oauth",
        isAnonymous: false,
        apiKeyId: null,
      });
    });
  });
});

describe("resolveOrganizationId — origin check wiring", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuthenticateOAuthToken.mockResolvedValue({ authenticated: false });
    mockAuthenticateApiKey.mockResolvedValue({ authenticated: false });
    mockGetSession.mockResolvedValue({ user: { id: "user_session" } });
    mockGetOrgContext.mockResolvedValue({
      organization: { id: "org_session" },
    });
    mockDefaultOrgLookup.mockResolvedValue([{ deactivatedAt: null }]);
  });

  it("rejects untrusted origin on cookie POST", async () => {
    const result = await resolveOrganizationId(
      makeRequest(
        {
          cookie: "better-auth.session_token=abc",
          origin: "https://evil.example.com",
        },
        { method: "POST" }
      )
    );
    expect(result).toEqual({
      error: "Invalid origin",
      code: "unauthorized",
      status: 403,
    });
  });

  it("allows trusted origin on cookie POST", async () => {
    const result = await resolveOrganizationId(
      makeRequest(
        {
          cookie: "better-auth.session_token=abc",
          origin: "http://localhost:3000",
        },
        { method: "POST" }
      )
    );
    expect(result).toEqual({
      organizationId: "org_session",
      userId: "user_session",
      authMethod: "session",
      apiKeyId: null,
    });
  });
});

describe("resolveCreatorContext — origin check wiring", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuthenticateOAuthToken.mockResolvedValue({ authenticated: false });
    mockAuthenticateApiKey.mockResolvedValue({ authenticated: false });
    mockGetSession.mockResolvedValue({ user: { id: "user_session" } });
    mockGetOrgContext.mockResolvedValue({
      organization: { id: "org_session" },
    });
    mockDefaultOrgLookup.mockResolvedValue([{ deactivatedAt: null }]);
  });

  it("rejects untrusted origin on cookie POST", async () => {
    const result = await resolveCreatorContext(
      makeRequest(
        {
          cookie: "better-auth.session_token=abc",
          origin: "https://evil.example.com",
        },
        { method: "POST" }
      )
    );
    expect(result).toEqual({
      error: "Invalid origin",
      code: "unauthorized",
      status: 403,
    });
  });

  it("allows trusted origin on cookie POST", async () => {
    const result = await resolveCreatorContext(
      makeRequest(
        {
          cookie: "better-auth.session_token=abc",
          origin: "http://localhost:3000",
        },
        { method: "POST" }
      )
    );
    expect(result).toEqual({
      organizationId: "org_session",
      userId: "user_session",
      authMethod: "session",
      apiKeyId: null,
    });
  });
});

describe("viewer sessions in the auth helpers", () => {
  const cookieHeaders = {
    cookie: "better-auth.session_token=abc",
    origin: "http://localhost:3000",
  };
  const WRITE_URL = "http://localhost/api/projects";

  beforeEach(() => {
    vi.clearAllMocks();
    mockAuthenticateOAuthToken.mockResolvedValue({ authenticated: false });
    mockAuthenticateApiKey.mockResolvedValue({ authenticated: false });
    mockGetSession.mockResolvedValue({ user: { id: "user_session" } });
    mockGetOrgContext.mockResolvedValue({
      organization: { id: "org_session" },
    });
    mockDefaultOrgLookup.mockResolvedValue([{ deactivatedAt: null }]);
  });

  it("refuses a viewer's write in getDualAuthContext", async () => {
    mockDefaultOrgLookup.mockResolvedValue([
      { deactivatedAt: null, role: "viewer" },
    ]);
    const result = await getDualAuthContext(
      makeRequest(cookieHeaders, { method: "POST", url: WRITE_URL })
    );
    expect(result).toEqual({
      error: "Viewers have read-only access to this organization",
      code: "viewer_read_only",
      status: 403,
    });
  });

  it("refuses a viewer's write in resolveOrganizationId", async () => {
    mockDefaultOrgLookup.mockResolvedValue([
      { deactivatedAt: null, role: "viewer" },
    ]);
    const result = await resolveOrganizationId(
      makeRequest(cookieHeaders, { method: "DELETE", url: WRITE_URL })
    );
    expect(result).toMatchObject({ code: "viewer_read_only", status: 403 });
  });

  it("refuses a viewer in the org named in X-Organization-Id", async () => {
    mockOrgLookup.mockResolvedValue([{ id: "org_target", role: "viewer" }]);
    const result = await resolveCreatorContext(
      makeRequest(
        { ...cookieHeaders, "x-organization-id": "org_target" },
        { method: "POST", url: WRITE_URL }
      )
    );
    expect(result).toMatchObject({ code: "viewer_read_only", status: 403 });
  });

  it("lets a viewer make a write the policy allows", async () => {
    mockDefaultOrgLookup.mockResolvedValue([
      { deactivatedAt: null, role: "viewer" },
    ]);
    const result = await getDualAuthContext(
      makeRequest(cookieHeaders, {
        method: "POST",
        url: "http://localhost/api/gas/estimate",
      })
    );
    expect(result).toMatchObject({
      authMethod: "session",
      organizationId: "org_session",
    });
  });

  it("lets a member write", async () => {
    mockDefaultOrgLookup.mockResolvedValue([
      { deactivatedAt: null, role: "member" },
    ]);
    const result = await resolveOrganizationId(
      makeRequest(cookieHeaders, { method: "PATCH", url: WRITE_URL })
    );
    expect(result).toMatchObject({
      authMethod: "session",
      organizationId: "org_session",
    });
  });

  it("lets a viewer read", async () => {
    mockDefaultOrgLookup.mockResolvedValue([
      { deactivatedAt: null, role: "viewer" },
    ]);
    const result = await resolveCreatorContext(
      makeRequest(cookieHeaders, { method: "GET", url: WRITE_URL })
    );
    expect(result).toMatchObject({ authMethod: "session" });
  });
});

describe("viewer API keys and MCP tokens in the auth helpers", () => {
  const VIEWER_REFUSED = {
    authenticated: false,
    error: "Viewers have read-only access to this organization",
    code: "viewer_read_only",
    statusCode: 403,
  };
  const bearer = { authorization: "Bearer kh_viewer" };
  const WRITE_URL = "http://localhost/api/projects";

  beforeEach(() => {
    vi.clearAllMocks();
    mockAuthenticateOAuthToken.mockResolvedValue({ authenticated: false });
    mockAuthenticateApiKey.mockResolvedValue({ authenticated: false });
    mockGetSession.mockResolvedValue(null);
  });

  it("returns the viewer refusal for a viewer's API key in getDualAuthContext", async () => {
    mockAuthenticateApiKey.mockResolvedValue(VIEWER_REFUSED);
    const result = await getDualAuthContext(
      makeRequest(bearer, { method: "POST", url: WRITE_URL })
    );
    expect(result).toEqual({
      error: "Viewers have read-only access to this organization",
      code: "viewer_read_only",
      status: 403,
    });
    expect(mockGetSession).not.toHaveBeenCalled();
  });

  it("returns the viewer refusal for a viewer's API key in resolveOrganizationId", async () => {
    mockAuthenticateApiKey.mockResolvedValue(VIEWER_REFUSED);
    const result = await resolveOrganizationId(
      makeRequest(bearer, { method: "DELETE", url: WRITE_URL })
    );
    expect(result).toMatchObject({ code: "viewer_read_only", status: 403 });
  });

  it("returns the viewer refusal for a viewer's MCP token in resolveCreatorContext", async () => {
    mockAuthenticateOAuthToken.mockResolvedValue(VIEWER_REFUSED);
    const result = await resolveCreatorContext(
      makeRequest(
        { authorization: "Bearer jwt" },
        { method: "POST", url: WRITE_URL }
      )
    );
    expect(result).toMatchObject({ code: "viewer_read_only", status: 403 });
    expect(mockAuthenticateApiKey).not.toHaveBeenCalled();
  });

  it("passes a viewer's read-capped API key through on a read", async () => {
    mockAuthenticateApiKey.mockResolvedValue({
      authenticated: true,
      organizationId: "org_key",
      apiKeyId: "key_1",
      userId: "user_viewer",
      scope: "mcp:read",
    });
    const result = await resolveOrganizationId(
      makeRequest(bearer, { method: "GET", url: WRITE_URL })
    );
    expect(result).toMatchObject({
      authMethod: "api-key",
      organizationId: "org_key",
      scope: "mcp:read",
    });
  });
});

describe("getDualCreatorContext", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuthenticateOAuthToken.mockResolvedValue({ authenticated: false });
    mockAuthenticateApiKey.mockResolvedValue({ authenticated: false });
  });

  it("returns the user and organization of an API key", async () => {
    mockAuthenticateApiKey.mockResolvedValue({
      authenticated: true,
      userId: "user_key",
      organizationId: "org_key",
      apiKeyId: "key_1",
      scope: "mcp:write",
    });
    expect(await getDualCreatorContext(makeRequest())).toEqual({
      organizationId: "org_key",
      userId: "user_key",
      authMethod: "api-key",
      apiKeyId: "key_1",
      scope: "mcp:write",
    });
  });

  it("fails an API key with no organization", async () => {
    mockAuthenticateApiKey.mockResolvedValue({
      authenticated: true,
      userId: "user_key",
      apiKeyId: "key_1",
    });
    expect(await getDualCreatorContext(makeRequest())).toEqual({
      error: "No active organization",
      code: "invalid_input",
      status: 400,
    });
  });

  it("fails an API key with no user", async () => {
    mockAuthenticateApiKey.mockResolvedValue({
      authenticated: true,
      organizationId: "org_key",
      apiKeyId: "key_1",
    });
    expect(await getDualCreatorContext(makeRequest())).toMatchObject({
      code: "unauthorized",
      status: 400,
    });
  });

  it("passes an authentication failure through", async () => {
    mockGetSession.mockResolvedValue(null);
    expect(await getDualCreatorContext(makeRequest())).toEqual({
      error: "Unauthorized",
      code: "unauthorized",
      status: 401,
    });
  });
});
