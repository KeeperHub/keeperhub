"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import {
  Children,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { useAuthPrompt } from "@/components/auth/provider";
import { StepUpPhases, useStepUpFlow } from "@/components/auth/step-up-flow";
import { KeeperHubLogo } from "@/components/icons/keeperhub-logo";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Notice } from "@/components/ui/notice";
import { Spinner } from "@/components/ui/spinner";
import {
  acceptOwnershipLink,
  declineOwnershipLink,
  getOwnershipLink,
} from "@/lib/api-client";
import { isWalletEmail } from "@/lib/auth/wallet-constants";
import { signOut, useSession } from "@/lib/auth-client";
import { requestExpiry } from "@/lib/org/request-expiry";
import { refetchOrganizations } from "@/lib/refetch-organizations";

type Request = {
  organizationId: string;
  organizationName: string;
  fromName: string;
  fromEmail?: string | null;
  expiresAt: string;
  /** The new Owner can get the digest in the previous Owner's place. */
  offerDigest: boolean;
};

type View =
  | { kind: "loading" }
  | { kind: "failed" }
  | { kind: "closed" }
  | { kind: "wrong"; signedInAs: string }
  | { kind: "open"; request: Request }
  | { kind: "declined"; request: Request }
  | { kind: "done"; request: Request };

const UNCONFIRMED =
  "We could not confirm the transfer. Check your role in the organization's settings before trying again.";
const FINAL_CODES = new Set(["request_closed", "not_recipient"]);
const CARD =
  "w-full max-w-lg space-y-4 rounded-lg border bg-card p-6 [overflow-wrap:anywhere] sm:p-8";

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <main className="flex min-h-dvh items-center justify-center p-4">
      <section className={CARD}>
        <KeeperHubLogo className="size-8" />
        {children}
      </section>
    </main>
  );
}

// A new title takes focus, so a screen reader hears the new view. Keyed on
// the text: the views share one heading element.
function Title({ children }: { children: React.ReactNode }) {
  const ref = useRef<HTMLHeadingElement>(null);
  const text = Children.toArray(children).join("");
  useEffect(() => {
    if (text) {
      ref.current?.focus();
    }
  }, [text]);
  return (
    <h1
      className="font-bold text-xl leading-tight outline-none sm:text-2xl"
      ref={ref}
      tabIndex={-1}
    >
      {children}
    </h1>
  );
}

function Lead({ children }: { children: React.ReactNode }) {
  return <p className="text-muted-foreground text-sm">{children}</p>;
}

/**
 * The admin asked to become the owner opens the emailed link here, signed in
 * as themselves, and accepts with their own step-up or declines.
 */
