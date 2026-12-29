"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import {
  type MfaRefusal,
  MfaRefusalNotice,
  mfaRefusalOf,
} from "@/components/auth/mfa-refusal";
import { StepUpPhases, useStepUpFlow } from "@/components/auth/step-up-flow";
import { DeleteContentsList } from "@/components/organization/delete-contents-list";
import { showDeletionCancelled } from "@/components/organization/deletion-cancelled";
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
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Notice } from "@/components/ui/notice";
import { useVisualViewportVars } from "@/hooks/use-visual-viewport-vars";
import {
  cancelOrganizationDeletion,
  getOrganizationDeletion,
  isStillMember,
  postOrganizationDeletion,
} from "@/lib/api-client";
import { isWalletEmail } from "@/lib/auth/wallet-constants";
import { useSession } from "@/lib/auth-client";
import { refreshOrganizationNotice } from "@/lib/hooks/use-organization-notice";
import type { DeleteContents } from "@/lib/org/delete-contents-types";
import type { DeletionState } from "@/lib/org/delete-request-types";
import { requestExpiry } from "@/lib/org/request-expiry";
import { SUPPORT_EMAIL } from "@/lib/social-links";
import { cn } from "@/lib/utils";
import type { StepUpExtra } from "@/lib/wallet/step-up-client";

const UNCONFIRMED =
  "We could not confirm whether the organization was deleted. Check your list of organizations.";
const WAIT_UNCONFIRMED =
  "We could not confirm whether the deletion was started. Check your email and the bar at the top of the app.";

const NOT_STARTED = "We could not start. Nothing was changed. Try again.";

// Server errors that say themselves that nothing was deleted.
const CLEAR_CODES = new Set([
  "email_send_failed",
  "delete_email_failed",
  "organization_plan_unreadable",
]);

// For these the window lists what is still in the organization.
const CONTENT_CODES = new Set([
  "organization_has_records",
  "organization_has_wallet",
  "organization_has_plan",
  "organization_has_unpaid",
  // It waits already: what is still to do before the end.
  "organization_delete_open",
]);

const BILLING_CODES = new Set([
  "organization_has_plan",
  "organization_has_unpaid",
]);

// Trying again in this window cannot help, or needs new codes.
const FINAL_CODES = new Set([
  "not_owner",
  "organization_has_records",
  "organization_has_members",
  "organization_has_wallet",
  "organization_has_plan",
  "organization_has_unpaid",
  "organization_plan_changed",
  "organization_plan_unreadable",
  "organization_busy",
  "organization_delete_open",
  "organization_delete_blocked",
  "organization_just_transferred",
  "no_email_address",
  "delete_email_failed",
  "mfa_not_enrolled",
  "mfa_enrollment_required",
  "org_mfa_enrollment_required",
  "mfa_pending",
]);

type Refusal = {
  message: string;
  code?: string;
  mfa?: MfaRefusal;
  /** The request that is already open. */
  open?: DeletionState;
  /** It may be deleted: an earlier try got no answer. */
  unsure?: boolean;
};

const UNSURE: Refusal = { message: UNCONFIRMED, unsure: true };

// Where the page is, so a two-factor link can come back to it.
const here = (): string => window.location.pathname + window.location.search;

type Check = {
  refusal: Refusal | null;
  atOnce: boolean;
  /** When it would be deleted if it started now. */
  deleteAfter?: string;
};

const sameName = (a: string, b: string): boolean => a.trim() === b.trim();

/**
 * Why the delete is refused now, and whether it happens at once. A failed check
 * refuses nothing, because the delete checks it all again.
 */
async function checkNow(organizationId: string): Promise<Check> {
  const response = await getOrganizationDeletion(organizationId);
  if (response.ok) {
    const { atOnce, deleteAfter } = (await response.json()) as {
      atOnce?: boolean;
      deleteAfter?: string;
    };
    return { refusal: null, atOnce: atOnce === true, deleteAfter };
  }
  return { refusal: await refusalOf(response), atOnce: false };
}

async function refusalOf(response: Response): Promise<Refusal | null> {
  if (response.status !== 409 && response.status !== 403) {
    return null;
  }
  const mfa = await mfaRefusalOf(response, here());
  const body = (await response.json().catch(() => ({}))) as {
    error?: string;
    code?: string;
  } & Partial<DeletionState>;
  return {
    message: body.error ?? "This organization cannot be deleted now.",
    code: body.code,
    open: body.deleteAfter
      ? {
          deleteAfter: body.deleteAfter,
          isRunning: body.isRunning === true,
          triesUntil: body.triesUntil ?? null,
        }
      : undefined,
    mfa,
  };
}

