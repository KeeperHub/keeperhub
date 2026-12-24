"use client";

import { useRef, useState } from "react";
import {
  type MfaRefusal,
  MfaRefusalNotice,
  mfaRefusalOf,
} from "@/components/auth/mfa-refusal";
import { StepUpPhases, useStepUpFlow } from "@/components/auth/step-up-flow";
import { Notice } from "@/components/ui/notice";
import { truncateAddress } from "@/lib/address-utils";
import {
  isWalletEmail,
  walletAddressFromEmail,
} from "@/lib/auth/wallet-constants";
import { SCOPE_MCP_READ, scopeExceeds } from "@/lib/mcp/oauth-scopes";

type ScopeOption = {
  id: string;
  label: string;
};

type ConsentFormProps = {
  /** Says what is asked; gone once approved. */
  header: React.ReactNode;
  scopeOptions: ScopeOption[];
  requestedScopes: string[];
  clientId: string;
  redirectUri: string;
  consentOrgId: string;
  consentOrgName: string;
  userEmail: string;
  state?: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  denyAction: (formData: FormData) => Promise<void>;
};

const FINAL_CODES = new Set([
  "anonymous_account",
  "invalid_request",
  "organization_changed",
  "unauthorized",
]);
const UNCONFIRMED = "We could not confirm the approval. Try again.";

