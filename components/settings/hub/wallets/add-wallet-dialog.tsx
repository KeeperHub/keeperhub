"use client";

import Link from "next/link";
import { useEffect, useEffectEvent, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Notice } from "@/components/ui/notice";
import { useVisualViewportVars } from "@/hooks/use-visual-viewport-vars";
import { STEP_UP_CODE } from "@/lib/mfa/step-up-policy";
import {
  CODE_TTL_MINUTES,
  CREATE_PENDING_MINUTES,
  WALLET_ERROR,
  WALLET_LABEL_MAX_LENGTH,
  WALLET_REQUEST_LIMITS,
} from "@/lib/org-wallets/constants";
import type { OrgWalletRow } from "@/lib/wallet/types";
import {
  confirmWalletRequest,
  resendWalletRequestCode,
  startWalletRequest,
  type WalletCallError,
} from "@/lib/wallet/wallet-api";

type Step = "details" | "code" | "owner";

const SIX_DIGITS = /^\d{6}$/;
const NON_DIGITS = /\D/g;
const CODE_LENGTH = 6;

const INPUT = {
  LABEL: "addWalletLabel",
  EMAIL: "addWalletEmail",
  EMAIL_CODE: "addWalletEmailCode",
  TOTP: "addWalletTotp",
} as const;
type InputId = (typeof INPUT)[keyof typeof INPUT];

const ERROR_ID = "addWalletError";
const RESUME_ID = "addWalletResume";
const RESUME_HINT_ID = "addWalletResumeHint";
const helpId = (field: InputId): string => `${field}Help`;

const STEP_INPUT: Record<Step, InputId> = {
  details: INPUT.LABEL,
  code: INPUT.EMAIL_CODE,
  owner: INPUT.TOTP,
};

// The email code is the problem: go back to it, keeping the authenticator code.
const CODE_ERRORS: ReadonlySet<string> = new Set([
  WALLET_ERROR.CODE_INVALID,
  WALLET_ERROR.CODE_EXPIRED,
  WALLET_ERROR.CODE_TRIES_USED,
]);
// This request can take no more codes once its resends are used.
const CODE_DEAD_ERRORS: ReadonlySet<string> = new Set([
  WALLET_ERROR.CODE_EXPIRED,
  WALLET_ERROR.CODE_TRIES_USED,
]);
// Refusals the confirm route makes only after its own wait check has passed.
const PAST_WAIT_ERRORS: ReadonlySet<string> = new Set([
  ...CODE_ERRORS,
  WALLET_ERROR.CREATE_FAILED,
  STEP_UP_CODE.MFA_CODE_INVALID,
  STEP_UP_CODE.SIGNATURE_REQUIRED,
  STEP_UP_CODE.FACTORS_REQUIRED,
  STEP_UP_CODE.WALLET_SIGNATURE_INVALID,
]);
// The label or email no longer works, or the request is gone: start again.
const DETAILS_ERRORS: ReadonlySet<string> = new Set([
  WALLET_ERROR.REQUEST_NOT_FOUND,
  WALLET_ERROR.REQUEST_EXPIRED,
  WALLET_ERROR.LABEL_INVALID,
  WALLET_ERROR.LABEL_TAKEN,
  WALLET_ERROR.EMAIL_INVALID,
  WALLET_ERROR.EMAIL_TAKEN,
]);
const LABEL_ERRORS: ReadonlySet<string> = new Set([
  WALLET_ERROR.LABEL_INVALID,
  WALLET_ERROR.LABEL_TAKEN,
]);
const EMAIL_ERRORS: ReadonlySet<string> = new Set([
  WALLET_ERROR.EMAIL_INVALID,
  WALLET_ERROR.EMAIL_TAKEN,
]);
// The organization can no longer add a wallet: close and refresh the card.
const CLOSING_ERRORS: ReadonlySet<string> = new Set([
  WALLET_ERROR.AT_CAP,
  WALLET_ERROR.NOT_ENTERPRISE,
  WALLET_ERROR.FEATURE_OFF,
  WALLET_ERROR.ORG_HALTED,
  WALLET_ERROR.NO_PRIMARY,
  WALLET_ERROR.NOT_OWNER,
  WALLET_ERROR.FORBIDDEN,
]);

