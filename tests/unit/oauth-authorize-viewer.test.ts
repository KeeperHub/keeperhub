import type { ReactElement, ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  anonymous: false,
  authorizeAction: vi.fn(),
  getSession: vi.fn(),
  getOrgContext: vi.fn(),
  getOAuthClient: vi.fn(),
  storeAuthCode: vi.fn(),
  getScopePolicyForMint: vi.fn(),
  policyCeiling: vi.fn(),
}));

class RedirectSignal extends Error {
  readonly url: string;
  constructor(url: string) {
    super("NEXT_REDIRECT");
    this.url = url;
  }
}

vi.mock("server-only", () => ({}));

vi.mock("next/headers", () => ({
  headers: (): Promise<Headers> => Promise.resolve(new Headers()),
}));

vi.mock("next/navigation", () => ({
  redirect: (url: string): never => {
    throw new RedirectSignal(url);
  },
}));

vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: mocks.getSession } },
}));

vi.mock("@/lib/auth-anonymous-guard", () => ({
  isAnonymousUserShape: (): boolean => mocks.anonymous,
  logAnonymousExecutionBlock: vi.fn(),
}));

vi.mock("@/lib/mcp/oauth-store", () => ({
  AUTH_CODE_TTL_MS: 60_000,
  getOAuthClient: mocks.getOAuthClient,
  storeAuthCode: mocks.storeAuthCode,
}));

vi.mock("@/lib/mcp/scope-policy", () => ({
  getScopePolicyForMint: mocks.getScopePolicyForMint,
  policyCeiling: mocks.policyCeiling,
}));

vi.mock("@/lib/middleware/org-context", () => ({
  getOrgContext: mocks.getOrgContext,
}));

vi.mock("@/lib/middleware/authorize-action", () => ({
  authorizeAction: mocks.authorizeAction,
}));

import { POST } from "@/app/api/user/agent-access/route";
import AuthorizePage from "@/app/oauth/authorize/page";

const CLIENT_ID = "client-1";
const REDIRECT_URI = "http://localhost:4000/callback";
const ORG_ID = "org-1";
const USER_ID = "user-1";
const STATE = "state-xyz";

function orgContextWithRole(role: string): Record<string, unknown> {
  return {
    user: { id: USER_ID, email: "user@example.com" },
    organization: { id: ORG_ID, name: "Acme" },
    member: { id: "m-1", organizationId: ORG_ID, userId: USER_ID, role },
  };
}

function renderPage(): Promise<ReactElement> {
  return AuthorizePage({
    searchParams: Promise.resolve({
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT_URI,
      response_type: "code",
      scope: "mcp:read mcp:write",
      state: STATE,
      code_challenge: "challenge",
      code_challenge_method: "S256",
    }),
  });
}

type ConsentProps = {
  scopeOptions?: { id: string }[];
  children?: ReactNode;
};

function findConsentProps(node: ReactNode): ConsentProps | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findConsentProps(child);
      if (found) {
        return found;
      }
    }
    return;
  }
  if (!(node && typeof node === "object" && "props" in node)) {
    return;
  }
  const props = (node as ReactElement<ConsentProps>).props;
  return props.scopeOptions ? props : findConsentProps(props.children);
}

function approve(changes: Record<string, unknown> = {}): Promise<Response> {
  return POST(
    new Request("http://localhost/api/user/agent-access", {
      method: "POST",
      body: JSON.stringify({
        clientId: CLIENT_ID,
        redirectUri: REDIRECT_URI,
        scope: "mcp:read mcp:write",
        state: STATE,
        codeChallenge: "challenge",
        codeChallengeMethod: "S256",
        organizationId: ORG_ID,
        ...changes,
      }),
    })
  );
}

async function redirectOf(response: Response): Promise<URL> {
  expect(response.status).toBe(200);
  const { redirectTo } = (await response.json()) as { redirectTo: string };
  return new URL(redirectTo);
}

