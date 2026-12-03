"use client";

import Link from "next/link";
import { useState } from "react";
import { toast } from "sonner";
import { DualFactorSteps } from "@/components/auth/dual-factor-steps";
import { EmailOtpField } from "@/components/auth/email-otp-field";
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
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Notice } from "@/components/ui/notice";
import { useVisualViewportVars } from "@/hooks/use-visual-viewport-vars";
import { postTransferOwnership } from "@/lib/api-client";
import { isWalletEmail } from "@/lib/auth/wallet-constants";
import { useSession } from "@/lib/auth-client";
import { handleGuardError } from "@/lib/client/handle-guard-error";
import type { StepUpFactor } from "@/lib/mfa/step-up-policy";
import { useDualFactorState } from "@/lib/mfa/use-dual-factor-state";
import { personLabel } from "@/lib/org/person-label";
import {
  type StepUpExtra,
  signStepUpChallenge,
} from "@/lib/wallet/step-up-client";
import type { OrgMember } from "../hooks/use-org-members";

const UNCONFIRMED =
  "We could not confirm the transfer. Check the roles in the list before trying again.";
const RESEND_FAILED = "We could not send a new code. Try again.";

// The people changed, so trying again cannot help.
const FINAL_CODES = new Set([
  "not_member",
  "target_is_self",
  "target_not_found",
  "target_not_admin",
  "target_deactivated",
]);

type Phase = "confirm" | "codes" | "wallet-codes";

type Answer = {
  code?: string;
  error?: string;
  challenge?: string;
  required?: StepUpFactor[];
};

// Typed and stored names compared the way people see them.
const sameName = (a: string, b: string): boolean =>
  a.trim().normalize("NFC") === b.trim().normalize("NFC");

// Wallets may reject with a plain { message } object rather than an Error.
function reasonOf(failure: unknown): string | undefined {
  const message = (failure as { message?: unknown } | null)?.message;
  return typeof message === "string" && message !== "" ? message : undefined;
}

// Keeps the window above the phone keyboard (keyboard-safe-window).
function KeyboardSafeVars(): null {
  useVisualViewportVars();
  return null;
}

async function readAnswer(response: Response): Promise<Answer> {
  return (await response
    .clone()
    .json()
    .catch(() => ({}))) as Answer;
}

/**
 * The owner hands the organization to an admin: type its name, then the
 * step-up every sensitive action asks for (email and authenticator codes, or
 * a wallet signature plus whatever factors the wallet account turned on).
 */