export default function OwnershipTransferPage(): React.ReactElement {
  const { token } = useParams<{ token: string }>();
  const { data: session, isPending } = useSession();
  const { openAuthPrompt } = useAuthPrompt();
  const [view, setView] = useState<View>({ kind: "loading" });
  const [declining, setDeclining] = useState(false);
  const [takeOverDigest, setTakeOverDigest] = useState(true);
  const [confirmDecline, setConfirmDecline] = useState(false);
  const [declineError, setDeclineError] = useState<string>();
  const keepRef = useRef<HTMLButtonElement>(null);
  const declineRef = useRef<HTMLButtonElement>(null);
  const askedDecline = useRef(false);
  const confirmId = useId();
  const digestId = useId();
  const userId = session?.user?.id;
  const user = session?.user as
    | { email?: string | null; twoFactorEnabled?: boolean | null }
    | undefined;
  const isWallet = isWalletEmail(user?.email);
  const needsTwoFactor = !isWallet && user?.twoFactorEnabled === false;

  const load = useCallback(async (): Promise<void> => {
    const response = await getOwnershipLink(token).catch(() => null);
    const data = (await response?.json().catch(() => ({}))) as
      | (Partial<Request> & { code?: string; signedInAs?: string })
      | undefined;
    if (response?.ok && data?.organizationName) {
      setView({ kind: "open", request: data as Request });
    } else if (data?.code === "not_recipient") {
      setView({ kind: "wrong", signedInAs: data.signedInAs ?? "" });
    } else if (data?.code === "request_closed") {
      setView({ kind: "closed" });
    } else {
      setView({ kind: "failed" });
    }
  }, [token]);

  useEffect(() => {
    if (userId) {
      load().catch(() => undefined);
    }
  }, [userId, load]);

  // Focus follows the Decline confirm as it opens and closes; after a failed
  // decline it waits until Decline is enabled again.
  useEffect(() => {
    if (confirmDecline) {
      askedDecline.current = true;
      keepRef.current?.focus();
    } else if (askedDecline.current && !declining) {
      askedDecline.current = false;
      declineRef.current?.focus();
    }
  }, [confirmDecline, declining]);

  const request = view.kind === "open" ? view.request : null;
  const flow = useStepUpFlow({
    send: (factors) =>
      acceptOwnershipLink(token, {
        ...factors,
        ...(request?.offerDigest && { takeOverDigest }),
      }),
    isWallet,
    finalCodes: FINAL_CODES,
    unconfirmed: UNCONFIRMED,
    onDone: async () => {
      if (request) {
        refetchOrganizations();
        setView({ kind: "done", request });
      }
    },
    // A refusal that ends the request shows why, e.g. the closed view.
    onUnsure: async (why) => {
      if (why === "final") {
        await load();
      }
    },
    onGuard: () => undefined,
  });

  const decline = async (): Promise<void> => {
    if (!request) {
      return;
    }
    setDeclining(true);
    setConfirmDecline(false);
    setDeclineError(undefined);
    const response = await declineOwnershipLink(token).catch(() => null);
    setDeclining(false);
    if (response?.ok) {
      setView({ kind: "declined", request });
    } else if (response?.status === 404) {
      setView({ kind: "closed" });
    } else {
      setDeclineError("We could not decline the request. Try again.");
    }
  };

  if (isPending || (userId && view.kind === "loading")) {
    return (
      <Shell>
        <div className="flex justify-center py-6">
          <Spinner />
        </div>
      </Shell>
    );
  }

  if (!userId) {
    return (
      <Shell>
        <Title>Sign in to review this request</Title>
        <Lead>
          You were asked to become the Owner of an organization on KeeperHub.
          Sign in as the account the email was sent to.
        </Lead>
        <Button
          className="w-full sm:w-auto"
          onClick={() =>
            openAuthPrompt({
              action: "ownership-transfer",
              redirectTo: `/ownership-transfer/${encodeURIComponent(token)}`,
            })
          }
        >
          Sign in
        </Button>
      </Shell>
    );
  }

  if (view.kind === "wrong") {
    return (
      <Shell>
        <Title>This request is for another account</Title>
        <Lead>
          {view.signedInAs
            ? `You are signed in as ${view.signedInAs}.`
            : "You are signed in with another account."}{" "}
          Sign in as the account the email was sent to, then open the link
          again.
        </Lead>
        <Button
          className="w-full sm:w-auto"
          onClick={() => {
            signOut().finally(() => window.location.reload());
          }}
        >
          Switch account
        </Button>
      </Shell>
    );
  }

  if (view.kind === "closed") {
    return (
      <Shell>
        <Title>This link no longer works</Title>
        <Lead>
          You may have accepted it already, the Owner may have sent you a newer
          link or cancelled the request, it may have expired, or someone&apos;s
          role changed. Check your role under Settings &gt; Organization &gt;
          Users, or ask the Owner to send a new request.
        </Lead>
        <Button asChild className="w-full sm:w-auto" variant="outline">
          <Link href="/">Go to KeeperHub</Link>
        </Button>
      </Shell>
    );
  }

  if (view.kind === "failed") {
    return (
      <Shell>
        <Title>We could not load this request</Title>
        <Lead>Check your connection and try again.</Lead>
        <Button
          className="w-full sm:w-auto"
          onClick={() => {
            setView({ kind: "loading" });
            load().catch(() => undefined);
          }}
        >
          Try again
        </Button>
      </Shell>
    );
  }

  if (view.kind === "declined") {
    return (
      <Shell>
        <Title>You declined</Title>
        <Lead>Nothing changed. We let {view.request.fromName} know.</Lead>
        <Button asChild className="w-full sm:w-auto" variant="outline">
          <Link href="/">Go to KeeperHub</Link>
        </Button>
      </Shell>
    );
  }

  if (view.kind === "done") {
    return (
      <Shell>
        <Title>You are now the Owner of {view.request.organizationName}</Title>
        <Lead>{view.request.fromName} is now an Admin.</Lead>
        <Button asChild className="w-full sm:w-auto">
          <Link
            href={`/settings/${encodeURIComponent(view.request.organizationId)}/organization`}
          >
            Open organization settings
          </Link>
        </Button>
      </Shell>
    );
  }

  if (view.kind !== "open") {
    return <Shell>{null}</Shell>;
  }
  const { organizationName, fromName, fromEmail, expiresAt, offerDigest } =
    view.request;
  const busy = flow.busy || declining;

  return (
    <Shell>
      <Title>Become the Owner of {organizationName}?</Title>
      <Lead>
        {fromName}
        {fromEmail && fromEmail !== fromName ? ` (${fromEmail})` : ""} asked you
        to take it over. When you accept, they become an Admin.
      </Lead>
      {user?.email && !isWallet && (
        <p className="text-muted-foreground text-xs">
          Signed in as {user.email}
        </p>
      )}

      {(flow.error || declineError) && (
        <Notice role="alert" tone="danger">
          {flow.error?.message ?? declineError}
        </Notice>
      )}

      <StepUpPhases
        context={
          <>
            Confirm it is you to become the Owner of{" "}
            <strong>{organizationName}</strong>.
          </>
        }
        flow={flow}
        idPrefix="accept"
        submitLabel="Accept and become Owner"
        submitVariant="default"
        walletSubmitLabel="Sign and accept"
      />

      {flow.phase === "intro" && (
        <>
          <ul className="flex list-disc flex-col gap-1.5 pl-5 text-sm">
            <li>
              You become the <strong className="font-semibold">Owner</strong>:
              you can withdraw funds, export the wallet key, release held
              payments, manage billing and plans, require two-factor for all
              members and export the audit trail.
            </li>
            <li>
              As an Admin, they can still run workflows and use API keys that
              send from the wallet, and can change its spending limits and Safe
              policies. Change their role under Settings &gt; Organization &gt;
              Users if that should stop.
            </li>
            <li>
              Failure alerts come to you unless people are picked under Settings
              &gt; Organization &gt; Alerts &gt; Who gets alerts. Billing
              receipts move to you if the billing email is still the current
              Owner&apos;s; one set to a separate address stays. The
              organization wallet&apos;s email moves to your verified email, if
              you have one.
            </li>
            <li>
              After you accept, only you can make someone else the Owner, and
              you cannot leave the organization until you do.
            </li>
          </ul>
          <Notice tone="info">
            KeeperHub does not use the organization wallet&apos;s email to sign
            in or to approve key exports. If the wallet&apos;s private key was
            exported before, whoever has that copy can still use it.
          </Notice>
          {needsTwoFactor && (
            <Notice tone="warning">
              The Owner&apos;s actions ask for an authenticator code. Set up
              two-factor authentication under{" "}
              <Link
                className="underline underline-offset-2"
                href="/settings/security"
              >
                Account security
              </Link>
              , then come back to this link. It stays open until{" "}
              {requestExpiry(expiresAt)}.
            </Notice>
          )}
          {offerDigest && (
            <div className="space-y-1">
              <div className="flex items-start gap-2">
                <Checkbox
                  aria-describedby={`${digestId}-help`}
                  checked={takeOverDigest}
                  className="mt-0.5"
                  disabled={busy}
                  id={digestId}
                  onCheckedChange={(next) => setTakeOverDigest(next === true)}
                />
                <Label
                  className="cursor-pointer leading-snug"
                  htmlFor={digestId}
                >
                  Get the execution digest instead of {fromName}
                </Label>
              </div>
              <p
                className="pl-6 text-muted-foreground text-xs"
                id={`${digestId}-help`}
              >
                The scheduled email summary of workflow runs, failures and gas
                spend. {fromName} stops getting it either way. If you untick
                this, it still goes to its other subscribers. If there are none,
                it is turned off. You can change this later under Settings &gt;
                Organization &gt; Notifications.
              </p>
            </div>
          )}
          <p className="text-muted-foreground text-xs">
            This request expires on {requestExpiry(expiresAt)}.
          </p>
          {confirmDecline ? (
            <div className="space-y-3 rounded-md border p-3">
              <p className="text-sm" id={confirmId}>
                Decline this request? We tell {fromName}; they would have to
                send a new one.
              </p>
              <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
                <Button
                  aria-describedby={confirmId}
                  disabled={busy}
                  onClick={() => setConfirmDecline(false)}
                  ref={keepRef}
                  variant="outline"
                >
                  Keep request
                </Button>
                <Button
                  disabled={busy}
                  onClick={() => {
                    decline().catch(() => undefined);
                  }}
                  variant="destructive"
                >
                  {declining ? "Working..." : "Decline request"}
                </Button>
              </div>
            </div>
          ) : (
            <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
              <Button
                disabled={busy || flow.error?.final === true}
                onClick={() => setConfirmDecline(true)}
                ref={declineRef}
                variant="outline"
              >
                Decline
              </Button>
              <Button
                disabled={busy || needsTwoFactor || flow.error?.final === true}
                onClick={flow.begin}
              >
                {busy ? "Working..." : "Accept"}
              </Button>
            </div>
          )}
        </>
      )}
    </Shell>
  );
}
