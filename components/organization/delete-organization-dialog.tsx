"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import {
  type MfaRefusal,
  MfaRefusalNotice,
  mfaRefusalOf,
} from "@/components/auth/mfa-refusal";
import { StepUpPhases, useStepUpFlow } from "@/components/auth/step-up-flow";
import { DeleteContentsList } from "@/components/organization/delete-contents-list";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Notice } from "@/components/ui/notice";
import { useVisualViewportVars } from "@/hooks/use-visual-viewport-vars";
import {
  getOrganizationDeletion,
  isStillMember,
  postOrganizationDeletion,
} from "@/lib/api-client";
import { isWalletEmail } from "@/lib/auth/wallet-constants";
import { useSession } from "@/lib/auth-client";
import { SUPPORT_EMAIL } from "@/lib/social-links";
import type { StepUpExtra } from "@/lib/wallet/step-up-client";

const UNCONFIRMED =
  "We could not confirm whether the organization was deleted. Check your list of organizations.";

const NOT_STARTED = "We could not start. Nothing was changed. Try again.";

// Server errors that say themselves that nothing was deleted.
const CLEAR_CODES = new Set([
  "email_send_failed",
  "organization_plan_unreadable",
]);

// For these the window lists what is still in the organization.
const CONTENT_CODES = new Set([
  "organization_has_records",
  "organization_has_wallet",
  "organization_has_plan",
]);

// Trying again in this window cannot help, or needs new codes.
const FINAL_CODES = new Set([
  "not_owner",
  "organization_has_records",
  "organization_has_wallet",
  "organization_has_plan",
  "organization_plan_changed",
  "organization_plan_unreadable",
  "organization_busy",
  "mfa_not_enrolled",
  "mfa_enrollment_required",
  "org_mfa_enrollment_required",
  "mfa_pending",
]);

type Refusal = {
  message: string;
  code?: string;
  mfa?: MfaRefusal;
  /** It may be deleted: an earlier try got no answer. */
  unsure?: boolean;
};

const UNSURE: Refusal = { message: UNCONFIRMED, unsure: true };

// Where the page is, so a two-factor link can come back to it.
const here = (): string => window.location.pathname + window.location.search;

/** Why the delete is refused now, or null; also null when the check failed. */
async function refusalNow(organizationId: string): Promise<Refusal | null> {
  const response = await getOrganizationDeletion(organizationId);
  if (response.status !== 409 && response.status !== 403) {
    return null;
  }
  const mfa = await mfaRefusalOf(response, here());
  const body = (await response.json().catch(() => ({}))) as {
    error?: string;
    code?: string;
  };
  return {
    message: body.error ?? "This organization cannot be deleted now.",
    code: body.code,
    mfa,
  };
}

/**
 * Posts the delete. Without codes it can only ask for them, so a failure then
 * says that nothing was changed.
 */
async function sendDelete(
  organizationId: string,
  factors: StepUpExtra
): Promise<Response> {
  const asking = !(factors.signature || factors.code || factors.emailOtp);
  const notStarted = (): Response =>
    new Response(JSON.stringify({ error: NOT_STARTED }), { status: 400 });
  let response: Response;
  try {
    response = await postOrganizationDeletion(organizationId, factors);
  } catch (error) {
    if (asking) {
      return notStarted();
    }
    throw error;
  }
  if (!asking || response.status < 500) {
    return response;
  }
  const { code } = (await response
    .clone()
    .json()
    .catch(() => ({}))) as { code?: string };
  return code && CLEAR_CODES.has(code) ? response : notStarted();
}

// Keeps the window above the phone keyboard (keyboard-safe-window).
function KeyboardSafeVars(): null {
  useVisualViewportVars();
  return null;
}

/**
 * The Owner deletes an organization: what refuses it is shown on opening, then
 * the step-up every sensitive action asks for. Shared by the settings page and
 * the manage organizations window.
 */
