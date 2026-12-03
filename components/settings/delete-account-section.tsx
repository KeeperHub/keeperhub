"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { toast } from "sonner";
import { DualFactorSteps } from "@/components/auth/dual-factor-steps";
import { useOverlay } from "@/components/overlays/overlay-provider";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Notice } from "@/components/ui/notice";
import { authClient, useSession } from "@/lib/auth-client";
import { useDualFactorState } from "@/lib/mfa/use-dual-factor-state";
import type { OwnedOrg } from "@/lib/org/owned-orgs";
import { transferOwnershipHref } from "./hub/nav";

type Refusal = {
  error?: string;
  code?: string;
  organizations?: OwnedOrg[];
};

// An Owner whose organization has other members must hand it over first.
const ownerRefusal = (data: Refusal): Refusal | undefined =>
  data.code === "owner_must_transfer" ? data : undefined;

export function DeactivateAccountSection(): React.ReactElement {
  const router = useRouter();
  const { closeAll: closeOverlays } = useOverlay();
  const session = useSession();
  const sessionUser = session.data?.user as
    | { twoFactorEnabled?: boolean | null }
    | undefined;
  const mfaEnrolled = sessionUser?.twoFactorEnabled === true;
  const [confirmation, setConfirmation] = useState("");
  const [phase, setPhase] = useState<"confirmation" | "codes">("confirmation");
  const dual = useDualFactorState();
  const [loading, setLoading] = useState(false);
  const [open, setOpen] = useState(false);
  const [blocked, setBlocked] = useState<Refusal>();

  const emptyCodesFetch = (): Promise<Response> =>
    fetch("/api/user/delete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ confirmation }),
    });

  const resetAll = (): void => {
    setConfirmation("");
    setPhase("confirmation");
    setBlocked(undefined);
    dual.reset();
  };

  // The first call checks the Owner rule and emails the code, so a refused
  // deactivation never reaches the codes.
  const startCodes = async (): Promise<void> => {
    setLoading(true);
    let refused: Refusal | undefined;
    let failed: string | undefined;
    try {
      await dual.prefetchEmail(async () => {
        // Stays set only if the call never answers.
        failed = "We could not reach KeeperHub. Try again.";
        const response = await emptyCodesFetch();
        const data = (await response
          .clone()
          .json()
          .catch(() => ({}))) as Refusal;
        refused = ownerRefusal(data);
        // A 401 asks for the codes; any other error stays on this step.
        failed =
          response.ok || response.status === 401
            ? undefined
            : (data.error ?? "We could not start. Try again.");
        return response;
      });
    } finally {
      setLoading(false);
    }
    if (refused) {
      setBlocked(refused);
      dual.reset();
      return;
    }
    if (failed) {
      toast.error(failed);
      dual.reset();
      return;
    }
    setPhase("codes");
  };

  const handleDeactivate = async (): Promise<void> => {
    setLoading(true);
    try {
      const response = await fetch("/api/user/delete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          confirmation,
          code: dual.totpCode.trim(),
          emailOtp: dual.emailOtp.trim() || undefined,
        }),
      });

      const data = (await response.json()) as Refusal;

      if (!response.ok) {
        const refused = ownerRefusal(data);
        if (refused) {
          setBlocked(refused);
          setPhase("confirmation");
          dual.reset();
          return;
        }
        if (
          dual.handleResponse(data.code, data.error, (msg) => toast.error(msg))
        ) {
          return;
        }
        throw new Error(data.error ?? "Failed to deactivate account");
      }

      await authClient.signOut();
      toast.success("Account deactivated successfully");
      setOpen(false);
      closeOverlays();
      router.push("/");
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Failed to deactivate account"
      );
    } finally {
      setLoading(false);
    }
  };

  const blockedLead =
    blocked?.organizations?.length === 1
      ? "You own an organization that has other members."
      : "You own organizations that have other members.";

  return (
    // In the settings hub's narrow column this already sits in a card of its
    // own, so the second frame and its inset go.
    <Card className="border-destructive/50 py-0 shadow-none @max-xl/settings:border-0 @max-xl/settings:bg-transparent">
      <CardContent className="p-4 @max-xl/settings:p-0">
        <div className="space-y-4">
          <div>
            <h3 className="font-medium text-destructive">Deactivate Account</h3>
            <p className="mt-1 text-muted-foreground text-sm">
              Deactivate your account. You will be signed out and unable to sign
              in until the account is reactivated.
            </p>
          </div>

          <AlertDialog
            onOpenChange={(next) => {
              setOpen(next);
              if (!next) {
                resetAll();
              }
            }}
            open={open}
          >
            <AlertDialogTrigger asChild>
              <Button className="@max-xl/settings:w-full" variant="destructive">
                Deactivate Account
              </Button>
            </AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>Deactivate your account?</AlertDialogTitle>
                <AlertDialogDescription>
                  {blocked
                    ? blockedLead
                    : "Your account will be deactivated and you will be signed out. Your data will be preserved, but you will not be able to sign in until the account is reactivated by an administrator. Withdraw any funds from the wallets of organizations you own first: nobody can withdraw them after."}
                </AlertDialogDescription>
              </AlertDialogHeader>

              {phase === "confirmation" && (
                <>
                  {blocked && (
                    <Notice role="alert" tone="danger">
                      {blocked.error}
                      {blocked.organizations?.map((org) => (
                        <span className="mt-1 block" key={org.id}>
                          <Link
                            className="underline underline-offset-2"
                            href={transferOwnershipHref(org.id)}
                            onClick={() => {
                              setOpen(false);
                              closeOverlays();
                            }}
                          >
                            Transfer ownership of {org.name}
                          </Link>
                        </span>
                      ))}
                    </Notice>
                  )}
                  {blocked ? (
                    <AlertDialogFooter>
                      <AlertDialogCancel onClick={resetAll}>
                        Close
                      </AlertDialogCancel>
                    </AlertDialogFooter>
                  ) : (
                    <>
                      <div className="space-y-4 py-4">
                        <div className="space-y-2">
                          <Label htmlFor="deactivateConfirmation">
                            Type{" "}
                            <span className="font-mono font-semibold">
                              DEACTIVATE
                            </span>{" "}
                            to confirm
                          </Label>
                          <Input
                            autoComplete="off"
                            id="deactivateConfirmation"
                            onChange={(e) => setConfirmation(e.target.value)}
                            placeholder="DEACTIVATE"
                            value={confirmation}
                          />
                        </div>
                      </div>
                      <AlertDialogFooter>
                        <AlertDialogCancel onClick={resetAll}>
                          Cancel
                        </AlertDialogCancel>
                        <Button
                          disabled={
                            confirmation !== "DEACTIVATE" ||
                            !mfaEnrolled ||
                            loading
                          }
                          onClick={() => {
                            startCodes().catch(() => undefined);
                          }}
                          variant="destructive"
                        >
                          {loading ? "Working..." : "Continue"}
                        </Button>
                      </AlertDialogFooter>
                    </>
                  )}
                </>
              )}

              {phase === "codes" && (
                <div className="py-4">
                  <DualFactorSteps
                    busy={loading}
                    dual={dual}
                    onBack={() => {
                      setOpen(false);
                      resetAll();
                    }}
                    onPrefetchEmail={() => dual.prefetchEmail(emptyCodesFetch)}
                    onResendEmail={() => dual.resendEmail(emptyCodesFetch)}
                    onSubmit={handleDeactivate}
                    submitLabel="Deactivate account"
                    submitVariant="destructive"
                  />
                </div>
              )}
            </AlertDialogContent>
          </AlertDialog>
        </div>
      </CardContent>
    </Card>
  );
}
