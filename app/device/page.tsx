"use client";

import { useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { AuthDialog } from "@/components/auth/dialog";
import {
  type MfaRefusal,
  MfaRefusalNotice,
  mfaRefusalOf,
} from "@/components/auth/mfa-refusal";
import { StepUpPhases, useStepUpFlow } from "@/components/auth/step-up-flow";
import { Button } from "@/components/ui/button";
import { Notice } from "@/components/ui/notice";
import { Spinner } from "@/components/ui/spinner";
import { truncateAddress } from "@/lib/address-utils";
import {
  isWalletEmail,
  walletAddressFromEmail,
} from "@/lib/auth/wallet-constants";
import {
  approveCliLogin,
  type CliLoginDetails,
  getCliLogin,
} from "@/lib/device-authorization-client";
import { isAnonymousUser } from "@/lib/is-anonymous";

const FINAL_CODES = new Set([
  "code_unusable",
  "cli_not_available",
  "organization_changed",
]);
// The CLI organization may not be the active one, which is the one the usual
// link would check.
const NEEDS_ORG_FACTOR = "org_mfa_enrollment_required";
const UNCONFIRMED =
  "We could not confirm the login. Check your terminal before trying again.";
const LOAD_FAILED = "We could not load this login. Try again.";

/** Whoever is signed in, null when signed out, undefined when unknown. */
async function readAccount(): Promise<Account | null | undefined> {
  const res = await fetch("/api/auth/get-session", {
    credentials: "include",
  }).catch(() => null);
  if (!res?.ok) {
    return;
  }
  const data = (await res.json().catch(() => undefined)) as
    | {
        session?: unknown;
        user?: { id: string; name?: string | null; email?: string | null };
      }
    | null
    | undefined;
  if (data === undefined) {
    return;
  }
  const user = data?.session ? data.user : null;
  return user && !isAnonymousUser(user)
    ? { id: user.id, email: user.email ?? null }
    : null;
}

type Account = { id: string; email: string | null };

export default function DevicePage(): React.JSX.Element {
  return (
    <Suspense>
      <DevicePageContent />
    </Suspense>
  );
}

function Detail({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between gap-4">
      <dt className="shrink-0 text-muted-foreground">{label}</dt>
      <dd className="min-w-0 text-right font-medium [overflow-wrap:anywhere]">
        {value}
      </dd>
    </div>
  );
}

/** What the CLI gets, and the approval behind the account's own codes. */
function ApproveLogin({
  userCode,
  account,
  onDone,
}: {
  userCode: string;
  account: Account;
  onDone: () => void;
}): React.JSX.Element {
  const isWallet = isWalletEmail(account.email);
  const [details, setDetails] = useState<CliLoginDetails>();
  const [loadError, setLoadError] = useState<{
    message: string;
    final: boolean;
  }>();
  const [mfaRefusal, setMfaRefusal] = useState<MfaRefusal>();
  const page = `/device?user_code=${encodeURIComponent(userCode)}`;
  const walletAddress = walletAddressFromEmail(account.email);

  const load = useCallback(async (): Promise<void> => {
    setLoadError(undefined);
    const response = await getCliLogin().catch(() => null);
    setMfaRefusal(response ? await mfaRefusalOf(response, page) : undefined);
    const data = (await response?.json().catch(() => null)) as
      | (CliLoginDetails & { error?: string; code?: string })
      | null
      | undefined;
    if (response?.ok && data) {
      setDetails(data);
    } else {
      setLoadError({
        message: data?.error ?? LOAD_FAILED,
        final: data?.code !== undefined && FINAL_CODES.has(data.code),
      });
    }
  }, [page]);

  useEffect(() => {
    load().catch(() => undefined);
  }, [load]);

  const flow = useStepUpFlow({
    send: async (factors) => {
      setMfaRefusal(undefined);
      const response = await approveCliLogin(
        userCode,
        details?.organizationId ?? "",
        factors
      );
      setMfaRefusal(await mfaRefusalOf(response, page));
      return response;
    },
    isWallet,
    finalCodes: FINAL_CODES,
    unconfirmed: UNCONFIRMED,
    onDone: () => {
      onDone();
      return Promise.resolve();
    },
    onUnsure: () => Promise.resolve(),
    onGuard: () => undefined,
  });

  if (loadError) {
    return (
      <div className="space-y-3">
        {mfaRefusal ? (
          <MfaRefusalNotice refusal={mfaRefusal} />
        ) : (
          <Notice role="alert" tone="danger">
            {loadError.message}
          </Notice>
        )}
        {!loadError.final && (
          <Button
            className="w-full"
            onClick={() => {
              load().catch(() => undefined);
            }}
            variant="outline"
          >
            Try again
          </Button>
        )}
      </div>
    );
  }
  if (!details) {
    return (
      <div className="flex justify-center py-6">
        <Spinner />
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <dl className="space-y-1.5 text-sm">
        <Detail label="Organization" value={details.organizationName} />
        <Detail label="Access" value={details.access} />
        <Detail label="Lasts" value={`${details.days} days`} />
        {account.email && (
          <Detail
            label="Signed in as"
            value={
              walletAddress ? truncateAddress(walletAddress) : account.email
            }
          />
        )}
      </dl>
      {flow.error && !mfaRefusal && (
        <Notice role="alert" tone="danger">
          {flow.error.message}
        </Notice>
      )}
      {mfaRefusal && mfaRefusal.code !== NEEDS_ORG_FACTOR && (
        <MfaRefusalNotice refusal={mfaRefusal} />
      )}
      {mfaRefusal?.code === NEEDS_ORG_FACTOR && (
        <Notice role="alert" tone="danger">
          <strong>{details.organizationName}</strong> requires a second factor.
          Switch to it in the app and add one under Settings, Security. Then run{" "}
          <code>kh auth login</code> again.
        </Notice>
      )}
      <StepUpPhases
        context={
          <>
            Confirm it is you to give the CLI access to{" "}
            <strong>{details.organizationName}</strong>.
          </>
        }
        flow={flow}
        idPrefix="cli-login"
        submitLabel="Authorize CLI"
        submitVariant="default"
        walletSubmitLabel="Sign and authorize"
      />
      {flow.phase === "intro" && !flow.error?.final && (
        <>
          <Notice tone="warning">
            Continue only if you ran <code>kh auth login</code> yourself just
            now. If someone sent you this link or code, close this page: they
            would get this access.
          </Notice>
          <Button className="w-full" disabled={flow.busy} onClick={flow.begin}>
            {flow.busy ? "Working..." : "Continue"}
          </Button>
        </>
      )}
    </div>
  );
}

function DevicePageContent(): React.JSX.Element {
  const searchParams = useSearchParams();
  const userCode = searchParams.get("user_code") ?? "";
  // Undefined while the session is being checked, null when signed out.
  const [account, setAccount] = useState<Account | null>();

  const [done, setDone] = useState(false);
  const doneRef = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    if (done) {
      doneRef.current?.focus();
      return;
    }
    const checkSession = async (): Promise<void> => {
      const current = await readAccount();
      // A failed check says nothing: keep what is on the page.
      if (current !== undefined) {
        setAccount(current);
      }
    };
    checkSession();
    window.addEventListener("focus", checkSession);
    const interval = setInterval(checkSession, 2000);
    return () => {
      window.removeEventListener("focus", checkSession);
      clearInterval(interval);
    };
  }, [done]);

  const renderAction = (): React.JSX.Element | null => {
    if (!userCode) {
      return null;
    }
    if (done) {
      return (
        <p
          className="font-medium text-foreground text-sm outline-none"
          ref={doneRef}
          role="status"
          tabIndex={-1}
        >
          CLI authorized. You may close this window and return to your terminal.
        </p>
      );
    }
    if (account === undefined) {
      return (
        <Button className="w-full" disabled>
          Checking session...
        </Button>
      );
    }
    if (account === null) {
      return (
        <AuthDialog>
          <Button className="w-full">Sign in to authorize</Button>
        </AuthDialog>
      );
    }
    // Keyed on the account, so another sign-in starts over.
    return (
      <ApproveLogin
        account={account}
        key={account.id}
        onDone={() => setDone(true)}
        userCode={userCode}
      />
    );
  };

  return (
    <main className="pointer-events-auto flex h-dvh flex-col items-center overflow-y-auto bg-background p-4">
      <div className="my-auto w-full max-w-md space-y-6 rounded-lg border border-border bg-card p-6 shadow-sm sm:p-8">
        <div className="space-y-1">
          <h1 className="font-semibold text-foreground text-xl">
            Authorize the KeeperHub CLI
          </h1>
          {userCode && !done && (
            <p className="text-muted-foreground text-sm">
              Check that this code matches the one in your terminal.
            </p>
          )}
        </div>

        {userCode ? (
          <div className="rounded-md bg-muted px-4 py-3 text-center">
            <span className="font-bold font-mono text-2xl text-foreground tracking-widest">
              {userCode}
            </span>
          </div>
        ) : (
          <p className="text-destructive text-sm">
            No code provided. Please return to your CLI and try again.
          </p>
        )}

        {renderAction()}
      </div>
    </main>
  );
}
