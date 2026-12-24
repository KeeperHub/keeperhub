"use client";

import { Turnstile, type TurnstileInstance } from "@marsidev/react-turnstile";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { useAuthPrompt } from "@/components/auth/provider";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Spinner } from "@/components/ui/spinner";
import { verifySignupEmail } from "@/lib/auth/verify-signup-email";
import { isWalletEmail } from "@/lib/auth/wallet-constants";
import {
  authClient,
  signIn,
  signOut,
  signUp,
  useSession,
} from "@/lib/auth-client";
import { refetchOrganizations } from "@/lib/refetch-organizations";
import { refetchSidebar } from "@/lib/refetch-sidebar";
import {
  acceptWalletInvite,
  WalletInviteRefused,
} from "@/lib/wallet/invite-accept-client";

type InvitationData = {
  id: string;
  email: string;
  role: string;
  status: string;
  expiresAt: string;
  organizationName: string;
  inviterName: string;
};

type InvitationError = {
  error: string;
  expired?: boolean;
  alreadyAccepted?: boolean;
  rejected?: boolean;
  canceled?: boolean;
  unavailable?: boolean;
  invitation?: {
    email: string;
    organizationName: string;
  };
};

type PageState =
  | "loading"
  | "error"
  | "not-found"
  | "logged-in-match"
  | "logged-in-mismatch"
  | "logged-out";

function getErrorTitle(inviteError: InvitationError): string {
  if (inviteError.expired) {
    return "Invitation Expired";
  }
  if (inviteError.alreadyAccepted) {
    return "Already Accepted";
  }
  if (inviteError.rejected) {
    return "Invitation Rejected";
  }
  if (inviteError.canceled) {
    return "Invitation Cancelled";
  }
  if (inviteError.unavailable) {
    return "Invitation Unavailable";
  }
  return "Invalid Invitation";
}

function ErrorState({ inviteError }: { inviteError: InvitationError }) {
  return (
    <div className="flex min-h-screen items-center justify-center p-4">
      <div className="w-full max-w-md space-y-6 rounded-lg border bg-card p-8 text-center">
        <div className="mx-auto flex size-12 items-center justify-center rounded-full bg-destructive/10">
          <svg
            aria-hidden="true"
            className="size-6 text-destructive"
            fill="none"
            role="img"
            stroke="currentColor"
            viewBox="0 0 24 24"
          >
            <title>Error icon</title>
            <path
              d="M6 18L18 6M6 6l12 12"
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
            />
          </svg>
        </div>

        <div className="space-y-2">
          <h1 className="font-semibold text-xl">
            {getErrorTitle(inviteError)}
          </h1>
          <p className="text-muted-foreground text-sm">{inviteError.error}</p>
        </div>

        {inviteError.invitation && (
          <p className="text-muted-foreground text-sm">
            Organization: {inviteError.invitation.organizationName}
          </p>
        )}

        <Button asChild variant="outline">
          <Link href="/">Go to KeeperHub</Link>
        </Button>
      </div>
    </div>
  );
}

function NotFoundState() {
  return (
    <div className="flex min-h-screen items-center justify-center p-4">
      <div className="w-full max-w-md space-y-6 rounded-lg border bg-card p-8 text-center">
        <h1 className="font-semibold text-xl">Invitation Not Found</h1>
        <p className="text-muted-foreground text-sm">
          This invitation link is invalid or has been removed.
        </p>
      </div>
    </div>
  );
}

function LoadingState() {
  return (
    <div className="flex min-h-screen items-center justify-center">
      <Spinner className="size-8" />
    </div>
  );
}

async function trySignUp(
  email: string,
  password: string,
  captchaToken?: string
) {
  const response = await signUp.email({
    email,
    password,
    name: email.split("@")[0],
    ...(captchaToken && {
      fetchOptions: {
        headers: { "x-captcha-response": captchaToken },
      },
    }),
  });

  if (!response.error) {
    return { success: true, userExists: false };
  }

  const errorMessage = response.error.message?.toLowerCase() || "";
  const userExists =
    errorMessage.includes("already exists") ||
    errorMessage.includes("user with this email");

  if (userExists) {
    return { success: false, userExists: true };
  }

  return {
    success: false,
    userExists: false,
    error: response.error.message || "Failed to create account",
  };
}

