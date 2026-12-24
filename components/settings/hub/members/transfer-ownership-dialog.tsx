"use client";

import Link from "next/link";
import { useState } from "react";
import { StepUpPhases, useStepUpFlow } from "@/components/auth/step-up-flow";
import { EmailText } from "@/components/failure-alerts/email-text";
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
import {
  type PendingOwnershipTransfer,
  postTransferOwnership,
} from "@/lib/api-client";
import { isWalletEmail } from "@/lib/auth/wallet-constants";
import { useSession } from "@/lib/auth-client";
import { isBillingEnabled } from "@/lib/billing/feature-flag";
import { personLabel } from "@/lib/org/person-label";
import type { OrgMember } from "../hooks/use-org-members";

const UNCONFIRMED =
  "We could not confirm the request was sent. Check the Users list before trying again.";

// The people changed, so trying again cannot help.
const FINAL_CODES = new Set([
  "request_replaced",
  "target_unreachable",
  "not_member",
  "target_is_self",
  "target_not_found",
  "target_not_admin",
  "target_deactivated",
]);

// Typed and stored names compared the way people see them.
const sameName = (a: string, b: string): boolean =>
  a.trim().normalize("NFC") === b.trim().normalize("NFC");

// Keeps the window above the phone keyboard (keyboard-safe-window).
function KeyboardSafeVars(): null {
  useVisualViewportVars();
  return null;
}

/**
 * The owner asks an admin to become the owner: type its name, then the
 * step-up every sensitive action asks for. Nothing changes until the admin
 * accepts from the emailed link.
 */
export function TransferOwnershipDialog({
  member,
  organizationId,
  organizationName,
  onOpenChange,
  onRequested,
  openRequest,
}: {
  /** The admin who would become the owner; null keeps the dialog closed. */
  member: OrgMember | null;
  organizationId: string;
  organizationName: string;
  onOpenChange: (next: boolean) => void;
  /** After the request is sent, or after any answer that may mean it was. */
  onRequested: (member: OrgMember, sent: boolean) => Promise<void>;
  /** The open request this one would replace, if any. */
  openRequest?: PendingOwnershipTransfer | null;
}): React.ReactElement {
  const { data: session } = useSession();
  const user = session?.user as
    | { email?: string | null; twoFactorEnabled?: boolean | null }
    | undefined;
  const isWallet = isWalletEmail(user?.email);
  const billingEnabled = isBillingEnabled();
  // Email accounts need an authenticator for any owner action.
  const needsTwoFactor = !isWallet && user?.twoFactorEnabled === false;
  const [typed, setTyped] = useState("");

  const flow = useStepUpFlow({
    send: async (factors) => {
      const response = await postTransferOwnership(
        organizationId,
        member?.id ?? "",
        factors
      );
      // Codes passed but the request email failed: any earlier request it
      // replaced is gone too, so the list behind is re-read.
      const codesPassed = Boolean(factors.code || factors.signature);
      if (response.status === 503 && codesPassed && member) {
        onRequested(member, false).catch(() => undefined);
      }
      return response;
    },
    isWallet,
    finalCodes: FINAL_CODES,
    unconfirmed: UNCONFIRMED,
    onDone: async () => {
      if (member) {
        close();
        await onRequested(member, true);
      }
    },
    onUnsure: async () => {
      if (member) {
        await onRequested(member, false);
      }
    },
    onGuard: () => close(),
  });

  const who = member ? personLabel(member.user, "This admin") : "This admin";
  // The address the link goes to, so a wrong pick shows before sending.
  const address =
    member?.user.email && !isWalletEmail(member.user.email)
      ? member.user.email
      : null;
  const replaces = member ? openRequest : null;
  const matches = sameName(typed, organizationName);
  const locked = flow.error?.final === true;
  const { busy } = flow;

  // Cleared on the way out, so it opens fresh for the next admin.
  function close(): void {
    setTyped("");
    flow.reset();
    onOpenChange(false);
  }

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
            Ask {who} to become the Owner?
          </AlertDialogTitle>
          <AlertDialogDescription>
            We email them
            {address && (
              <>
                {" "}
                at <EmailText email={address} />
              </>
            )}{" "}
            to accept. Nothing changes until they do.
          </AlertDialogDescription>
        </AlertDialogHeader>

        {flow.error && (
          <Notice role="alert" tone="danger">
            {flow.error.message}
          </Notice>
        )}

        <StepUpPhases
          context={
            <>
              Confirm it is you to ask <strong>{who}</strong> to become the
              Owner of <strong>{organizationName}</strong>.
            </>
          }
          flow={flow}
          idPrefix="transfer"
          submitLabel="Send request"
          walletSubmitLabel="Sign and send"
        />

        {flow.phase === "intro" && (
          <>
            {replaces && (
              <Notice tone="warning">
                {replaces.memberId === member?.id
                  ? "You already asked them. Sending again replaces that request and its link. To email the same request again, use Resend email instead."
                  : `This replaces your request to ${replaces.name}. Their link stops working.`}
              </Notice>
            )}
            <ul className="flex list-disc flex-col gap-1.5 pl-5 text-sm">
              <li>
                When they accept, you become an{" "}
                <strong className="font-semibold">Admin</strong>. You can still
                manage workflows, members and every setting not listed below.
                API keys you created then act as an Admin, so owner-only calls
                such as held payments fail with them. Only the new Owner can
                make you the Owner again.
              </li>
              <li>
                They become the <strong className="font-semibold">Owner</strong>
                : withdrawing funds, exporting the wallet key, held payments,
                billing and plans, requiring two-factor for all members,
                exporting the audit trail, and deleting the organization move to
                them.
              </li>
              <li>
                Billing receipts move to them if the billing email is still
                yours; one set to a separate address stays. The organization
                wallet&apos;s email moves to their verified email, if they have
                one. Failure alerts go to them unless people are picked under
                Settings &gt; Organization &gt; Alerts &gt; Who gets alerts.
              </li>
              <li>
                If you get the execution digest (the scheduled email summary of
                runs) and they do not, and they have a verified email, they
                choose whether to get it instead of you. Whatever they choose,
                you stop getting it, and can subscribe again later. If they are
                not asked, you keep getting it.
              </li>
              <li>
                They have 7 days to accept. Until then you can resend the email
                or cancel the request. If it expires, nothing changes; send a
                new one.
              </li>
            </ul>

            {billingEnabled && (
              <Notice tone="danger">
                <strong className="font-semibold">
                  Your saved card stays with the organization.
                </strong>{" "}
                Billing belongs to the organization, not to you, so the new
                Owner can charge any card saved under Billing for plan changes,
                renewals and overage. Once they accept, you can no longer change
                it. If you do not want that, before you send this request,
                replace it under{" "}
                <Link
                  className="underline underline-offset-2"
                  href={`/settings/${encodeURIComponent(organizationId)}/billing`}
                >
                  Billing &gt; Manage Billing
                </Link>{" "}
                with a card the organization should keep paying with, or cancel
                the plan.
              </Notice>
            )}

            <Notice tone="info">
              KeeperHub does not use the organization wallet&apos;s email to
              sign in or to approve key exports. If the wallet&apos;s private
              key was exported before, whoever has that copy can still use it.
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
                  : "Next, confirm it is you with an emailed code and your authenticator code."}
              </span>
            </div>

            <AlertDialogFooter>
              <AlertDialogCancel disabled={busy}>
                {locked ? "Close" : "Cancel"}
              </AlertDialogCancel>
              <Button
                disabled={!matches || busy || locked || needsTwoFactor}
                onClick={flow.begin}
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