const onlyDigits = (raw: string): string =>
  raw.replace(NON_DIGITS, "").slice(0, CODE_LENGTH);

const localError = (message: string): WalletCallError => ({
  status: 0,
  code: null,
  message,
});

/** The field a refusal points at, if any. */
function fieldFor(code: string): InputId | null {
  if (CODE_ERRORS.has(code)) {
    return INPUT.EMAIL_CODE;
  }
  if (LABEL_ERRORS.has(code)) {
    return INPUT.LABEL;
  }
  if (EMAIL_ERRORS.has(code)) {
    return INPUT.EMAIL;
  }
  if (code === STEP_UP_CODE.MFA_CODE_INVALID) {
    return INPUT.TOTP;
  }
  return null;
}

// Keeps the window above the phone keyboard (keyboard-safe-window).
function KeyboardSafeVars(): null {
  useVisualViewportVars();
  return null;
}

function StepCount({ step }: { step: Step }): React.ReactElement {
  const index = { details: 1, code: 2, owner: 3 }[step];
  return (
    <span className="text-muted-foreground text-xs">Step {index} of 3</span>
  );
}

/** An open request: what it was made with, so step 1 can offer to go back to it. */
type KeptRequest = {
  id: string;
  label: string;
  email: string;
  startedAt: number;
  /** When the last code was emailed; null if the email did not go out. */
  codeSentAt: number | null;
};

/** True once the last emailed code is past its lifetime. */
function codeExpired(request: KeptRequest | null): boolean {
  return (
    request?.codeSentAt != null &&
    Date.now() - request.codeSentAt > WALLET_REQUEST_LIMITS.CODE_TTL_MS
  );
}

/**
 * The owner adds an EVM wallet: label and email, the code sent to that email,
 * then the owner's authenticator (and wallet signature on wallet accounts).
 * Closing keeps an open request, so the owner can come back with the code.
 */