async function trySignIn(email: string, password: string) {
  const response = await signIn.email({ email, password });

  if (!response.error) {
    return { success: true, needsVerification: false };
  }

  const errorMsg = response.error.message?.toLowerCase() || "";
  const needsVerification =
    errorMsg.includes("verify") ||
    errorMsg.includes("verification") ||
    errorMsg.includes("not verified");

  return {
    success: false,
    needsVerification,
    error: response.error.message || "Failed to sign in",
  };
}

const NO_LONGER_OPEN =
  "This invitation is no longer open. Ask the organization for a new one if you still need access.";
// Email accept refusals a retry cannot get past.
const CLOSED_CODES = new Set(["NO_ACTIVE_OWNER", "INVALID_INVITATION_ROLE"]);
// Signed out, or in as another account, since the page loaded.
const RELOAD_CODES = new Set(["wrong_account", "wallet_signin_required"]);
// Wallet refusals a retry cannot get past; true when their own text says
// what to do, otherwise they read as no longer open.
const WALLET_CLOSED_CODES = new Map([
  ["no_active_owner", true],
  ["expired", true],
  ["invalid_role", true],
  ["not_wallet_invite", true],
  ["not_pending", false],
  ["invalid_address", false],
  ["not_found", false],
]);

type AcceptResult =
  | { success: true }
  | { success: false; reloading: true }
  | { success: false; error: string; closed: boolean };

async function acceptInvitation(invitationId: string): Promise<AcceptResult> {
  const response = await authClient.organization.acceptInvitation({
    invitationId,
  });

  if (response.error) {
    // Signed in as another account since the page loaded: show that card.
    if (response.error.code === "YOU_ARE_NOT_THE_RECIPIENT_OF_THE_INVITATION") {
      window.location.reload();
      return { success: false, reloading: true };
    }
    // Cancelled or no longer pending: a retry cannot succeed.
    if (response.error.code === "INVITATION_NOT_FOUND") {
      return { success: false, error: NO_LONGER_OPEN, closed: true };
    }
    return {
      success: false,
      error: response.error.message || "Failed to accept invitation",
      // No active Owner, or a role nobody can join with.
      closed: CLOSED_CODES.has(response.error.code ?? ""),
    };
  }

  return { success: true };
}

// Component for logged-in users with matching email
function AcceptDirectState({
  invitation,
  onSuccess,
  onClosed,
}: {
  invitation: InvitationData;
  onSuccess: () => void;
  onClosed: (message: string, expired?: boolean) => void;
}) {
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const isWallet = isWalletEmail(invitation.email);

  const handleAccept = async () => {
    setSubmitting(true);
    setError("");

    try {
      // Wallet (SIWE) invites are accepted by signing the invite challenge with
      // the connected wallet; the email-match path doesn't apply to them.
      if (isWallet) {
        await acceptWalletInvite(invitation.id);
        onSuccess();
        return;
      }
      const result = await acceptInvitation(invitation.id);
      if (!result.success) {
        if ("reloading" in result) {
          return;
        }
        if (result.closed) {
          onClosed(result.error);
          return;
        }
        setError(result.error || "Failed to accept invitation");
        setSubmitting(false);
        return;
      }
      onSuccess();
    } catch (err) {
      // The session changed since the page loaded: show the card that fits it.
      if (
        err instanceof WalletInviteRefused &&
        RELOAD_CODES.has(err.code ?? "")
      ) {
        window.location.reload();
        return;
      }
      const ownText =
        err instanceof WalletInviteRefused
          ? WALLET_CLOSED_CODES.get(err.code ?? "")
          : undefined;
      if (err instanceof WalletInviteRefused && ownText !== undefined) {
        onClosed(
          ownText ? err.message : NO_LONGER_OPEN,
          err.code === "expired"
        );
        return;
      }
      console.error("Failed to accept invitation:", err);
      setError(err instanceof Error ? err.message : "Something went wrong");
      setSubmitting(false);
    }
  };

  return (
    <div className="pointer-events-auto flex min-h-screen items-center justify-center p-4">
      <div className="w-full max-w-md space-y-6 rounded-lg border bg-card p-8">
        <div className="space-y-2 text-center">
          <h1 className="font-semibold text-2xl">
            Join {invitation.organizationName}
          </h1>
          <p className="text-muted-foreground text-sm">
            {invitation.inviterName} invited you to join as{" "}
            <span className="font-medium text-foreground">
              {invitation.role}
            </span>
          </p>
        </div>

        <div className="space-y-4">
          <div className="rounded-md bg-muted/50 p-3 text-center text-sm">
            {isWallet
              ? "Sign the challenge with your wallet to join."
              : "You're signed in as "}
            {!isWallet && (
              <span className="break-words font-medium">
                {invitation.email}
              </span>
            )}
          </div>

          {error && (
            <div className="rounded-md bg-destructive/10 p-3 text-destructive text-sm">
              {error}
            </div>
          )}

          <Button
            className="w-full"
            disabled={submitting}
            onClick={handleAccept}
          >
            {submitting && <Spinner className="mr-2 size-4" />}
            {(() => {
              if (submitting) {
                return isWallet ? "Waiting for signature..." : "Joining...";
              }
              return isWallet ? "Sign to join" : "Accept Invitation";
            })()}
          </Button>
        </div>
      </div>
    </div>
  );
}

