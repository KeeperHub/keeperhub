"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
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
import { truncateAddress } from "@/lib/address-utils";
import { STEP_UP_CODE } from "@/lib/mfa/step-up-policy";
import {
  checkWorkflowWallet,
  saveWorkflowWallet,
  type WalletChoice,
  walletName,
} from "@/lib/wallet/wallet-api";

const CODE_INPUT = "workflowWalletCode";
const ERROR_ID = "workflowWalletError";
const UNCHANGED =
  "There is nothing to save. The wallets on the page are being read again.";
const SIX_DIGITS = /^\d{6}$/;
const NON_DIGITS = /\D/g;

// Refusals about the code itself; any other means the change cannot be saved.
const CODE_ERRORS: ReadonlySet<string> = new Set([
  STEP_UP_CODE.MFA_CODE_INVALID,
  STEP_UP_CODE.FACTORS_REQUIRED,
  STEP_UP_CODE.SIGNATURE_REQUIRED,
  STEP_UP_CODE.WALLET_SIGNATURE_INVALID,
  STEP_UP_CODE.RATE_LIMITED,
]);

export type WorkflowWalletPair = {
  walletId: string;
  fallbackWalletId: string | null;
};

type Refusal = { message: string; code: string | null };

function addressOf(wallets: WalletChoice[], id: string | null): string | null {
  const address = wallets.find((wallet) => wallet.id === id)?.address;
  return address ? truncateAddress(address) : null;
}

function Change({
  label,
  wallets,
  from,
  to,
}: {
  label: string;
  wallets: WalletChoice[];
  from: string | null;
  to: string | null;
}): React.ReactElement {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words">
        {from === to ? (
          `${walletName(wallets, to)} (unchanged)`
        ) : (
          <>
            {walletName(wallets, from)}
            <span className="text-muted-foreground"> to </span>
            <strong>{walletName(wallets, to)}</strong>
          </>
        )}
      </dd>
    </>
  );
}

/** What the change does from the next run. */
function summary(
  wallets: WalletChoice[],
  next: WorkflowWalletPair
): React.ReactNode {
  const wallet = walletName(wallets, next.walletId);
  if (next.fallbackWalletId === null) {
    return (
      <>
        From its next run, its EVM signing steps use <strong>{wallet}</strong>,
        and no other wallet sends when it is short.
      </>
    );
  }
  const fallback = walletName(wallets, next.fallbackWalletId);
  const address = addressOf(wallets, next.fallbackWalletId);
  return (
    <>
      From its next run, its EVM signing steps use <strong>{wallet}</strong>.
      When it is short of the native coin for a send&apos;s value and gas, or of
      the token a Transfer ERC20 Token step sends, <strong>{fallback}</strong>
      {address && <span className="font-mono"> {address}</span>} sends instead
      and spends its own funds, for the rest of that run on that chain. It needs
      the same roles, allowances and allowlists.
    </>
  );
}

function titleOf(
  current: WorkflowWalletPair,
  next: WorkflowWalletPair,
  workflowName: string
): string {
  if (current.walletId !== next.walletId) {
    return `Change the wallet of ${workflowName}?`;
  }
  if (next.fallbackWalletId === null) {
    return `Remove the fallback of ${workflowName}?`;
  }
  return current.fallbackWalletId === null
    ? `Set a fallback for ${workflowName}?`
    : `Change the fallback of ${workflowName}?`;
}