export function ConsentForm({
  header,
  scopeOptions,
  requestedScopes,
  clientId,
  redirectUri,
  consentOrgId,
  consentOrgName,
  userEmail,
  state,
  codeChallenge,
  codeChallengeMethod,
  denyAction,
}: ConsentFormProps): React.ReactElement {
  const [checkedScopes, setCheckedScopes] = useState<Record<string, boolean>>(
    () =>
      Object.fromEntries(
        scopeOptions.map((option) => [
          option.id,
          requestedScopes.includes(option.id),
        ])
      )
  );

  const hasScopeSelected = Object.values(checkedScopes).some(Boolean);

  const isAdminSelected = checkedScopes["mcp:admin"] ?? false;

  const scope = scopeOptions
    .map((option) => option.id)
    .filter((id) => checkedScopes[id])
    .join(" ");
  const needsCodes = scopeExceeds(scope, SCOPE_MCP_READ);

  const walletAddress = walletAddressFromEmail(userEmail);
  const redirectTo = useRef<string>(undefined);
  const [approved, setApproved] = useState(false);
  const [mfaRefusal, setMfaRefusal] = useState<MfaRefusal>();
  const flow = useStepUpFlow({
    send: async (factors) => {
      setMfaRefusal(undefined);
      const response = await fetch("/api/user/agent-access", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({
          ...factors,
          clientId,
          redirectUri,
          scope,
          state,
          codeChallenge,
          codeChallengeMethod,
          organizationId: consentOrgId,
        }),
      });
      setMfaRefusal(
        await mfaRefusalOf(
          response,
          `${window.location.pathname}${window.location.search}`
        )
      );
      if (response.ok) {
        const data = (await response.clone().json()) as { redirectTo: string };
        redirectTo.current = data.redirectTo;
      }
      return response;
    },
    isWallet: isWalletEmail(userEmail),
    finalCodes: FINAL_CODES,
    unconfirmed: UNCONFIRMED,
    onDone: () => {
      setApproved(true);
      if (redirectTo.current) {
        window.location.assign(redirectTo.current);
      }
      return Promise.resolve();
    },
    onUnsure: () => Promise.resolve(),
    onGuard: () => undefined,
  });

  const toggleScope = (id: string, checked: boolean): void => {
    if (id === "mcp:admin" && checked) {
      setCheckedScopes((previous) =>
        Object.fromEntries(Object.keys(previous).map((k) => [k, true]))
      );
    } else {
      setCheckedScopes((previous) => ({ ...previous, [id]: checked }));
    }
  };

  if (approved) {
    // Stays on screen when the app opens in its own window.
    return (
      <p
        className="p-6 font-medium text-sm outline-none sm:p-8"
        ref={(element) => element?.focus()}
        role="status"
        tabIndex={-1}
      >
        Done. Return to your app to continue.
      </p>
    );
  }

  const problems = (
    <>
      {flow.error && !mfaRefusal && (
        <Notice role="alert" tone="danger">
          {flow.error.message}
        </Notice>
      )}
      {mfaRefusal && <MfaRefusalNotice refusal={mfaRefusal} />}
    </>
  );

  if (flow.phase !== "intro") {
    return (
      <>
        {header}
        <div className="space-y-4 p-6 sm:p-8">
          {problems}
          <StepUpPhases
            context={
              <>
                Confirm it is you to give this app access to{" "}
                <strong>{consentOrgName}</strong>.
              </>
            }
            flow={flow}
            idPrefix="agent-access"
            submitLabel="Approve"
            submitVariant="default"
            walletSubmitLabel="Sign and approve"
          />
        </div>
      </>
    );
  }

  return (
    <>
      {header}
      {/* Content */}
      <div className="p-6 sm:p-8">
        <div className="rounded-lg border bg-muted/30 p-5">
          <p className="mb-3 text-xs font-medium uppercase tracking-wide text-muted-foreground">
            Permissions
          </p>
          <ul className="space-y-3">
            {scopeOptions.map((option) => {
              const lockedByAdmin =
                option.id !== "mcp:admin" && isAdminSelected;
              return (
                <li key={option.id}>
                  <label
                    className={`flex items-center gap-3 text-sm text-foreground ${lockedByAdmin ? "cursor-default opacity-50" : "cursor-pointer"}`}
                  >
                    <input
                      checked={checkedScopes[option.id] ?? false}
                      className="h-4 w-4 shrink-0 rounded border-input accent-[var(--ds-green-accent)]"
                      disabled={lockedByAdmin || flow.busy}
                      onChange={(event) =>
                        toggleScope(option.id, event.target.checked)
                      }
                      type="checkbox"
                    />
                    {option.label}
                  </label>
                </li>
              );
            })}
          </ul>
        </div>

        <p className="mt-5 text-sm text-muted-foreground">
          Authorizing access to{" "}
          <span className="font-medium text-foreground">{consentOrgName}</span>
        </p>

        <p className="mt-1 text-sm text-muted-foreground">
          Signed in as{" "}
          <span className="font-medium text-foreground [overflow-wrap:anywhere]">
            {walletAddress ? truncateAddress(walletAddress) : userEmail}
          </span>
        </p>

        <div className="mt-5 space-y-3 empty:hidden">
          {needsCodes && (
            <Notice tone="warning">
              This app will be able to send funds from your organization's
              wallet. Approving asks you to confirm it is you.
            </Notice>
          )}
          {problems}
        </div>
      </div>

      {/* Footer */}
      <div className="flex gap-3 p-6 pt-0 sm:justify-end sm:p-8 sm:pt-0">
        <form action={denyAction}>
          <input name="client_id" type="hidden" value={clientId} />
          <input name="redirect_uri" type="hidden" value={redirectUri} />
          {state && <input name="state" type="hidden" value={state} />}
          <button
            className="inline-flex h-10 items-center justify-center rounded-md border border-input bg-background px-5 text-sm font-medium shadow-sm transition-colors hover:bg-accent hover:text-accent-foreground"
            type="submit"
          >
            Deny
          </button>
        </form>

        <button
          className="inline-flex h-10 items-center justify-center rounded-md bg-primary px-5 text-sm font-medium text-primary-foreground shadow-sm transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-primary"
          disabled={!hasScopeSelected || flow.busy || flow.error?.final}
          onClick={flow.begin}
          type="button"
        >
          {flow.busy ? "Working..." : "Approve"}
        </button>
      </div>
    </>
  );
}