// Component for logged-in users with different email
function EmailMismatchState({
  invitation,
  currentEmail,
}: {
  invitation: InvitationData;
  currentEmail: string;
}) {
  const router = useRouter();
  const [signingOut, setSigningOut] = useState(false);

  const handleSignOut = async () => {
    setSigningOut(true);
    try {
      await signOut();
      window.location.reload();
    } catch (err) {
      console.error("Failed to sign out:", err);
      setSigningOut(false);
    }
  };

  const handleDecline = () => {
    router.push("/");
  };

  return (
    <div className="pointer-events-auto flex min-h-screen items-center justify-center p-4">
      <div className="w-full max-w-md space-y-6 rounded-lg border bg-card p-8">
        <div className="mx-auto flex size-12 items-center justify-center rounded-full bg-amber-500/10">
          <svg
            aria-hidden="true"
            className="size-6 text-amber-500"
            fill="none"
            role="img"
            stroke="currentColor"
            viewBox="0 0 24 24"
          >
            <title>Warning icon</title>
            <path
              d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z"
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
            />
          </svg>
        </div>

        <div className="space-y-2 text-center">
          <h1 className="font-semibold text-xl">Wrong Account</h1>
          <p className="text-muted-foreground text-sm">
            This invitation is for{" "}
            <span className="break-words font-medium text-foreground">
              {invitation.email}
            </span>
          </p>
          <p className="text-muted-foreground text-sm">
            You&apos;re currently signed in as{" "}
            <span className="break-words font-medium text-foreground">
              {currentEmail}
            </span>
          </p>
        </div>

        <div className="space-y-3">
          <Button
            className="w-full"
            disabled={signingOut}
            onClick={handleSignOut}
          >
            {signingOut && <Spinner className="mr-2 size-4" />}
            {signingOut ? "Signing out..." : "Sign Out & Continue"}
          </Button>
          <Button
            className="w-full"
            disabled={signingOut}
            onClick={handleDecline}
            variant="outline"
          >
            Go Back
          </Button>
        </div>
      </div>
    </div>
  );
}