/**
 * Posts the delete. Without codes it can only ask for them, so a failure then
 * says that nothing was changed.
 */
async function sendDelete(
  organizationId: string,
  factors: StepUpExtra,
  fields: { name: string; confirmed: boolean }
): Promise<Response> {
  const asking = !(factors.signature || factors.code || factors.emailOtp);
  const notStarted = (): Response =>
    new Response(JSON.stringify({ error: NOT_STARTED }), { status: 400 });
  let response: Response;
  try {
    response = await postOrganizationDeletion(organizationId, {
      ...factors,
      ...fields,
    });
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

function describe({
  checking,
  atOnce,
}: {
  checking: boolean;
  atOnce: boolean;
}): string {
  if (checking) {
    return "Checking whether it can be deleted...";
  }
  return atOnce
    ? "It was never used, so it is deleted right away, for everyone. This cannot be undone."
    : "It is deleted 72 hours after you confirm. Until then it works as usual, and you can cancel.";
}

// What stays behind: tokens the list names, or any when there is no list.
const LEFT: Record<"named" | "unknown", string> = {
  named:
    " The tokens without a known price that are still there can stay behind.",
  unknown:
    " KeeperHub could not show what is still in it. Tokens without a known price that are there can stay behind.",
};

function leftText(contents: DeleteContents | null | undefined): string {
  if (contents === null) {
    return LEFT.unknown;
  }
  return contents?.money.some(({ verdict }) => verdict === "confirm")
    ? LEFT.named
    : "";
}

const CANCEL_UNTIL = "You can cancel it until it is deleted.";

/** Title and text about a request that is already open. */
function aboutOpen(
  name: string,
  { deleteAfter, isRunning, triesUntil }: DeletionState
): { title: string; text: string } {
  if (isRunning) {
    return { title: `${name} is being deleted now`, text: CANCEL_UNTIL };
  }
  return triesUntil
    ? {
        title: `${name} could not be deleted yet`,
        text: `We try again until ${requestExpiry(triesUntil)}. ${CANCEL_UNTIL}`,
      }
    : {
        title: `${name} will be deleted on ${requestExpiry(deleteAfter)}`,
        text: CANCEL_UNTIL,
      };
}

/** What an Owner should know and do before the 72 hours start. */
function BeforeTheWait({
  organizationId,
  contents,
  deleteAfter,
  confirmed,
  onConfirm,
  onFound,
  onNavigate,
}: {
  organizationId: string;
  /** Undefined while it is read, null when it could not be read. */
  contents: DeleteContents | null | undefined;
  deleteAfter: string | undefined;
  confirmed: boolean;
  onConfirm: (next: boolean) => void;
  onFound: (contents: DeleteContents | null) => void;
  onNavigate: () => void;
}): React.ReactElement {
  return (
    <>
      <DeleteContentsList
        key={organizationId}
        onFound={onFound}
        onNavigate={onNavigate}
        organizationId={organizationId}
      />
      <ul className="list-disc space-y-1 pl-4 text-muted-foreground text-xs">
        <li>
          A paid plan, an open invoice or unpaid extra usage must be solved
          before you can start.
        </li>
        <li>
          Solve the money and the payments{" "}
          {deleteAfter
            ? `before ${requestExpiry(deleteAfter)}`
            : "within the 72 hours"}
          . If something is left then, the delete waits for up to 7 days and is
          given up after that.
        </li>
        <li>
          At the end every member loses access, workflows stop, queued runs are
          cancelled, and API keys and agent connections stop working. What was
          paid for a cancelled run is not paid back.
        </li>
        <li>
          Support can restore it for 30 days. After that its data is erased, or
          once the last bill is settled if that is later. Records we must keep,
          such as bills and the audit log, stay.
        </li>
      </ul>
      <div className="flex items-start gap-2">
        <Checkbox
          checked={confirmed}
          className="mt-0.5"
          disabled={contents === undefined}
          id="deleteOrganizationConfirmed"
          onCheckedChange={(next) => onConfirm(next === true)}
        />
        <Label
          className="block font-normal text-xs leading-normal"
          htmlFor="deleteOrganizationConfirmed"
        >
          I checked what KeeperHub cannot see: other tokens and NFTs, money in
          other protocols (deposits, loans, staking, streams), switched-off
          networks that are not listed here, and contracts only this wallet or
          Safe controls.
          {leftText(contents)}
        </Label>
      </div>
    </>
  );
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
  const router = useRouter();
  const { data: session } = useSession();
  const isWallet = isWalletEmail(session?.user?.email);
  const organizationId = organization?.id ?? "";
  const name = organization?.name || "this organization";
  const [checking, setChecking] = useState(true);
  const [refusal, setRefusal] = useState<Refusal | null>(null);
  // Never used and empty: deleted at once. Every other one waits.
  const [atOnce, setAtOnce] = useState(false);
  const [deleteAfter, setDeleteAfter] = useState<string>();
  const [contents, setContents] = useState<DeleteContents | null>();
  const [typed, setTyped] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  // When it will be deleted, from the answer that started the wait.
  const startedUntil = useRef<string | null>(null);
  // The confirmation is about this list, so another one asks for it again.
  const listFound = useCallback(
    (found: DeleteContents | null | undefined): void => {
      setContents(found);
      setConfirmed(false);
    },
    []
  );
  const unconfirmed = atOnce ? UNCONFIRMED : WAIT_UNCONFIRMED;

  // The organization whose delete got no answer; kept when the window closes.
  const unanswered = useRef<string | null>(null);

  const flow = useStepUpFlow({
    send: async (factors) => {
      const response = await sendDelete(organizationId, factors, {
        name: typed,
        confirmed,
      });
      if (response.ok) {
        const body = (await response
          .clone()
          .json()
          .catch(() => ({}))) as { deleteAfter?: string };
        startedUntil.current = body.deleteAfter ?? null;
      }
      if (response.status === 409) {
        // Shown as on opening, with its link.
        const body = (await response
          .clone()
          .json()
          .catch(() => ({}))) as { error?: string; code?: string };
        if (body.code && BILLING_CODES.has(body.code) && body.error) {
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
    unconfirmed,
    onDone: () => (startedUntil.current ? waitStarted() : finish()),
    onUnsure: async (why) => {
      if (why === "lost") {
        unanswered.current = organizationId;
        refreshOrganizationNotice();
      }
      await finishIfGone();
    },
    onGuard: () => close(),
  });
  const [cancelling, setCancelling] = useState(false);
  const busy = flow.busy || cancelling;
  // The check on opening must not run again when the callbacks change.
  const finishRef = useRef<() => Promise<void>>(async () => undefined);

  useEffect(() => {
    if (!(open && organizationId)) {
      // So that the next opening starts with the check.
      setChecking(true);
      return;
    }
    let current = true;
    setRefusal(null);
    setAtOnce(false);
    setTyped("");
    listFound(undefined);
    setChecking(true);
    // If this fails, Continue still works: the delete checks it all again.
    checkNow(organizationId)
      .catch((): Check => ({ refusal: null, atOnce: false }))
      .then(async ({ refusal: found, atOnce: now, deleteAfter: end }) => {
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
        setAtOnce(now);
        setDeleteAfter(end);
        setRefusal(listed ? found : UNSURE);
      });
    return () => {
      current = false;
    };
  }, [open, organizationId, listFound]);

  function close(): void {
    flow.reset();
    setRefusal(null);
    onOpenChange(false);
  }

  function follow(): void {
    close();
    onNavigate?.();
  }

  async function waitStarted(): Promise<void> {
    const until = startedUntil.current;
    startedUntil.current = null;
    unanswered.current = null;
    close();
    refreshOrganizationNotice();
    if (until) {
      toast.success(
        `${name} will be deleted on ${requestExpiry(until)}. We emailed you, and you can cancel it until then.`
      );
    }
    await Promise.resolve();
  }

  async function cancelOpen(): Promise<void> {
    setCancelling(true);
    const response = await cancelOrganizationDeletion(organizationId).catch(
      () => null
    );
    const body = (await response?.json().catch(() => null)) as {
      error?: string;
      planUntil?: string | null;
    } | null;
    setCancelling(false);
    refreshOrganizationNotice();
    if (response?.ok) {
      showDeletionCancelled(name, body?.planUntil, () => {
        onNavigate?.();
        router.push(`/settings/${organizationId}/billing`);
      });
      close();
    } else {
      toast.error(
        body?.error ?? "We could not cancel the deletion. Try again."
      );
    }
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
  const waiting = refusal?.open && aboutOpen(name, refusal.open);
  let title = `Delete ${name}?`;
  if (refusal?.unsure) {
    title = `Was ${name} deleted?`;
  } else if (waiting) {
    title = waiting.title;
  } else if (blocked) {
    title = `${name} cannot be deleted now`;
  }
  const reason = refusal?.unsure
    ? "The last try got no answer."
    : (waiting?.text ?? "This is the reason:");
  const waits = !(checking || atOnce || refused);
  const ready =
    !(checking || busy) &&
    sameName(typed, organization?.name ?? "") &&
    (atOnce || confirmed);

  return (
    <AlertDialog
      onOpenChange={(next) => !(next || busy) && close()}
      open={open}
    >
      {/* Long names break; a tall window scrolls on small phones. */}
      <AlertDialogContent
        className={cn(
          "max-h-[calc(100dvh-2rem)] overflow-y-auto [overflow-wrap:anywhere]",
          // A field that gets the focus stays above the sticky footer.
          waits && "scroll-pb-36 sm:scroll-pb-24"
        )}
      >
        <KeyboardSafeVars />
        <AlertDialogHeader>
          <AlertDialogTitle className="px-6 sm:pl-0">{title}</AlertDialogTitle>
          <AlertDialogDescription>
            {blocked ? reason : describe({ checking, atOnce })}
          </AlertDialogDescription>
        </AlertDialogHeader>

        {refusal?.mfa && (
          <MfaRefusalNotice onNavigate={follow} refusal={refusal.mfa} />
        )}
        {refusal && !(refusal.mfa || waiting) && (
          <Notice role="alert" tone="danger">
            {refusal.message}
            {refusal.code === "no_email_address" && (
              <>
                {" "}
                <Link
                  className="font-medium underline"
                  href="/settings/security"
                  onClick={follow}
                >
                  Open Account security
                </Link>
              </>
            )}
            {refusal.code && BILLING_CODES.has(refusal.code) && (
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
              Confirm it is you to delete <strong>{name}</strong>
              {atOnce ? "." : " after 72 hours."}
            </>
          }
          flow={flow}
          idPrefix="delete-org"
          submitLabel={atOnce ? "Delete organization" : "Start the deletion"}
          walletSubmitLabel={atOnce ? "Sign and delete" : "Sign and start"}
        />

        {flow.phase === "intro" && (
          <>
            {!refused && (
              <>
                {waits && (
                  <BeforeTheWait
                    confirmed={confirmed}
                    contents={contents}
                    deleteAfter={deleteAfter}
                    onConfirm={setConfirmed}
                    onFound={listFound}
                    onNavigate={follow}
                    organizationId={organizationId}
                  />
                )}
                <div className="flex flex-col gap-2" data-keyboard-safe>
                  <Label className="block" htmlFor="deleteOrganizationName">
                    Type{" "}
                    <span className="font-mono font-semibold">
                      {organization?.name}
                    </span>{" "}
                    to confirm
                  </Label>
                  <Input
                    autoComplete="off"
                    disabled={busy}
                    id="deleteOrganizationName"
                    onChange={(event) => setTyped(event.target.value)}
                    value={typed}
                  />
                </div>
                <p className="text-muted-foreground text-xs">
                  {isWallet
                    ? "Next, confirm it is you: enter any codes you turned on, then sign with your wallet."
                    : "Next, confirm it is you with an emailed code and your authenticator code."}{" "}
                  Backup codes do not work here. If you lost your authenticator
                  or your inbox, write to {SUPPORT_EMAIL}.
                </p>
              </>
            )}
            {/* In view while the text above scrolls. */}
            <AlertDialogFooter
              className={cn(
                waits &&
                  "sticky -bottom-6 -mx-6 -mb-6 border-t bg-background px-6 py-4"
              )}
            >
              <AlertDialogCancel disabled={busy}>
                {refused ? "Close" : "Cancel"}
              </AlertDialogCancel>
              {waiting && (
                <Button disabled={busy} onClick={cancelOpen}>
                  {cancelling ? "Working..." : "Cancel deletion"}
                </Button>
              )}
              {!refused && (
                <Button
                  disabled={!ready}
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