export function TransferOwnershipDialog({
  member,
  organizationId,
  organizationName,
  onOpenChange,
  onTransferred,
}: {
  /** The admin who would become the owner; null keeps the dialog closed. */
  member: OrgMember | null;
  organizationId: string;
  organizationName: string;
  onOpenChange: (next: boolean) => void;
  /** After a transfer, or after any answer that may mean roles changed. */
  onTransferred: (member: OrgMember, succeeded: boolean) => Promise<void>;
}): React.ReactElement {
  const { data: session } = useSession();
  const user = session?.user as
    | { email?: string | null; twoFactorEnabled?: boolean | null }
    | undefined;
  const isWallet = isWalletEmail(user?.email);
  // Email accounts need an authenticator for any owner action.
  const needsTwoFactor = !isWallet && user?.twoFactorEnabled === false;
  const dual = useDualFactorState();
  const [typed, setTyped] = useState("");
  const [phase, setPhase] = useState<Phase>("confirm");
  const [walletFactors, setWalletFactors] = useState<StepUpFactor[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; final: boolean }>();

  const who = member ? personLabel(member.user, "This admin") : "This admin";
  const matches = sameName(typed, organizationName);
  const locked = error?.final === true;

  // Cleared on the way out, so it opens fresh for the next admin.
  const close = (): void => {
    setTyped("");
    setPhase("confirm");
    setWalletFactors([]);
    setError(undefined);
    dual.reset();
    onOpenChange(false);
  };

  const send = (factors: StepUpExtra): Promise<Response> =>
    postTransferOwnership(organizationId, member?.id ?? "", factors);

  const settle = async (response: Response, target: OrgMember) => {
    if (await handleGuardError(response)) {
      close();
      await onTransferred(target, false);
      return;
    }
    const data = await readAnswer(response);
    const retry = (message: string): void =>
      setError({ message, final: false });
    if (data.code === "factors_required") {
      setPhase("codes");
    }
    if (dual.handleResponse(data.code, data.error, retry)) {
      return;
    }
    if (data.code === "email_send_failed") {
      retry(data.error ?? RESEND_FAILED);
      return;
    }
    if (data.code && FINAL_CODES.has(data.code)) {
      setPhase("confirm");
      setError({ message: data.error ?? UNCONFIRMED, final: true });
      await onTransferred(target, false);
      return;
    }
    if (response.status >= 500) {
      // It may have gone through before the answer was lost.
      retry(UNCONFIRMED);
      await onTransferred(target, false);
      return;
    }
    retry(data.error ?? UNCONFIRMED);
  };

  const finish = async (response: Response, target: OrgMember) => {
    if (response.ok) {
      close();
      await onTransferred(target, true);
    } else {
      await settle(response, target);
    }
  };

  // Wallet accounts: the first answer names every factor and emails any code,
  // so the codes are collected first and the wallet signs once.
  const startWallet = async (target: OrgMember): Promise<void> => {
    const first = await send({});
    const data = await readAnswer(first);
    if (!(first.status === 401 && data.challenge)) {
      await finish(first, target);
      return;
    }
    const extra = (data.required ?? []).filter((f) => f !== "wallet");
    if (extra.length > 0) {
      setWalletFactors(extra);
      setPhase("wallet-codes");
      return;
    }
    const signature = await signStepUpChallenge(data.challenge);
    await finish(await send({ signature }), target);
  };

  // The codes go first; the wallet then signs a fresh challenge with them.
  const submitWalletCodes = async (target: OrgMember): Promise<void> => {
    const codes = {
      code: dual.totpCode.trim() || undefined,
      emailOtp: dual.emailOtp.trim() || undefined,
    };
    const first = await send(codes);
    const data = await readAnswer(first);
    if (!(first.status === 401 && data.challenge)) {
      await finish(first, target);
      return;
    }
    const signature = await signStepUpChallenge(data.challenge);
    await finish(await send({ ...codes, signature }), target);
  };

  const run = async (
    step: (target: OrgMember) => Promise<void>
  ): Promise<void> => {
    if (!member) {
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      await step(member);
    } catch (failure) {
      // A refused wallet signature has its own reason; a lost connection
      // may have come after the change was made.
      const network = failure instanceof TypeError;
      setError({
        message: (!network && reasonOf(failure)) || UNCONFIRMED,
        final: false,
      });
      if (network) {
        await onTransferred(member, false);
      }
    } finally {
      setBusy(false);
    }
  };

  const onContinue = (): void => {
    const step = isWallet
      ? startWallet
      : async (target: OrgMember) => finish(await send({}), target);
    run(step).catch(() => undefined);
  };

  const walletCodesReady =
    (!walletFactors.includes("totp") || dual.totpCode.trim().length === 6) &&
    (!walletFactors.includes("email") || dual.emailOtp.trim().length === 6);

  // The first answer mints the email code; asking again sends a new one.
  // It carries no codes, so a lost or failed answer cannot hide a transfer.
  const resendWalletEmail = async (target: OrgMember): Promise<void> => {
    const response = await send({}).catch(() => null);
    const data = response ? await readAnswer(response) : {};
    if (!response || response.status >= 500) {
      const reason = data.code === "email_send_failed" ? data.error : undefined;
      setError({ message: reason ?? RESEND_FAILED, final: false });
      return;
    }
    if (data.code === "signature_required") {
      const extra = (data.required ?? []).filter((f) => f !== "wallet");
      setWalletFactors(extra);
      if (extra.includes("email")) {
        dual.setEmailOtp("");
        toast.success("We emailed you a new code");
      }
      return;
    }
    await settle(response, target);
  };

  const backToConfirm = (): void => {
    setError(undefined);
    setPhase("confirm");
  };

  const context = (
    <>
      Confirm it is you to make <strong>{who}</strong> the Owner of{" "}
      <strong>{organizationName}</strong>.
    </>
  );

  return (
    <AlertDialog
      onOpenChange={(next) => !(next || busy) && close()}
      open={member !== null}
    >
      {/* Long names break; a tall window scrolls on small phones. */}
      <AlertDialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto [overflow-wrap:anywhere]">
        <KeyboardSafeVars />
        <AlertDialogHeader>
          {/* Clear of the close button: a long name runs the title under it. */}
          <AlertDialogTitle className="px-6 sm:pl-0">
            Make {who} the Owner?
          </AlertDialogTitle>
          <AlertDialogDescription>
            {who} takes over {organizationName} and you become an Admin.
          </AlertDialogDescription>
        </AlertDialogHeader>

        {error && (
          <Notice role="alert" tone="danger">
            {error.message}
          </Notice>
        )}

        {phase === "codes" && (
          <DualFactorSteps
            busy={busy}
            context={context}
            dual={dual}
            onBack={backToConfirm}
            onPrefetchEmail={() => dual.prefetchEmail(() => send({}))}
            onResendEmail={() => dual.resendEmail(() => send({}))}
            onSubmit={() =>
              run(async (target) =>
                finish(
                  await send({
                    code: dual.totpCode.trim(),
                    emailOtp: dual.emailOtp.trim() || undefined,
                  }),
                  target
                )
              )
            }
            submitLabel="Transfer ownership"
            submitVariant="destructive"
          />
        )}

        {phase === "wallet-codes" && (
          <div className="grid gap-4" data-keyboard-safe>
            <p className="text-muted-foreground text-sm">
              {context} Enter your codes, then sign with your wallet.
            </p>
            {walletFactors.includes("email") && (
              <div className="flex flex-col gap-2">
                <EmailOtpField
                  autoFocus
                  id="transfer-wallet-email-otp"
                  label="Email code"
                  onChange={dual.setEmailOtp}
                  value={dual.emailOtp}
                />
                <div className="flex items-center justify-between gap-2">
                  <p className="text-muted-foreground text-xs">
                    We emailed a 6-digit code to your step-up address. It
                    expires in 5 minutes.
                  </p>
                  <Button
                    disabled={busy}
                    onClick={() => {
                      run(resendWalletEmail).catch(() => undefined);
                    }}
                    size="sm"
                    variant="ghost"
                  >
                    Resend
                  </Button>
                </div>
              </div>
            )}
            {walletFactors.includes("totp") && (
              <div className="flex flex-col gap-2">
                <Label htmlFor="transfer-wallet-totp">Authenticator code</Label>
                <Input
                  autoComplete="one-time-code"
                  autoFocus={!walletFactors.includes("email")}
                  className="text-center font-mono text-lg tracking-[0.3em]"
                  id="transfer-wallet-totp"
                  inputMode="numeric"
                  maxLength={6}
                  onChange={(event) =>
                    dual.setTotpCode(event.target.value.replace(/\D/g, ""))
                  }
                  placeholder="000000"
                  value={dual.totpCode}
                />
              </div>
            )}
            <AlertDialogFooter>
              <Button disabled={busy} onClick={backToConfirm} variant="outline">
                Back
              </Button>
              <Button
                disabled={!walletCodesReady || busy}
                onClick={() => {
                  run(submitWalletCodes).catch(() => undefined);
                }}
                variant="destructive"
              >
                {busy ? "Working..." : "Sign and transfer"}
              </Button>
            </AlertDialogFooter>
          </div>
        )}

        {phase === "confirm" && (
          <>
            <ul className="flex list-disc flex-col gap-1.5 pl-[18px] text-sm">
              <li>
                You become an <strong className="font-semibold">Admin</strong>.
                You keep workflows, members and the settings admins manage.
              </li>
              <li>
                {who} becomes the{" "}
                <strong className="font-semibold">Owner</strong>: withdrawing
                funds, exporting the wallet key, held payments, billing and
                plans, exporting the audit trail, and deleting the organization
                move to them.
              </li>
              <li>
                Billing receipts keep going to the billing email already on
                file. Failure alerts go to {who} unless people are picked under
                Who gets alerts.
              </li>
              <li>
                An organization has one Owner. You cannot undo this yourself:
                only {who} can hand it back.
              </li>
            </ul>

            <Notice tone="info">
              The organization wallet stays linked to the email it was created
              with. Transferring ownership doesn&apos;t change it; you can check
              that email under{" "}
              <Link
                className="underline underline-offset-2"
                href={`/settings/${encodeURIComponent(organizationId)}/wallets`}
              >
                Wallets
              </Link>
              .
            </Notice>

            {needsTwoFactor && (
              <Notice tone="warning">
                Transferring ownership asks for an authenticator code. Set up
                two-factor authentication under{" "}
                <Link
                  className="underline underline-offset-2"
                  href="/settings/security"
                >
                  Account security
                </Link>{" "}
                first.
              </Notice>
            )}

            <div className="flex flex-col gap-2" data-keyboard-safe>
              <Label htmlFor="transferOwnershipConfirmation">
                Type{" "}
                <span className="font-mono font-semibold">
                  {organizationName}
                </span>{" "}
                to confirm
              </Label>
              <Input
                autoComplete="off"
                disabled={busy || locked || needsTwoFactor}
                id="transferOwnershipConfirmation"
                onChange={(e) => setTyped(e.target.value)}
                placeholder={organizationName}
                value={typed}
              />
              <span className="text-muted-foreground text-xs">
                {isWallet
                  ? "Next, confirm it is you: enter any codes you turned on, then sign with your wallet."
                  : "Next, confirm it is you with an emailed code and your authenticator code."}{" "}
                When it is done, we email you and {who}.
              </span>
            </div>

            <AlertDialogFooter>
              <AlertDialogCancel disabled={busy}>
                {locked ? "Close" : "Cancel"}
              </AlertDialogCancel>
              <Button
                disabled={!matches || busy || locked || needsTwoFactor}
                onClick={onContinue}
                variant="destructive"
              >
                {busy ? "Working..." : "Continue"}
              </Button>
            </AlertDialogFooter>
          </>
        )}
      </AlertDialogContent>
    </AlertDialog>
  );
}