// Component for email verification during invite acceptance
function VerificationFormState({
  invitation,
  storedPassword,
  onSuccess,
  onBack,
  onClosed,
}: {
  invitation: InvitationData;
  storedPassword: string;
  onSuccess: () => void;
  onBack: () => void;
  onClosed: (message: string) => void;
}) {
  const [otp, setOtp] = useState("");
  const [formError, setFormError] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const handleVerifyAndJoin = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError("");
    setSubmitting(true);

    try {
      const verified = await verifySignupEmail({
        email: invitation.email,
        otp,
        password: storedPassword,
      });

      if (!verified.ok) {
        setFormError(verified.error);
        setSubmitting(false);
        return;
      }

      const signInResult = await trySignIn(invitation.email, storedPassword);
      if (!signInResult.success) {
        setFormError(
          signInResult.error || "Failed to sign in after verification"
        );
        setSubmitting(false);
        return;
      }

      const acceptResult = await acceptInvitation(invitation.id);
      if (!acceptResult.success) {
        if ("reloading" in acceptResult) {
          return;
        }
        if (acceptResult.closed) {
          onClosed(acceptResult.error);
          return;
        }
        setFormError(acceptResult.error || "Failed to accept invitation");
        setSubmitting(false);
        return;
      }

      onSuccess();
    } catch (error) {
      console.error("Verification failed:", error);
      setFormError(
        error instanceof Error ? error.message : "Verification failed"
      );
      setSubmitting(false);
    }
  };

  const handleResendOtp = async () => {
    setFormError("");
    setSubmitting(true);

    try {
      const response = await authClient.emailOtp.sendVerificationOtp({
        email: invitation.email,
        type: "email-verification",
      });

      if (response.error) {
        setFormError(response.error.message || "Failed to resend code");
        setSubmitting(false);
        return;
      }

      toast.success("New verification code sent!");
      setSubmitting(false);
    } catch (error) {
      setFormError(
        error instanceof Error ? error.message : "Failed to resend code"
      );
      setSubmitting(false);
    }
  };

  return (
    <div className="pointer-events-auto flex min-h-screen items-center justify-center p-4">
      <div className="w-full max-w-md space-y-6 rounded-lg border bg-card p-8">
        <div className="space-y-2 text-center">
          <h1 className="font-semibold text-2xl">Verify Your Email</h1>
          <p className="text-muted-foreground text-sm">
            Enter the 6-digit code sent to{" "}
            <span className="break-words font-medium text-foreground">
              {invitation.email}
            </span>
          </p>
        </div>

        <form className="space-y-4" onSubmit={handleVerifyAndJoin}>
          <div className="space-y-2">
            <Label htmlFor="otp">Verification Code</Label>
            <Input
              autoComplete="one-time-code"
              autoFocus
              className="text-center font-mono text-2xl tracking-[0.5em]"
              disabled={submitting}
              id="otp"
              inputMode="numeric"
              maxLength={6}
              onChange={(e) =>
                setOtp(e.target.value.replace(/\D/g, "").slice(0, 6))
              }
              pattern="[0-9]*"
              placeholder="000000"
              required
              value={otp}
            />
          </div>

          {formError && (
            <div className="rounded-md bg-destructive/10 p-3 text-destructive text-sm">
              {formError}
            </div>
          )}

          <Button
            className="w-full"
            disabled={submitting || otp.length !== 6}
            type="submit"
          >
            {submitting && <Spinner className="mr-2 size-4" />}
            {submitting ? "Verifying..." : "Verify & Join"}
          </Button>
        </form>

        <div className="space-y-2 text-center text-sm">
          <p className="text-muted-foreground">
            Didn&apos;t receive the code?{" "}
            <button
              className="font-medium text-foreground underline underline-offset-4 hover:text-primary"
              disabled={submitting}
              onClick={handleResendOtp}
              type="button"
            >
              Resend
            </button>
          </p>
          <button
            className="font-medium text-muted-foreground underline underline-offset-4 hover:text-foreground"
            onClick={onBack}
            type="button"
          >
            Back
          </button>
        </div>
      </div>
    </div>
  );
}

// Logged-out wallet invite: the invitee can't use email/password signup, so
// steer them to connect their wallet (SIWE). After connecting, their session
// email matches the invite and the page re-renders into the sign-to-join state.
function WalletConnectState({ invitation }: { invitation: InvitationData }) {
  const { openAuthPrompt } = useAuthPrompt();
  return (
    <div className="pointer-events-auto flex min-h-screen items-center justify-center p-4">
      <div className="w-full max-w-md space-y-6 rounded-lg border bg-card p-8 text-center">
        <div className="space-y-2">
          <h1 className="font-semibold text-2xl">
            Join {invitation.organizationName}
          </h1>
          <p className="text-muted-foreground text-sm">
            {invitation.inviterName} invited you to join as{" "}
            <span className="font-medium text-foreground">
              {invitation.role}
            </span>
            . Connect your wallet to continue, then sign to join.
          </p>
        </div>
        <Button className="w-full" onClick={() => openAuthPrompt()}>
          Connect your wallet
        </Button>
      </div>
    </div>
  );
}

