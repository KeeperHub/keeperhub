"use client";

import { useState } from "react";
import { toast } from "sonner";
import { DualFactorSteps } from "@/components/auth/dual-factor-steps";
import { EmailOtpField } from "@/components/auth/email-otp-field";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { handleGuardError } from "@/lib/client/handle-guard-error";
import type { StepUpFactor } from "@/lib/mfa/step-up-policy";
import {
  type UseDualFactorState,
  useDualFactorState,
} from "@/lib/mfa/use-dual-factor-state";
import {
  type StepUpExtra,
  signStepUpChallenge,
} from "@/lib/wallet/step-up-client";

const RESEND_FAILED = "We could not send a new code. Try again.";

type Phase = "intro" | "codes" | "wallet-codes";

type Answer = {
  code?: string;
  error?: string;
  challenge?: string;
  required?: StepUpFactor[];
};

async function readAnswer(response: Response): Promise<Answer> {
  return (await response
    .clone()
    .json()
    .catch(() => ({}))) as Answer;
}

// Wallets may reject with a plain { message } object rather than an Error.
function reasonOf(failure: unknown): string | undefined {
  const message = (failure as { message?: unknown } | null)?.message;
  return typeof message === "string" && message !== "" ? message : undefined;
}

export type StepUpFlowOptions = {
  /** Posts the action with whatever factors are ready. */
  send: (factors: StepUpExtra) => Promise<Response>;
  isWallet: boolean;
  /** Refusal codes after which trying again cannot help. */
  finalCodes: ReadonlySet<string>;
  /** Shown when the answer is lost: the action may have happened. */
  unconfirmed: string;
  onDone: () => Promise<void>;
  /**
   * The action may or may not have happened ("lost"), the people changed
   * ("final"), or a guard refused ("guard").
   */
  onUnsure: (why: "lost" | "final" | "guard") => Promise<void>;
  /** A guard refusal (e.g. no longer allowed) was shown; close the flow. */
  onGuard: () => void;
};

export type StepUpFlow = {
  phase: Phase;
  busy: boolean;
  error: { message: string; final: boolean } | undefined;
  dual: UseDualFactorState;
  walletFactors: StepUpFactor[];
  walletCodesReady: boolean;
  /** Asks again with no factors: the server emails a fresh code. */
  fetchCode: () => Promise<Response>;
  /** First step: email accounts get codes, wallet accounts sign. */
  begin: () => void;
  submitCodes: () => void;
  submitWalletCodes: () => void;
  resendWalletEmail: () => void;
  back: () => void;
  reset: () => void;
};

/**
 * The step-up every sensitive action asks for, driven against one endpoint:
 * email and authenticator codes, or a wallet signature plus whatever factors
 * the wallet account turned on (codes first, then one signature on a fresh
 * challenge).
 */