describe("OAuth authorize consent page for viewers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getOAuthClient.mockResolvedValue({
      clientId: CLIENT_ID,
      clientName: "Test Agent",
      redirectUris: [REDIRECT_URI],
    });
    mocks.getSession.mockResolvedValue({
      user: { id: USER_ID, email: "user@example.com", name: "User" },
    });
    mocks.getScopePolicyForMint.mockResolvedValue({});
    mocks.policyCeiling.mockReturnValue(null);
    mocks.storeAuthCode.mockResolvedValue(undefined);
    mocks.authorizeAction.mockResolvedValue({ ok: true });
  });

  it("offers a viewer only the read scope", async () => {
    mocks.getOrgContext.mockResolvedValue(orgContextWithRole("viewer"));

    const tree = await renderPage();
    const consent = findConsentProps(tree);

    expect(consent?.scopeOptions?.map((option) => option.id)).toEqual([
      "mcp:read",
    ]);
  });

  it("offers a member every scope under the organization's ceiling", async () => {
    mocks.getOrgContext.mockResolvedValue(orgContextWithRole("member"));

    const tree = await renderPage();

    expect(
      findConsentProps(tree)?.scopeOptions?.map((option) => option.id)
    ).toEqual(["mcp:read", "mcp:write", "mcp:admin"]);
  });

  it("gives a viewer a read-only code without asking for codes", async () => {
    mocks.getOrgContext.mockResolvedValue(orgContextWithRole("viewer"));

    const target = await redirectOf(await approve());

    expect(`${target.origin}${target.pathname}`).toBe(REDIRECT_URI);
    expect(target.searchParams.get("error")).toBeNull();
    expect(target.searchParams.get("state")).toBe(STATE);
    expect(target.searchParams.get("code")).toBeTruthy();
    expect(mocks.authorizeAction).not.toHaveBeenCalled();
    expect(mocks.storeAuthCode).toHaveBeenCalledWith(
      expect.objectContaining({ userId: USER_ID, scope: "mcp:read" })
    );
  });

  it("gives a member read access without asking for codes", async () => {
    mocks.getOrgContext.mockResolvedValue(orgContextWithRole("member"));

    await redirectOf(await approve({ scope: "mcp:read" }));

    expect(mocks.authorizeAction).not.toHaveBeenCalled();
    expect(mocks.storeAuthCode).toHaveBeenCalledWith(
      expect.objectContaining({ scope: "mcp:read" })
    );
  });

  it.each(["mcp:read mcp:write", "mcp:write", "mcp:admin"])(
    "issues nothing for %s until the codes are right",
    async (scope) => {
      mocks.getOrgContext.mockResolvedValue(orgContextWithRole("member"));
      mocks.authorizeAction.mockResolvedValue({
        ok: false,
        response: Response.json({ code: "factors_required" }, { status: 401 }),
      });

      const response = await approve({ scope, code: "1", emailOtp: "2" });

      expect(response.status).toBe(401);
      expect(mocks.authorizeAction).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "agent_access",
          roleFloor: "member",
          organizationId: ORG_ID,
          body: { code: "1", emailOtp: "2", signature: undefined },
        })
      );
      expect(mocks.storeAuthCode).not.toHaveBeenCalled();
    }
  );

  it("issues a code for a member once the codes are right", async () => {
    mocks.getOrgContext.mockResolvedValue(orgContextWithRole("member"));

    const target = await redirectOf(await approve());

    expect(target.searchParams.get("code")).toBeTruthy();
    expect(mocks.storeAuthCode).toHaveBeenCalledTimes(1);
    expect(mocks.storeAuthCode).toHaveBeenCalledWith(
      expect.objectContaining({
        clientId: CLIENT_ID,
        userId: USER_ID,
        organizationId: ORG_ID,
        scope: "mcp:read mcp:write",
      })
    );
  });

  it.each(["other", undefined])(
    "refuses when the page showed organization %s",
    async (organizationId) => {
      mocks.getOrgContext.mockResolvedValue(orgContextWithRole("member"));

      const response = await approve({ organizationId });

      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({
        code: "organization_changed",
      });

      expect(mocks.authorizeAction).not.toHaveBeenCalled();
      expect(mocks.storeAuthCode).not.toHaveBeenCalled();
    }
  );

  it("does not approve for an anonymous demo account", async () => {
    mocks.anonymous = true;
    try {
      const response = await approve();
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({
        code: "anonymous_account",
      });
      expect(mocks.storeAuthCode).not.toHaveBeenCalled();
    } finally {
      mocks.anonymous = false;
    }
  });

  it.each([
    ["an address the app did not register", { redirectUri: "https://evil.x/" }],
    ["a missing challenge", { codeChallenge: undefined }],
    ["a plain challenge", { codeChallengeMethod: "plain" }],
  ])("refuses %s and never redirects", async (_name, changes) => {
    mocks.getOrgContext.mockResolvedValue(orgContextWithRole("member"));

    const response = await approve(changes);

    expect(response.status).toBe(400);
    expect(await response.json()).not.toHaveProperty("redirectTo");
    expect(mocks.storeAuthCode).not.toHaveBeenCalled();
  });

  it("asks a signed-out visitor to sign in", async () => {
    mocks.getSession.mockResolvedValue(null);
    expect((await approve()).status).toBe(401);
  });
});