// Component for logged-out users with sign-in/sign-up toggle
function AuthFormState({
  invitation,
  onShowVerification,
}: {
  invitation: InvitationData;
  onShowVerification: (password: string) => void;
}) {
  // Default to signup; at submit time an existing account flips to sign-in and
  // a new account proceeds to email verification (see handleSignupSubmit below).
  const [authMode, setAuthMode] = useState<"signin" | "signup">("signup");
  const [password, setPassword] = useState("");
  const [formError, setFormError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [captchaToken, setCaptchaToken] = useState("");
  const captchaRef = useRef<TurnstileInstance | null>(null);
  const turnstileSiteKey = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY;
  const { openAuthPrompt } = useAuthPrompt();

  const resetCaptcha = () => {
    setCaptchaToken("");
    captchaRef.current?.reset();
  };

  const handleSignupSubmit = async () => {
    const signUpResult = await trySignUp(
      invitation.email,
      password,
      captchaToken || undefined
    );

    if (signUpResult.userExists) {
      // Existing account: switch to sign-in instead of firing an
      // email-verification OTP. trySignIn already detects an unverified
      // account and sends a code, so the verification case stays covered.
      resetCaptcha();
      setAuthMode("signin");
      setFormError(
        "You already have an account. Sign in to accept this invitation."
      );
      return { done: true };
    }

    if (!signUpResult.success) {
      resetCaptcha();
      setFormError(signUpResult.error || "Failed to create account");
      return { done: true };
    }

    toast.success(
      "Account created! Please check your email for a verification code."
    );
    onShowVerification(password);
    return { done: true };
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError("");

    if (authMode === "signin") {
      // Existing users sign in through the shared AuthDialog, which runs the
      // full password + email-OTP + TOTP flow and returns to this invite once
      // a session exists, landing on the signed-in accept view.
      openAuthPrompt({ redirectTo: `/accept-invite/${invitation.id}` });
      return;
    }

    if (password.length < 8) {
      setFormError("Password must be at least 8 characters");
      return;
    }

    setSubmitting(true);

    try {
      await handleSignupSubmit();
    } catch (error) {
      console.error("Failed to complete auth flow:", error);
      setFormError(
        error instanceof Error ? error.message : "Something went wrong"
      );
    } finally {
      setSubmitting(false);
    }
  };

  const toggleAuthMode = () => {
    setAuthMode(authMode === "signin" ? "signup" : "signin");
    setFormError("");
    setPassword("");
    resetCaptcha();
  };

  return (
    <div className="pointer-events-auto flex min-h-screen items-center justify-center p-4">
      <div className="w-full max-w-md space-y-6 rounded-lg border bg-card p-8">
        <div className="space-y-2 text-center">
          <h1 className="font-semibold text-2xl">
            Join {invitation.organizationName}
          </h1>
          <p className="text-muted-foreground text-sm">
            {invitation.inviterName} invited you to join as{" "}
            <span className="font-medium text-foreground">
              {invitation.role}
            </span>
          </p>
        </div>

        <form className="space-y-4" onSubmit={handleSubmit}>
          <div className="space-y-2">
            <Label htmlFor="email">Email</Label>
            <Input disabled id="email" type="email" value={invitation.email} />
          </div>

          {authMode === "signup" && (
            <div className="space-y-2">
              <Label htmlFor="password">Password</Label>
              <Input
                disabled={submitting}
                id="password"
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Create a password"
                required
                type="password"
                value={password}
              />
              <p className="text-muted-foreground text-xs">
                Password must be at least 8 characters.
              </p>
            </div>
          )}

          {formError && (
            <div className="rounded-md bg-destructive/10 p-3 text-destructive text-sm">
              {formError}
            </div>
          )}

          {authMode === "signup" && turnstileSiteKey && (
            <Turnstile
              onError={() => setCaptchaToken("")}
              onExpire={() => setCaptchaToken("")}
              onSuccess={(token) => setCaptchaToken(token)}
              options={{ theme: "auto" }}
              ref={captchaRef}
              siteKey={turnstileSiteKey}
            />
          )}

          <Button
            className="w-full"
            disabled={
              submitting ||
              (authMode === "signup" && !!turnstileSiteKey && !captchaToken)
            }
            type="submit"
          >
            {submitting && <Spinner className="mr-2 size-4" />}
            {submitting && authMode === "signup" && "Creating account..."}
            {authMode === "signin" && "Sign In & Join"}
            {!submitting && authMode === "signup" && "Create Account & Join"}
          </Button>
        </form>

        <p className="text-center text-muted-foreground text-sm">
          {authMode === "signup" ? (
            <>
              Already have an account?{" "}
              <button
                className="font-medium text-foreground underline underline-offset-4 hover:text-primary"
                onClick={toggleAuthMode}
                type="button"
              >
                Sign in
              </button>
            </>
          ) : (
            <>
              Need an account?{" "}
              <button
                className="font-medium text-foreground underline underline-offset-4 hover:text-primary"
                onClick={toggleAuthMode}
                type="button"
              >
                Create one
              </button>
            </>
          )}
        </p>
      </div>
    </div>
  );
}

function computePageState(params: {
  inviteLoading: boolean;
  sessionPending: boolean;
  inviteError: InvitationError | null;
  invitation: InvitationData | null;
  sessionEmail: string | null | undefined;
  sessionUserName: string | null | undefined;
}): PageState {
  const {
    inviteLoading,
    sessionPending,
    inviteError,
    invitation,
    sessionEmail,
    sessionUserName,
  } = params;

  if (inviteLoading || sessionPending) {
    return "loading";
  }
  if (inviteError) {
    return "error";
  }
  if (!invitation) {
    return "not-found";
  }

  const isAnonymous =
    sessionUserName === "Anonymous" || sessionEmail?.startsWith("temp-");
  const isLoggedIn = sessionEmail && !isAnonymous;

  if (isLoggedIn) {
    const emailMatch =
      sessionEmail.toLowerCase() === invitation.email.toLowerCase();
    return emailMatch ? "logged-in-match" : "logged-in-mismatch";
  }

  return "logged-out";
}

export default function AcceptInvitePage() {
  const params = useParams();
  const router = useRouter();
  const inviteId = params.inviteId as string;

  const { data: session, isPending: sessionPending } = useSession();

  const [inviteLoading, setInviteLoading] = useState(true);
  const [invitation, setInvitation] = useState<InvitationData | null>(null);
  const [inviteError, setInviteError] = useState<InvitationError | null>(null);
  const [verificationData, setVerificationData] = useState<{
    showVerification: boolean;
    storedPassword: string;
  }>({ showVerification: false, storedPassword: "" });

  useEffect(() => {
    async function fetchInvitation() {
      try {
        const response = await fetch(`/api/invitations/${inviteId}`);
        const data = await response.json();

        if (!response.ok) {
          setInviteError(data);
          return;
        }

        setInvitation(data.invitation);
      } catch (error) {
        console.error("Failed to fetch invitation:", error);
        setInviteError({ error: "Failed to load invitation details" });
      } finally {
        setInviteLoading(false);
      }
    }

    if (inviteId) {
      fetchInvitation();
    }
  }, [inviteId]);

  const pageState = useMemo(
    () =>
      computePageState({
        inviteLoading,
        sessionPending,
        inviteError,
        invitation,
        sessionEmail: session?.user?.email,
        sessionUserName: session?.user?.name,
      }),
    [inviteLoading, sessionPending, inviteError, invitation, session]
  );

  const handleSuccess = async () => {
    await new Promise((resolve) => setTimeout(resolve, 300));
    await authClient.getSession();
    refetchOrganizations();
    refetchSidebar();
    toast.success(`Welcome to ${invitation?.organizationName}!`);
    router.push("/");
  };

  // Refused for good: show why, with no Accept button to press again.
  const handleClosed = (message: string, expired = false) => {
    setVerificationData({ showVerification: false, storedPassword: "" });
    setInviteError({
      error: message,
      expired,
      unavailable: !expired,
      invitation: invitation
        ? {
            email: invitation.email,
            organizationName: invitation.organizationName,
          }
        : undefined,
    });
  };

  // Show verification form before any other state checks so that session
  // transitions (e.g. sessionPending flickering to true after signIn) do not
  // unmount the form and reset its local state (OTP field, submitting flag).
  if (verificationData.showVerification && invitation) {
    return (
      <div data-page-state={pageState}>
        <VerificationFormState
          invitation={invitation}
          onBack={() =>
            setVerificationData({ showVerification: false, storedPassword: "" })
          }
          onClosed={handleClosed}
          onSuccess={handleSuccess}
          storedPassword={verificationData.storedPassword}
        />
      </div>
    );
  }

  if (pageState === "loading") {
    return (
      <div data-page-state={pageState}>
        <LoadingState />
      </div>
    );
  }

  if (pageState === "error" && inviteError) {
    return (
      <div data-page-state={pageState}>
        <ErrorState inviteError={inviteError} />
      </div>
    );
  }

  if (pageState === "not-found" || !invitation) {
    return (
      <div data-page-state={pageState}>
        <NotFoundState />
      </div>
    );
  }

  if (pageState === "logged-in-match") {
    return (
      <div data-page-state={pageState}>
        <AcceptDirectState
          invitation={invitation}
          onClosed={handleClosed}
          onSuccess={handleSuccess}
        />
      </div>
    );
  }

  if (pageState === "logged-in-mismatch" && session?.user?.email) {
    return (
      <div data-page-state={pageState}>
        <EmailMismatchState
          currentEmail={session.user.email}
          invitation={invitation}
        />
      </div>
    );
  }

  if (isWalletEmail(invitation.email)) {
    return (
      <div data-page-state={pageState}>
        <WalletConnectState invitation={invitation} />
      </div>
    );
  }

  return (
    <div data-page-state={pageState}>
      <AuthFormState
        invitation={invitation}
        onShowVerification={(password) =>
          setVerificationData({
            showVerification: true,
            storedPassword: password,
          })
        }
      />
    </div>
  );
}