export function useStepUpFlow(options: StepUpFlowOptions): StepUpFlow {
  const { send, isWallet, finalCodes, unconfirmed } = options;
  const dual = useDualFactorState();
  const [phase, setPhase] = useState<Phase>("intro");
  const [walletFactors, setWalletFactors] = useState<StepUpFactor[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; final: boolean }>();

  const reset = (): void => {
    setPhase("intro");
    setWalletFactors([]);
    setError(undefined);
    dual.reset();
  };

  const settle = async (response: Response): Promise<void> => {
    if (await handleGuardError(response)) {
      options.onGuard();
      await options.onUnsure("guard");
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
    if (data.code && finalCodes.has(data.code)) {
      setPhase("intro");
      setError({ message: data.error ?? unconfirmed, final: true });
      await options.onUnsure("final");
      return;
    }
    if (response.status >= 500) {
      // It may have gone through before the answer was lost.
      retry(unconfirmed);
      await options.onUnsure("lost");
      return;
    }
    retry(data.error ?? unconfirmed);
  };

  const finish = async (response: Response): Promise<void> => {
    if (response.ok) {
      reset();
      await options.onDone();
    } else {
      await settle(response);
    }
  };

  // Wallet accounts: the first answer names every factor and emails any code,
  // so the codes are collected first and the wallet signs once.
  const startWallet = async (): Promise<void> => {
    const first = await send({});
    const data = await readAnswer(first);
    if (!(first.status === 401 && data.challenge)) {
      await finish(first);
      return;
    }
    const extra = (data.required ?? []).filter((f) => f !== "wallet");
    if (extra.length > 0) {
      setWalletFactors(extra);
      setPhase("wallet-codes");
      return;
    }
    const signature = await signStepUpChallenge(data.challenge);
    await finish(await send({ signature }));
  };

  // The codes go first; the wallet then signs a fresh challenge with them.
  const walletCodes = async (): Promise<void> => {
    const codes = {
      code: dual.totpCode.trim() || undefined,
      emailOtp: dual.emailOtp.trim() || undefined,
    };
    const first = await send(codes);
    const data = await readAnswer(first);
    if (!(first.status === 401 && data.challenge)) {
      await finish(first);
      return;
    }
    const signature = await signStepUpChallenge(data.challenge);
    await finish(await send({ ...codes, signature }));
  };

  // The first answer mints the email code; asking again sends a new one.
  // It carries no codes, so a lost or failed answer cannot hide the action.
  const walletResend = async (): Promise<void> => {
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
    await settle(response);
  };

  const run = async (step: () => Promise<void>): Promise<void> => {
    setBusy(true);
    setError(undefined);
    try {
      await step();
    } catch (failure) {
      // A refused wallet signature has its own reason; a lost connection
      // may have come after the change was made.
      const network = failure instanceof TypeError;
      setError({
        message: (!network && reasonOf(failure)) || unconfirmed,
        final: false,
      });
      if (network) {
        await options.onUnsure("lost");
      }
    } finally {
      setBusy(false);
    }
  };

  const fire = (step: () => Promise<void>) => (): void => {
    run(step).catch(() => undefined);
  };

  return {
    phase,
    busy,
    error,
    dual,
    walletFactors,
    fetchCode: () => send({}),
    walletCodesReady:
      (!walletFactors.includes("totp") || dual.totpCode.trim().length === 6) &&
      (!walletFactors.includes("email") || dual.emailOtp.trim().length === 6),
    begin: fire(isWallet ? startWallet : async () => finish(await send({}))),
    submitCodes: fire(async () =>
      finish(
        await send({
          code: dual.totpCode.trim(),
          emailOtp: dual.emailOtp.trim() || undefined,
        })
      )
    ),
    submitWalletCodes: fire(walletCodes),
    resendWalletEmail: fire(walletResend),
    back: () => {
      setError(undefined);
      setPhase("intro");
    },
    reset,
  };
}

const FOOTER = "flex flex-col-reverse gap-2 sm:flex-row sm:justify-end";

/** The code entry for the codes and wallet-codes phases; nothing otherwise. */
export function StepUpPhases({
  flow,
  context,
  idPrefix,
  submitLabel,
  walletSubmitLabel,
  submitVariant = "destructive",
}: {
  flow: StepUpFlow;
  context: React.ReactNode;
  idPrefix: string;
  submitLabel: string;
  walletSubmitLabel: string;
  submitVariant?: "destructive" | "default";
}): React.ReactElement | null {
  const { dual, busy, walletFactors } = flow;
  if (flow.phase === "codes") {
    return (
      <DualFactorSteps
        busy={busy}
        context={context}
        dual={dual}
        onBack={flow.back}
        onPrefetchEmail={() => dual.prefetchEmail(flow.fetchCode)}
        onResendEmail={() => dual.resendEmail(flow.fetchCode)}
        onSubmit={async () => flow.submitCodes()}
        submitLabel={submitLabel}
        submitVariant={submitVariant}
      />
    );
  }
  if (flow.phase !== "wallet-codes") {
    return null;
  }
  return (
    <div className="grid gap-4" data-keyboard-safe>
      <p className="text-muted-foreground text-sm">
        {context} Enter your codes, then sign with your wallet.
      </p>
      {walletFactors.includes("email") && (
        <div className="flex flex-col gap-2">
          <EmailOtpField
            autoFocus
            id={`${idPrefix}-wallet-email-otp`}
            label="Email code"
            onChange={dual.setEmailOtp}
            value={dual.emailOtp}
          />
          <div className="flex items-center justify-between gap-2">
            <p className="text-muted-foreground text-xs">
              We emailed a 6-digit code to your step-up address. It expires in 5
              minutes.
            </p>
            <Button
              disabled={busy}
              onClick={flow.resendWalletEmail}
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
          <Label htmlFor={`${idPrefix}-wallet-totp`}>Authenticator code</Label>
          <Input
            autoComplete="one-time-code"
            autoFocus={!walletFactors.includes("email")}
            className="text-center font-mono text-lg tracking-[0.3em]"
            id={`${idPrefix}-wallet-totp`}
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
      <div className={FOOTER}>
        <Button disabled={busy} onClick={flow.back} variant="outline">
          Back
        </Button>
        <Button
          disabled={!flow.walletCodesReady || busy}
          onClick={flow.submitWalletCodes}
          variant={submitVariant}
        >
          {busy ? "Working..." : walletSubmitLabel}
        </Button>
      </div>
    </div>
  );
}