export function AddWalletDialog({
  open,
  organizationId,
  organizationName,
  onOpenChange,
  onChanged,
}: {
  open: boolean;
  organizationId: string;
  organizationName: string;
  onOpenChange: (next: boolean) => void;
  /** A wallet was added, or the organization can no longer add one. */
  onChanged: (wallet: OrgWalletRow | null) => void;
}): React.ReactElement {
  const [step, setStep] = useState<Step>("details");
  const [label, setLabel] = useState("");
  const [email, setEmail] = useState("");
  const [emailCode, setEmailCode] = useState("");
  const [totp, setTotp] = useState("");
  const [request, setRequest] = useState<KeptRequest | null>(null);
  // The request whose confirm got create_pending (with its time) or no answer (null).
  const [waited, setWaited] = useState<{
    id: string;
    at: number | null;
  } | null>(null);
  const [isWallet, setIsWallet] = useState(false);
  const [emailFailed, setEmailFailed] = useState(false);
  const [resendsLeft, setResendsLeft] = useState<number>(
    WALLET_REQUEST_LIMITS.MAX_RESENDS
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<WalletCallError | null>(null);
  const [errorField, setErrorField] = useState<InputId | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [focusId, setFocusId] = useState<InputId | typeof RESUME_ID | null>(
    null
  );

  // Inputs are disabled while busy, so focus moves back once the call is over.
  useEffect(() => {
    if (busy || focusId === null) {
      return;
    }
    document.getElementById(focusId)?.focus();
    setFocusId(null);
  }, [busy, focusId]);

  function reset(): void {
    setStep("details");
    setLabel("");
    setEmail("");
    setEmailCode("");
    setTotp("");
    setRequest(null);
    setWaited(null);
    setEmailFailed(false);
    setResendsLeft(WALLET_REQUEST_LIMITS.MAX_RESENDS);
    setError(null);
    setErrorField(null);
    setNotice(null);
  }

  const requestExpired =
    request !== null &&
    Date.now() - request.startedAt > WALLET_REQUEST_LIMITS.REQUEST_TTL_MS;
  /** Back to step 2 for an expired code, naming the way to a new one. */
  function showExpiredCode(): void {
    setEmailCode("");
    setTotp("");
    setStep("code");
    setFocusId(INPUT.EMAIL_CODE);
    setNotice(
      resendsLeft === 0
        ? "That code has expired. Start again to get a new one."
        : "That code has expired. Send a new code."
    );
  }

  // On reopen: drop an expired request, and send a stale code back to step 2.
  const checkKept = useEffectEvent((): void => {
    if (request === null) {
      return;
    }
    if (Date.now() - request.startedAt > WALLET_REQUEST_LIMITS.REQUEST_TTL_MS) {
      reset();
      return;
    }
    if (codeExpired(request) && step !== "details") {
      showExpiredCode();
    }
  });
  useEffect(() => {
    if (open) {
      checkKept();
    }
  }, [open]);

  /** Closed by the user: an open request is kept for when they come back. */
  function dismiss(): void {
    if (request === null) {
      reset();
    } else {
      clearMessages();
    }
    onOpenChange(false);
  }

  /** Done with this request: the wallet was added, or adding is refused. */
  function finish(): void {
    reset();
    onOpenChange(false);
  }

  function clearMessages(): void {
    setError(null);
    setErrorField(null);
    setNotice(null);
  }

  function failLocal(message: string, field: InputId): void {
    setError(localError(message));
    setErrorField(field);
    setFocusId(field);
  }

  function toCodeStep(id: string, resends: number, sent: boolean): void {
    const now = Date.now();
    setRequest({
      id,
      label: label.trim(),
      email: email.trim(),
      startedAt: now,
      codeSentAt: sent ? now : null,
    });
    setEmailCode("");
    setTotp("");
    setResendsLeft(resends);
    setStep("code");
  }

  /** Back to step 1 with the label and email kept, for a new request. */
  function startAgain(): void {
    clearMessages();
    setRequest(null);
    setWaited(null);
    setEmailFailed(false);
    setEmailCode("");
    setTotp("");
    setStep("details");
    setFocusId(INPUT.LABEL);
  }

  function routeError(failure: WalletCallError): void {
    const code = failure.code ?? "";
    if (code === WALLET_ERROR.REQUEST_USED) {
      toast.info("This wallet was already added.");
      onChanged(null);
      finish();
      return;
    }
    if (CLOSING_ERRORS.has(code)) {
      toast.error(failure.message);
      onChanged(null);
      finish();
      return;
    }
    // An earlier attempt may still be finishing; its authenticator code may already be spent.
    if (code === WALLET_ERROR.CREATE_PENDING) {
      setError(failure);
      setErrorField(null);
      setTotp("");
      setStep("owner");
      setWaited(request ? { id: request.id, at: Date.now() } : null);
      // A code sent during the wait is refused before it is used.
      setFocusId(INPUT.TOTP);
      return;
    }
    setError(failure);
    setErrorField(fieldFor(code));
    if (code === WALLET_ERROR.RESEND_LIMIT) {
      setResendsLeft(0);
    }
    if (CODE_ERRORS.has(code)) {
      setEmailCode("");
      setStep("code");
      setFocusId(INPUT.EMAIL_CODE);
      return;
    }
    setTotp("");
    if (DETAILS_ERRORS.has(code)) {
      setRequest(null);
      setWaited(null);
      setStep("details");
      setFocusId(EMAIL_ERRORS.has(code) ? INPUT.EMAIL : INPUT.LABEL);
    } else {
      setFocusId(STEP_INPUT[step]);
    }
  }

  async function start(): Promise<void> {
    if (label.trim().length === 0) {
      failLocal("Enter a label for the wallet.", INPUT.LABEL);
      return;
    }
    if (email.trim().length === 0) {
      failLocal("Enter the wallet's recovery email.", INPUT.EMAIL);
      return;
    }
    setBusy(true);
    clearMessages();
    const result = await startWalletRequest(
      organizationId,
      label.trim(),
      email.trim()
    );
    setBusy(false);
    if (result.ok) {
      setIsWallet(result.data.ownerFactors.includes("wallet"));
      setEmailFailed(false);
      toCodeStep(
        result.data.requestId,
        result.data.resendsLeft ?? WALLET_REQUEST_LIMITS.MAX_RESENDS,
        true
      );
      return;
    }
    const { requestId: savedId, ownerFactors } = result.error;
    // Saved, but the email failed: a new code can be sent from step 2.
    if (result.error.code === WALLET_ERROR.EMAIL_SEND_FAILED && savedId) {
      setIsWallet(ownerFactors?.includes("wallet") ?? false);
      setEmailFailed(true);
      toCodeStep(savedId, WALLET_REQUEST_LIMITS.MAX_RESENDS, false);
      setError(
        localError(
          `The code email to ${email.trim()} did not go out. Send a new code below.`
        )
      );
      return;
    }
    // Org-wide wait; if this request's own confirm waited, it may be the one finishing.
    if (result.error.code === WALLET_ERROR.CREATE_PENDING) {
      const ownWait = canResumeCode && waited?.id === request?.id;
      // Sure only inside the wait seen; later another owner may have replaced it.
      const sure =
        waited?.at != null &&
        Date.now() - waited.at < WALLET_REQUEST_LIMITS.CREATE_PENDING_MS;
      const state = sure ? "is still" : "may still be";
      setError(
        ownWait
          ? localError(
              `Your earlier request ${state} being added. Wait about ${CREATE_PENDING_MINUTES} minutes, then choose ${resumeLabel} to finish it. Choosing Send code here cancels that request and starts over.`
            )
          : result.error
      );
      setErrorField(null);
      setFocusId(ownWait ? RESUME_ID : INPUT.LABEL);
      return;
    }
    routeError(result.error);
  }

  async function resend(): Promise<void> {
    if (!request) {
      return;
    }
    setBusy(true);
    clearMessages();
    const result = await resendWalletRequestCode(organizationId, request.id);
    setBusy(false);
    if (!result.ok) {
      routeError(result.error);
      return;
    }
    setResendsLeft(result.data.resendsLeft);
    setRequest({ ...request, codeSentAt: Date.now() });
    setEmailFailed(false);
    setEmailCode("");
    setFocusId(INPUT.EMAIL_CODE);
    setNotice("A new code is on its way. The earlier one no longer works.");
  }

  function toOwnerStep(): void {
    if (!SIX_DIGITS.test(emailCode)) {
      failLocal("Enter the 6-digit code from the email.", INPUT.EMAIL_CODE);
      return;
    }
    clearMessages();
    setStep("owner");
  }

  async function confirm(): Promise<void> {
    if (!request) {
      return;
    }
    if (!SIX_DIGITS.test(totp)) {
      failLocal("Enter the 6-digit code from your authenticator.", INPUT.TOTP);
      return;
    }
    setBusy(true);
    clearMessages();
    const result = await confirmWalletRequest(organizationId, request.id, {
      walletEmailCode: emailCode,
      code: totp,
    });
    setBusy(false);
    if (!result.ok) {
      if (result.error.detail) {
        console.warn("[AddWallet] Wallet could not sign:", result.error.detail);
      }
      // The wallet may have been added before the answer was lost.
      if (result.error.noAnswer) {
        // A lost answer may have been create_pending for this request.
        setWaited({ id: request.id, at: null });
        onChanged(null);
        routeError({
          ...result.error,
          message:
            "No answer from the server. The wallet may have been added: enter a new authenticator code to finish, or close this and check the list.",
        });
        return;
      }
      // Only a refusal made after the route's wait check proves the wait is over.
      if (result.error.code && PAST_WAIT_ERRORS.has(result.error.code)) {
        setWaited(null);
      }
      routeError(result.error);
      return;
    }
    toast.success(`Wallet "${result.data.wallet.label}" added`);
    onChanged(result.data.wallet);
    finish();
  }

  // With no resends left, a dead code can only be replaced by a new request.
  const codeDead = resendsLeft === 0 && CODE_DEAD_ERRORS.has(error?.code ?? "");
  const needsAuthenticator = error?.code === STEP_UP_CODE.MFA_NOT_ENROLLED;
  const errorText = codeDead
    ? "This code no longer works and no more codes can be sent for this request. Start again to get a new one."
    : error?.message;
  // The error above already says no more codes can be sent.
  const saysNoMoreCodes = codeDead || error?.code === WALLET_ERROR.RESEND_LIMIT;
  const canResumeCode =
    request !== null &&
    !requestExpired &&
    request.label === label.trim() &&
    request.email === email.trim();
  const resumeLabel =
    request?.codeSentAt === null ? "Continue that request" : "Enter that code";

  /** aria props tying a field to its helper text and to the error above. */
  function fieldAria(
    field: InputId,
    hasHelp: boolean
  ): { "aria-invalid": boolean; "aria-describedby": string | undefined } {
    const invalid = error !== null && errorField === field;
    const ids = [hasHelp ? helpId(field) : null, invalid ? ERROR_ID : null]
      .filter(Boolean)
      .join(" ");
    return { "aria-invalid": invalid, "aria-describedby": ids || undefined };
  }

  // Closing keeps the request (dismiss); only a call in flight holds the dialog.
  const holdOpen = (event: Event): void => {
    if (busy) {
      event.preventDefault();
    }
  };

  const cancelButton = (
    <Button disabled={busy} onClick={dismiss} type="button" variant="outline">
      Cancel
    </Button>
  );

  return (
    <Dialog onOpenChange={(next) => !(next || busy) && dismiss()} open={open}>
      <DialogContent
        className="max-h-[calc(100dvh-2rem)] overflow-y-auto [overflow-wrap:anywhere]"
        onEscapeKeyDown={holdOpen}
        onInteractOutside={holdOpen}
      >
        <KeyboardSafeVars />
        <DialogHeader>
          <DialogTitle>Add a wallet</DialogTitle>
          <DialogDescription>
            A new EVM wallet for {organizationName}, with its own key and
            recovery email.
          </DialogDescription>
          <StepCount step={step} />
        </DialogHeader>

        {error && !needsAuthenticator && (
          <div id={ERROR_ID}>
            <Notice role="alert" tone="danger">
              {errorText}
            </Notice>
          </div>
        )}
        {needsAuthenticator && (
          <Notice role="alert" tone="warning">
            Adding a wallet asks for an authenticator code. Set up two-factor
            authentication under{" "}
            <Link
              className="underline underline-offset-2"
              href="/settings/security"
            >
              Account security
            </Link>{" "}
            first.
          </Notice>
        )}
        {notice && (
          <Notice role="status" tone="info">
            {notice}
          </Notice>
        )}

        {step === "details" && (
          <form
            className="flex flex-col gap-4"
            data-keyboard-safe
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              start().catch(() => undefined);
            }}
          >
            {canResumeCode && (
              <div className="flex flex-col items-start gap-1 rounded-md border border-border p-2 text-xs">
                <span className="text-muted-foreground" id={RESUME_HINT_ID}>
                  {request?.codeSentAt === null
                    ? `A request for ${request.email} is already open.`
                    : `A code was already sent to ${request?.email}.`}
                </span>
                <Button
                  aria-describedby={RESUME_HINT_ID}
                  className="h-8 px-0"
                  disabled={busy}
                  id={RESUME_ID}
                  onClick={() => {
                    clearMessages();
                    if (codeExpired(request)) {
                      showExpiredCode();
                      return;
                    }
                    setStep("code");
                    setFocusId(INPUT.EMAIL_CODE);
                    if (request?.codeSentAt === null) {
                      setNotice(
                        resendsLeft === 0
                          ? "No code was sent for this request, and no more can be sent. Start again to get one."
                          : "No code was sent for this request yet. Choose Send a new code to get one."
                      );
                    }
                  }}
                  size="sm"
                  type="button"
                  variant="link"
                >
                  {resumeLabel}
                </Button>
              </div>
            )}
            <div className="flex flex-col gap-2">
              <Label htmlFor={INPUT.LABEL}>Label</Label>
              <Input
                {...fieldAria(INPUT.LABEL, true)}
                autoComplete="off"
                autoFocus
                disabled={busy}
                id={INPUT.LABEL}
                maxLength={WALLET_LABEL_MAX_LENGTH}
                onChange={(e) => setLabel(e.target.value)}
                placeholder="Treasury"
                value={label}
              />
              <span
                className="text-muted-foreground text-xs"
                id={helpId(INPUT.LABEL)}
              >
                Up to {WALLET_LABEL_MAX_LENGTH} characters, different from your
                other wallets.
              </span>
            </div>
            <div className="flex flex-col gap-2">
              <Label htmlFor={INPUT.EMAIL}>Recovery email</Label>
              <Input
                {...fieldAria(INPUT.EMAIL, true)}
                autoComplete="email"
                disabled={busy}
                id={INPUT.EMAIL}
                inputMode="email"
                onChange={(e) => setEmail(e.target.value)}
                placeholder="treasury@example.com"
                type="email"
                value={email}
              />
              <span
                className="text-muted-foreground text-xs"
                id={helpId(INPUT.EMAIL)}
              >
                Each wallet needs its own email. We send a code there to prove
                it is a real inbox.
              </span>
            </div>
            <Notice tone="warning">
              KeeperHub cannot move funds out of an added wallet yet. Do not
              send funds to it.
            </Notice>
            <DialogFooter>
              {cancelButton}
              <Button disabled={busy} type="submit">
                {busy ? "Sending..." : "Send code"}
              </Button>
            </DialogFooter>
          </form>
        )}

        {step === "code" && (
          <form
            className="flex flex-col gap-4"
            data-keyboard-safe
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              toOwnerStep();
            }}
          >
            <div className="flex flex-col gap-2">
              <Label htmlFor={INPUT.EMAIL_CODE}>
                {emailFailed ? "Code for" : "Code sent to"} {email.trim()}
              </Label>
              <Input
                {...fieldAria(INPUT.EMAIL_CODE, true)}
                autoComplete="one-time-code"
                autoFocus
                disabled={busy}
                id={INPUT.EMAIL_CODE}
                inputMode="numeric"
                onChange={(e) => setEmailCode(onlyDigits(e.target.value))}
                placeholder="123456"
                value={emailCode}
              />
              <span
                className="text-muted-foreground text-xs"
                id={helpId(INPUT.EMAIL_CODE)}
              >
                A code works for {CODE_TTL_MINUTES} minutes.
                {resendsLeft === 0 &&
                  !saysNoMoreCodes &&
                  " No more codes can be sent for this request."}
              </span>
              <Button
                className="h-8 self-start px-0"
                disabled={busy}
                onClick={() => {
                  if (resendsLeft > 0) {
                    resend().catch(() => undefined);
                  } else {
                    startAgain();
                  }
                }}
                size="sm"
                type="button"
                variant="link"
              >
                {resendsLeft > 0 ? "Send a new code" : "Start again"}
              </Button>
            </div>
            <DialogFooter>
              {cancelButton}
              <Button
                disabled={busy}
                onClick={() => {
                  clearMessages();
                  setStep("details");
                }}
                type="button"
                variant="outline"
              >
                Back
              </Button>
              <Button disabled={busy} type="submit">
                Continue
              </Button>
            </DialogFooter>
          </form>
        )}

        {step === "owner" && (
          <form
            className="flex flex-col gap-4"
            data-keyboard-safe
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              confirm().catch(() => undefined);
            }}
          >
            <p className="text-sm">
              Confirm it is you to add{" "}
              <strong>{request?.label ?? label.trim()}</strong> (
              {request?.email ?? email.trim()}) to{" "}
              <strong>{organizationName}</strong>. Every owner of the
              organization is emailed when a wallet is added.
            </p>
            <div className="flex flex-col gap-2">
              <Label htmlFor={INPUT.TOTP}>Authenticator code</Label>
              <Input
                {...fieldAria(INPUT.TOTP, isWallet)}
                autoComplete="one-time-code"
                autoFocus
                disabled={busy}
                id={INPUT.TOTP}
                inputMode="numeric"
                onChange={(e) => setTotp(onlyDigits(e.target.value))}
                placeholder="123456"
                value={totp}
              />
              {isWallet && (
                <span
                  className="text-muted-foreground text-xs"
                  id={helpId(INPUT.TOTP)}
                >
                  Then your wallet asks you to sign a message naming this
                  organization and the new wallet.
                </span>
              )}
            </div>
            <DialogFooter>
              {cancelButton}
              <Button
                disabled={busy}
                onClick={() => {
                  clearMessages();
                  setStep("code");
                }}
                type="button"
                variant="outline"
              >
                Back
              </Button>
              <Button disabled={busy} type="submit">
                {busy && "Adding..."}
                {!busy && (isWallet ? "Sign and add wallet" : "Add wallet")}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