export function DeleteOrganizationDialog({
  organization,
  open,
  onOpenChange,
  onDeleted,
  onNavigate,
}: {
  organization: { id: string; name: string } | null;
  open: boolean;
  onOpenChange: (next: boolean) => void;
  onDeleted: () => Promise<void>;
  /** A link was followed: close whatever is behind this window too. */
  onNavigate?: () => void;
}): React.ReactElement {
  const { data: session } = useSession();
  const isWallet = isWalletEmail(session?.user?.email);
  const organizationId = organization?.id ?? "";
  const name = organization?.name || "this organization";
  const [checking, setChecking] = useState(false);
  const [refusal, setRefusal] = useState<Refusal | null>(null);

  // The organization whose delete got no answer; kept when the window closes.
  const unanswered = useRef<string | null>(null);

  const flow = useStepUpFlow({
    send: async (factors) => {
      const response = await sendDelete(organizationId, factors);
      if (response.status === 409) {
        // Shown as on opening, with its link.
        const body = (await response
          .clone()
          .json()
          .catch(() => ({}))) as { error?: string; code?: string };
        if (body.code === "organization_has_plan" && body.error) {
          setRefusal({ message: body.error, code: body.code });
        }
      }
      if (response.status !== 403) {
        return response;
      }
      // Shown in this window; the flow itself would show a toast and close it.
      const mfa = await mfaRefusalOf(response, here());
      if (mfa) {
        setRefusal({ message: mfa.message, mfa });
      } else if (unanswered.current === organizationId) {
        setRefusal(UNSURE);
      }
      return new Response(response.body, { status: 409 });
    },
    isWallet,
    finalCodes: FINAL_CODES,
    unconfirmed: UNCONFIRMED,
    onDone: finish,
    onUnsure: async (why) => {
      if (why === "lost") {
        unanswered.current = organizationId;
      }
      await finishIfGone();
    },
    onGuard: () => close(),
  });
  const { busy } = flow;
  // The check on opening must not run again when the callbacks change.
  const finishRef = useRef<() => Promise<void>>(async () => undefined);

  useEffect(() => {
    if (!(open && organizationId)) {
      return;
    }
    let current = true;
    setRefusal(null);
    setChecking(true);
    // If this fails, Continue still works: the delete checks it all again.
    refusalNow(organizationId)
      .catch(() => null)
      .then(async (found) => {
        const maybeGone =
          found?.code === "not_owner" && unanswered.current === organizationId;
        const listed = maybeGone ? await isStillMember(organizationId) : true;
        if (!current) {
          return;
        }
        setChecking(false);
        if (listed === false) {
          await finishRef.current();
          return;
        }
        setRefusal(listed ? found : UNSURE);
      });
    return () => {
      current = false;
    };
  }, [open, organizationId]);

  function close(): void {
    flow.reset();
    setRefusal(null);
    onOpenChange(false);
  }

  function follow(): void {
    close();
    onNavigate?.();
  }

  async function finish(): Promise<void> {
    unanswered.current = null;
    close();
    await onDeleted();
  }
  finishRef.current = finish;

  // Only after a lost answer: otherwise the user was removed, not the
  // organization.
  async function finishIfGone(): Promise<void> {
    if (
      unanswered.current === organizationId &&
      (await isStillMember(organizationId)) === false
    ) {
      await finish();
    }
  }

  const refused = refusal !== null || flow.error?.final === true;
  // Not for a missing second factor: that one can be set up.
  const blocked = refused && !refusal?.mfa;
  let title = `Delete ${name}?`;
  if (refusal?.unsure) {
    title = `Was ${name} deleted?`;
  } else if (blocked) {
    title = `${name} cannot be deleted now`;
  }
  const reason = refusal?.unsure
    ? "The last try got no answer."
    : "This is the reason:";
  const needsSetUp =
    refusal?.mfa !== undefined && refusal.mfa.code !== "mfa_pending";

  return (
    <AlertDialog
      onOpenChange={(next) => !(next || busy) && close()}
      open={open}
    >
      {/* Long names break; a tall window scrolls on small phones. */}
      <AlertDialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto [overflow-wrap:anywhere]">
        <KeyboardSafeVars />
        <AlertDialogHeader>
          <AlertDialogTitle className="px-6 sm:pl-0">{title}</AlertDialogTitle>
          <AlertDialogDescription>
            {blocked
              ? reason
              : "This removes it for everyone, with its workflows, connections, members and invitations. It cannot be undone."}
          </AlertDialogDescription>
        </AlertDialogHeader>

        {refusal?.mfa && (
          <MfaRefusalNotice onNavigate={follow} refusal={refusal.mfa} />
        )}
        {needsSetUp && (
          <p className="text-muted-foreground text-xs">
            After the set-up, this organization may count as used, and then it
            cannot be deleted yet.
          </p>
        )}
        {refusal && !refusal.mfa && (
          <Notice role="alert" tone="danger">
            {refusal.message}
            {refusal.code === "organization_has_plan" && (
              <>
                {" "}
                <Link
                  className="font-medium underline"
                  href={`/settings/${organizationId}/billing`}
                  onClick={follow}
                >
                  Open Billing
                </Link>
              </>
            )}
          </Notice>
        )}
        {refusal?.code && CONTENT_CODES.has(refusal.code) && (
          <DeleteContentsList
            emptyIsNotEnough={refusal.code !== "organization_has_plan"}
            key={organizationId}
            onNavigate={follow}
            organizationId={organizationId}
          />
        )}
        {flow.error && !refusal && (
          <Notice role="alert" tone="danger">
            {flow.error.message}
          </Notice>
        )}

        <StepUpPhases
          context={
            <>
              Confirm it is you to delete <strong>{name}</strong>.
            </>
          }
          flow={flow}
          idPrefix="delete-org"
          submitLabel="Delete organization"
          walletSubmitLabel="Sign and delete"
        />

        {flow.phase === "intro" && (
          <>
            {!refused && (
              <>
                <Notice tone="info">
                  Only an organization that was never used can be deleted for
                  now: one without a wallet, a paid plan, or records of runs and
                  changes.
                </Notice>
                <p className="text-muted-foreground text-xs">
                  {isWallet
                    ? "Next, confirm it is you: enter any codes you turned on, then sign with your wallet."
                    : "Next, confirm it is you with an emailed code and your authenticator code."}{" "}
                  Backup codes do not work here. If you lost your authenticator
                  or your inbox, write to {SUPPORT_EMAIL}.
                </p>
              </>
            )}
            <AlertDialogFooter>
              <AlertDialogCancel disabled={busy}>
                {refused ? "Close" : "Cancel"}
              </AlertDialogCancel>
              {!refused && (
                <Button
                  disabled={checking || busy}
                  onClick={flow.begin}
                  variant="destructive"
                >
                  {checking || busy ? "Checking..." : "Continue"}
                </Button>
              )}
            </AlertDialogFooter>
          </>
        )}
      </AlertDialogContent>
    </AlertDialog>
  );
}
