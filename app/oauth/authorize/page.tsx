import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { isAnonymousUserShape } from "@/lib/auth-anonymous-guard";
import {
  parseScopes,
  roleScopeCeiling,
  SUPPORTED_SCOPES,
  scopeExceeds,
} from "@/lib/mcp/oauth-scopes";
import { getOAuthClient } from "@/lib/mcp/oauth-store";
import { isAllowedRedirectUri } from "@/lib/mcp/redirect-uri";
import { getScopePolicyForMint, policyCeiling } from "@/lib/mcp/scope-policy";
import { getOrgContext } from "@/lib/middleware/org-context";
import { ConsentForm } from "./_components/consent-form";
import { getRedirectDisplayHost } from "./_lib/redirect-host";

type AuthorizeSearchParams = {
  client_id?: string;
  redirect_uri?: string;
  response_type?: string;
  scope?: string;
  state?: string;
  code_challenge?: string;
  code_challenge_method?: string;
};

type PageProps = {
  searchParams: Promise<AuthorizeSearchParams>;
};

function errorRedirect(
  redirectUri: string,
  error: string,
  state: string | undefined
): never {
  const url = new URL(redirectUri);
  url.searchParams.set("error", error);
  if (state) {
    url.searchParams.set("state", state);
  }
  redirect(url.toString());
}

async function handleDeny(formData: FormData): Promise<void> {
  "use server";
  const clientId = formData.get("client_id") as string;
  const redirectUri = formData.get("redirect_uri") as string;
  const state = formData.get("state") as string | null;

  const client = await getOAuthClient(clientId);
  if (
    !(
      client?.redirectUris.includes(redirectUri) &&
      isAllowedRedirectUri(redirectUri)
    )
  ) {
    redirect("/oauth/authorize?error=invalid_request");
  }

  const callbackUrl = new URL(redirectUri);
  callbackUrl.searchParams.set("error", "access_denied");
  if (state) {
    callbackUrl.searchParams.set("state", state);
  }
  redirect(callbackUrl.toString());
}

