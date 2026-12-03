"use client";

import Link from "next/link";
import { useState } from "react";
import { DualFactorSteps } from "@/components/auth/dual-factor-steps";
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
import { loginIdentifier } from "@/lib/auth/login-identifier";
import { isWalletEmail } from "@/lib/auth/wallet-constants";
import { useSession } from "@/lib/auth-client";
import { handleGuardError } from "@/lib/client/handle-guard-error";
import { useDualFactorState } from "@/lib/mfa/use-dual-factor-state";
import { runWalletStepUp } from "@/lib/wallet/step-up-client";
import {
  type OrgMember,
  postTransferOwnership,
  type StepUpFields,
} from "../hooks/use-org-members";

const RETRY =
  "Could not transfer ownership. Nothing changed. Check your connection and try again.";

// The transfer's own refusals: the people changed, so a retry cannot help.
const FINAL_STATUSES = new Set([400, 403, 404]);

/**
 * The owner hands the organization to an admin: type its name, then the
 * step-up every sensitive action asks for (email and authenticator codes, or
 * a wallet signature).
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
  /** After a transfer, or one refused because the people changed. */
  onTransferred: (member: OrgMember, succeeded: boolean) => Promise<void>;
}): React.ReactElement {
  const { data: session } = useSession();
  const isWallet = isWalletEmail(session?.user?.email);
  const dual = useDualFactorState();
  const [typed, setTyped] = useState("");
  const [phase, setPhase] = useState<"confirm" | "codes">("confirm");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; final: boolean }>();

  const who =
    member?.user.name ||
    (member ? loginIdentifier(member.user.email).shown : "This admin");
  const matches = typed.trim() === organizationName;
  const locked = error?.final === true;

  // Cleared on the way out, so it opens fresh for the next admin.
  const close = (): void => {
    setTyped("");
    setPhase("confirm");
    setError(undefined);
    dual.reset();
    onOpenChange(false);
  };

  const send = (factors: StepUpFields): Promise<Response> =>
    postTransferOwnership(organizationId, member?.id ?? "", factors);

  const settle = async (response: Response, target: OrgMember) => {
    if (await handleGuardError(response)) {
      close();
      return;
    }
    const data = (await response.json().catch(() => ({}))) as {
      code?: string;
      error?: string;
    };
    const retry = (message: string): void =>
      setError({ message, final: false });
    // The server emailed a code: on to the codes.
    if (data.code === "factors_required") {
      setPhase("codes");
    }
    if (dual.handleResponse(data.code, data.error, retry)) {
      return;
    }
    if (!data.code && FINAL_STATUSES.has(response.status)) {
      setPhase("confirm");
      setError({ message: data.error ?? RETRY, final: true });
      await onTransferred(target, false);
      return;
    }
    retry(data.error ?? RETRY);
  };

  const attempt = async (factors: StepUpFields = {}): Promise<void> => {
    if (!member) {
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      // A wallet account signs a fresh challenge, with any codes it also uses.
      const response = isWallet
        ? await runWalletStepUp((extra) => send({ ...factors, ...extra }))
        : await send(factors);
      if (response.ok) {
        close();
        await onTransferred(member, true);
      } else {
        await settle(response, member);
      }
    } catch (failure) {
      // A refused wallet signature lands here, with its own reason.
      setError({
        message: failure instanceof Error ? failure.message : RETRY,
        final: false,
      });
    } finally {
      setBusy(false);
    }
  };

  const confirmLabel = isWallet ? "Sign and transfer" : "Continue";

  return (
    <AlertDialog
      onOpenChange={(next) => !(next || busy) && close()}
      open={member !== null}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          {/* Clear of the close button: a long name runs the title under it. */}
          <AlertDialogTitle className="px-6 sm:pl-0">
            Make {who} the owner?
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

        {phase === "codes" ? (
          <DualFactorSteps
            busy={busy}
            context={
              <>
                Confirm it is you to make <strong>{who}</strong> the owner of{" "}
                <strong>{organizationName}</strong>.
              </>
            }
            dual={dual}
            onBack={() => {
              setError(undefined);
              setPhase("confirm");
            }}
            onPrefetchEmail={() => dual.prefetchEmail(() => send({}))}
            onResendEmail={() => dual.resendEmail(() => send({}))}
            onSubmit={() =>
              attempt({
                code: dual.totpCode.trim(),
                emailOtp: dual.emailOtp.trim() || undefined,
              })
            }
            submitLabel="Transfer ownership"
            submitVariant="destructive"
          />
        ) : (
          <>
            <ul className="flex list-disc flex-col gap-1.5 pl-[18px] text-sm">
              <li>
                You become an <strong className="font-semibold">Admin</strong>.
                You keep access to workflows, wallets and members.
              </li>
              <li>
                {who} becomes the{" "}
                <strong className="font-semibold">Owner</strong>: they manage
                billing and plans, and can delete the organization.
              </li>
              <li>
                An organization has one owner. Only {who} can hand it on again.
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

            <div className="flex flex-col gap-2">
              <Label htmlFor="transferOwnershipConfirmation">
                Type{" "}
                <span className="break-all font-mono font-semibold">
                  {organizationName}
                </span>{" "}
                to confirm
              </Label>
              <Input
                autoComplete="off"
                disabled={busy || locked}
                id="transferOwnershipConfirmation"
                onChange={(e) => setTyped(e.target.value)}
                placeholder={organizationName}
                value={typed}
              />
              <span className="text-muted-foreground text-xs">
                {isWallet
                  ? "Next, sign with your wallet to confirm it is you."
                  : "Next, confirm it is you with an emailed code and your authenticator code."}{" "}
                We will email you both once it is done.
              </span>
            </div>

            <AlertDialogFooter>
              <AlertDialogCancel disabled={busy}>
                {locked ? "Close" : "Cancel"}
              </AlertDialogCancel>
              <Button
                disabled={!matches || busy || locked}
                onClick={() => {
                  attempt().catch(() => undefined);
                }}
                variant="destructive"
              >
                {busy ? "Working..." : confirmLabel}
              </Button>
            </AlertDialogFooter>
          </>
        )}
      </AlertDialogContent>
    </AlertDialog>
  );
}
