"use client";

import { useRef } from "react";
import { SignInChoices } from "@/components/auth/sign-in-choices";
import { KeeperHubLogo } from "@/components/icons/keeperhub-logo";
import { Notice } from "@/components/ui/notice";
import { signInAnonymously } from "@/lib/auth-client";
import { markContinueAsGuest } from "@/lib/welcome-status";

/**
 * Full-screen welcome / sign-in surface for the bare-layout /welcome route:
 * the KeeperHub mark, a single title, the shared SignInChoices panel, and a
 * guest escape hatch.
 */
export function WelcomeAuth({
  emailUnverified = false,
}: {
  emailUnverified?: boolean;
}): React.ReactElement {
  // Mint the anonymous session before leaving so the request to "/" carries a
  // cookie; the proxy then lets it through and the client gate honors the guest
  // flag instead of bouncing back here.
  const continueWithoutAccount = async (): Promise<void> => {
    markContinueAsGuest();
    try {
      await signInAnonymously();
    } catch {
      // Fall through: the client gate still handles the no-session case.
    }
    window.location.assign("/");
  };

  // A short screen (a phone turned sideways) scrolls the page to reach links
  // at the bottom of the card, such as Create an account; bring the card's
  // top back into sight for the view they open, keeping the page margin above
  // it (scroll-mt matches the page's p-4 sm:p-6). Left alone when it is in
  // sight, so a page that fits never moves.
  const cardRef = useRef<HTMLDivElement>(null);
  const showCardTop = (): void => {
    const card = cardRef.current;
    if (card && card.getBoundingClientRect().top < 0) {
      card.scrollIntoView({ block: "start" });
    }
  };

  return (
    <div className="flex w-full max-w-sm flex-col gap-6">
      <div
        className="scroll-mt-4 rounded-xl border border-border bg-card p-6 sm:scroll-mt-6"
        ref={cardRef}
      >
        <div className="mb-6 flex flex-col items-center gap-3 text-center">
          <KeeperHubLogo className="size-9" />
          <h1 className="font-semibold text-2xl tracking-tight">
            Sign in to KeeperHub
          </h1>
        </div>
        {emailUnverified && (
          <Notice className="mb-4" role="alert" tone="warning">
            Your email address is not confirmed with Google or GitHub, so we
            could not sign you in. Confirm it there and try again, or create an
            account with your email below.
          </Notice>
        )}
        <SignInChoices onViewChange={showCardTop} />
      </div>

      <button
        className="text-center text-muted-foreground text-sm hover:text-foreground"
        onClick={continueWithoutAccount}
        type="button"
      >
        Explore without signing in
      </button>
    </div>
  );
}