/** Confirms a workflow's wallet change with an authenticator code. */
export function WorkflowWalletDialog({
  workflowId,
  workflowName,
  wallets,
  current,
  next,
  onCancel,
  onSaved,
  onRefused,
}: {
  workflowId: string;
  /** Null for a workflow with no name. */
  workflowName: string | null;
  wallets: WalletChoice[];
  current: WorkflowWalletPair;
  next: WorkflowWalletPair;
  onCancel: () => void;
  onSaved: (saved: WorkflowWalletPair) => void;
  /** The server refused the change itself, so what the screen offers may be stale. */
  onRefused?: () => void;
}): React.ReactElement {
  const name = workflowName ?? "this workflow";
  const nameFirst = workflowName ?? "This workflow";
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(true);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<Refusal | null>(null);
  // A refusal of the change itself: no code can get it saved.
  const [blocked, setBlocked] = useState(false);
  // The workflow already uses these wallets: not an error, nothing to do.
  const [unchanged, setUnchanged] = useState(false);
  const codeInput = useRef<HTMLInputElement>(null);
  const refusedRef = useRef(onRefused);
  refusedRef.current = onRefused;

  const refuse = (refusal: Refusal): void => {
    setError(refusal);
    if (refusal.code !== null && !CODE_ERRORS.has(refusal.code)) {
      setBlocked(true);
      if (refusal.code !== STEP_UP_CODE.MFA_NOT_ENROLLED) {
        refusedRef.current?.();
      }
    }
  };
  const refuseRef = useRef(refuse);
  refuseRef.current = refuse;

  // Rules, the Safe notice and a missing authenticator are known before the code.
  const { walletId, fallbackWalletId } = next;
  useEffect(() => {
    let live = true;
    checkWorkflowWallet(workflowId, { walletId, fallbackWalletId })
      .then((result) => {
        if (!live) {
          return;
        }
        if (result.ok && !result.data.changed) {
          // Nothing would change, so the screen behind is likely stale.
          setBlocked(true);
          setUnchanged(true);
          refusedRef.current?.();
        } else if (result.ok) {
          setNotice(result.data.notice ?? null);
        } else if (result.error.code !== null) {
          refuseRef.current({
            message: result.error.message,
            code: result.error.code,
          });
        }
      })
      .catch(() => undefined)
      .finally(() => {
        if (live) {
          setChecking(false);
        }
      });
    return () => {
      live = false;
    };
  }, [workflowId, walletId, fallbackWalletId]);

  // The input is disabled while saving, so focus goes back to it after a refusal.
  useEffect(() => {
    if (!busy && error && !blocked) {
      codeInput.current?.focus();
    }
  }, [busy, error, blocked]);

  const save = async (): Promise<void> => {
    if (!SIX_DIGITS.test(code)) {
      setError({
        message: "Enter the 6-digit code from your authenticator app.",
        code: null,
      });
      return;
    }
    setBusy(true);
    setError(null);
    const result = await saveWorkflowWallet(workflowId, { ...next, code });
    setBusy(false);
    if (!result.ok) {
      if (result.error.code === STEP_UP_CODE.MFA_CODE_INVALID) {
        setCode("");
      }
      refuse({ message: result.error.message, code: result.error.code });
      return;
    }
    toast.success(`${nameFirst} saved.`);
    // A check that failed showed no notice, so the save's own is shown here.
    if (result.data.notice && result.data.notice !== notice) {
      toast.info(result.data.notice);
    }
    onSaved({
      walletId: result.data.walletId,
      fallbackWalletId: result.data.fallbackWalletId,
    });
  };

  return (
    <Dialog
      onOpenChange={(open) => {
        if (!(open || busy)) {
          onCancel();
        }
      }}
      open
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="break-words">
            {unchanged
              ? `${nameFirst} already uses these wallets`
              : titleOf(current, next, name)}
          </DialogTitle>
          <DialogDescription>
            {unchanged ? UNCHANGED : summary(wallets, next)}
          </DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-4"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            save().catch(() => undefined);
          }}
        >
          {!unchanged && (
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm">
              <Change
                from={current.walletId}
                label="Wallet"
                to={next.walletId}
                wallets={wallets}
              />
              <Change
                from={current.fallbackWalletId}
                label="Fallback"
                to={next.fallbackWalletId}
                wallets={wallets}
              />
            </dl>
          )}
          {notice && (
            <Notice role="status" tone="warning">
              {notice}
            </Notice>
          )}
          {!blocked && (
            <div className="flex flex-col gap-2">
              <Label htmlFor={CODE_INPUT}>Authenticator code</Label>
              <Input
                aria-describedby={error ? ERROR_ID : undefined}
                aria-invalid={error !== null}
                autoComplete="one-time-code"
                autoFocus
                disabled={busy}
                id={CODE_INPUT}
                inputMode="numeric"
                onChange={(event) =>
                  setCode(
                    event.target.value.replace(NON_DIGITS, "").slice(0, 6)
                  )
                }
                placeholder="123456"
                ref={codeInput}
                value={code}
              />
              <span className="text-muted-foreground text-xs">
                Signed in with a wallet? You also sign a message naming this
                change. The change is recorded in the audit log.
              </span>
            </div>
          )}
          {error && (
            <Notice role="alert" tone="danger">
              <span id={ERROR_ID}>
                {error.message}
                {error.code === STEP_UP_CODE.MFA_NOT_ENROLLED && (
                  <>
                    {" "}
                    <Link className="underline" href="/settings/security">
                      Set up an authenticator app
                    </Link>
                  </>
                )}
              </span>
            </Notice>
          )}
          <DialogFooter>
            <Button
              disabled={busy}
              onClick={onCancel}
              type="button"
              variant="outline"
            >
              {blocked ? "Close" : "Cancel"}
            </Button>
            {!blocked && (
              <Button disabled={busy || checking} type="submit">
                {busy ? "Saving..." : "Save"}
              </Button>
            )}
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