export default async function AuthorizePage({
  searchParams,
}: PageProps): Promise<React.ReactElement> {
  const params = await searchParams;
  const {
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: responseType,
    scope,
    state,
    code_challenge: codeChallenge,
    code_challenge_method: codeChallengeMethod,
  } = params;

  // Validate required parameters before doing anything else
  if (!(clientId && redirectUri)) {
    return (
      <main className="pointer-events-auto fixed inset-0 z-50 flex items-center justify-center bg-black/60">
        <div className="w-full max-w-sm rounded-xl border bg-background px-4 shadow-2xl ring-1 ring-black/5">
          <div className="flex flex-col gap-1.5 p-6 pb-0">
            <h2 className="font-semibold text-lg leading-none tracking-tight">
              Invalid Request
            </h2>
            <p className="text-muted-foreground text-sm">
              Missing required OAuth parameters: client_id and redirect_uri are
              required.
            </p>
          </div>
        </div>
      </main>
    );
  }

  const client = await getOAuthClient(clientId);
  if (!client) {
    return (
      <main className="pointer-events-auto fixed inset-0 z-50 flex items-center justify-center bg-black/60">
        <div className="w-full max-w-sm rounded-xl border bg-background px-4 shadow-2xl ring-1 ring-black/5">
          <div className="flex flex-col gap-1.5 p-6 pb-0">
            <h2 className="font-semibold text-lg leading-none tracking-tight">
              Unknown Client
            </h2>
            <p className="text-muted-foreground text-sm">
              The application requesting access is not registered.
            </p>
          </div>
        </div>
      </main>
    );
  }

  if (
    !(
      client.redirectUris.includes(redirectUri) &&
      isAllowedRedirectUri(redirectUri)
    )
  ) {
    return (
      <main className="pointer-events-auto fixed inset-0 z-50 flex items-center justify-center bg-black/60">
        <div className="w-full max-w-sm rounded-xl border bg-background px-4 shadow-2xl ring-1 ring-black/5">
          <div className="flex flex-col gap-1.5 p-6 pb-0">
            <h2 className="font-semibold text-lg leading-none tracking-tight">
              Invalid Redirect URI
            </h2>
            <p className="text-muted-foreground text-sm">
              The redirect URI does not match the registered client.
            </p>
          </div>
        </div>
      </main>
    );
  }

  if (responseType !== "code") {
    errorRedirect(redirectUri, "unsupported_response_type", state);
  }

  if (!codeChallenge || codeChallengeMethod !== "S256") {
    errorRedirect(redirectUri, "invalid_request", state);
  }

  // Check if user is authenticated
  const requestHeaders = await headers();
  const session = await auth.api.getSession({ headers: requestHeaders });
  if (!session?.user) {
    const loginUrl = new URL(
      "/",
      requestHeaders.get("x-forwarded-proto")
        ? `${requestHeaders.get("x-forwarded-proto")}://${requestHeaders.get("host")}`
        : "http://localhost:3000"
    );
    const returnTo = new URL(
      `/oauth/authorize?${new URLSearchParams(params as Record<string, string>).toString()}`,
      loginUrl
    );
    redirect(
      `/?returnTo=${encodeURIComponent(returnTo.pathname + returnTo.search)}`
    );
  }

  // Anonymous demo accounts cannot grant API access. Show a sign-up prompt
  // rather than the consent form.
  if (isAnonymousUserShape(session.user)) {
    return (
      <main className="pointer-events-auto fixed inset-0 z-50 flex items-center justify-center bg-black/60">
        <div className="w-full max-w-sm rounded-xl border bg-background px-4 shadow-2xl ring-1 ring-black/5">
          <div className="flex flex-col gap-1.5 p-6 pb-0">
            <h2 className="font-semibold text-lg leading-none tracking-tight">
              Create an account to continue
            </h2>
            <p className="text-muted-foreground text-sm">
              Authorizing API access requires a full KeeperHub account. Sign up
              to connect this application.
            </p>
          </div>
        </div>
      </main>
    );
  }

  // F-022 / KEEP-747: resolve the org the token will be scoped to and show it,
  // then send its id with the approval so the user explicitly consents to this
  // specific org and the approval route can reject a mid-flow org switch.
  const consentOrgContext = await getOrgContext();
  const consentOrgId = consentOrgContext.organization?.id ?? session.user.id;
  const consentOrgName =
    consentOrgContext.organization?.name ?? "your personal account";

  // The scopes the client asked for become the checkboxes that are ticked by
  // default. The user can untick any of them to narrow the grant (e.g. leave
  // only "Read" for a read-only connection) before approving.
  const requestedScopes = parseScopes(scope ?? "mcp:read mcp:write");

  const scopeDescriptions: Record<string, string> = {
    "mcp:read": "Read your workflows, executions, and plugin schemas",
    "mcp:write":
      "Change and run your workflows and integrations, and send funds from your organization's wallet",
    "mcp:admin":
      "Full access to all existing and future actions, including sending funds",
  };

  // An organization can cap what its agents may do, and a viewer's agents only
  // read. Offering a box that the grant would strip on approval would be a
  // promise the connection cannot keep, so the capped levels are not shown.
  const consentCeiling =
    roleScopeCeiling(consentOrgContext.member?.role) ??
    (consentOrgContext.organization?.id
      ? policyCeiling(
          await getScopePolicyForMint(
            session.user.id,
            consentOrgContext.organization.id
          )
        )
      : null);

  const scopeOptions = SUPPORTED_SCOPES.filter(
    (s) => !scopeExceeds(s, consentCeiling)
  ).map((s) => ({
    id: s,
    label: scopeDescriptions[s] ?? s,
  }));

  return (
    <main className="pointer-events-auto fixed inset-0 z-50 flex flex-col items-center overflow-y-auto bg-black/60 p-4">
      <div className="my-auto flex w-full max-w-lg flex-col rounded-xl border bg-background shadow-2xl ring-1 ring-black/5">
        <ConsentForm
          clientId={clientId}
          codeChallenge={codeChallenge}
          codeChallengeMethod={codeChallengeMethod}
          consentOrgId={consentOrgId}
          consentOrgName={consentOrgName}
          denyAction={handleDeny}
          header={
            <div className="relative flex flex-col gap-2 p-6 pb-0 sm:p-8 sm:pb-0">
              <h2 className="font-semibold text-lg leading-none tracking-tight">
                Authorize Access
              </h2>
              <p className="text-muted-foreground text-sm">
                <span className="break-words font-medium text-foreground">
                  {client.clientName}
                </span>{" "}
                is requesting access to your account.
              </p>
              <p className="text-muted-foreground text-sm">
                Approving will send you to{" "}
                <span className="break-all font-medium text-foreground">
                  {getRedirectDisplayHost(redirectUri)}
                </span>
                . Only continue if you trust this app.
              </p>
            </div>
          }
          redirectUri={redirectUri}
          requestedScopes={requestedScopes}
          scopeOptions={scopeOptions}
          state={state}
          userEmail={session.user.email}
        />
      </div>
    </main>
  );
}
