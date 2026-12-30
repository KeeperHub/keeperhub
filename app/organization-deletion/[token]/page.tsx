"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { KeeperHubLogo } from "@/components/icons/keeperhub-logo";
import { Button } from "@/components/ui/button";
import { Notice } from "@/components/ui/notice";
import { Spinner } from "@/components/ui/spinner";
import { cancelDeletionLink, getDeletionLink } from "@/lib/api-client";
import type { DeletionLinkState } from "@/lib/org/delete-request-types";
import { requestExpiry } from "@/lib/org/request-expiry";
import { SUPPORT_EMAIL } from "@/lib/social-links";

const FAILED = "We could not cancel the deletion. Try again.";

type Answer = {
  state: DeletionLinkState;
  organizationName: string;
  deleteAfter?: string;
};

type View = Answer | { state: "loading" | "failed" | "busy" | "invalid" };

const FAILURE: Record<number, "invalid" | "busy"> = {
  404: "invalid",
  429: "busy",
};

function textOf(view: Exclude<View, { state: "loading" }>): {
  title: string;
  text: string;
} {
  switch (view.state) {
    case "open":
      return {
        title: `Keep ${view.organizationName}?`,
        text: `It will be deleted${view.deleteAfter ? ` on ${requestExpiry(view.deleteAfter)}` : ""}. Cancel the deletion to keep it. You do not need to sign in.`,
      };
    case "cancelled":
      return {
        title: `${view.organizationName} stays`,
        text: `The deletion was cancelled and nothing was deleted. If you did not ask for it, sign out your other sessions and set up a new authenticator, both under Settings > Account security. If you cannot, or if it starts again, write to ${SUPPORT_EMAIL}.`,
      };
    case "deleted":
      return {
        title: `${view.organizationName} was already deleted`,
        text: `If this is a mistake, write to ${SUPPORT_EMAIL} soon. We can restore an organization for 30 days.`,
      };
    case "newer":
      return {
        title: `${view.organizationName} still has an open deletion`,
        text: `This link is for an earlier request. Open the link in the newest email, or sign in and cancel it in the app. For help, write to ${SUPPORT_EMAIL}.`,
      };
    case "restored":
      return {
        title: `${view.organizationName} was restored`,
        text: "It was deleted and then restored, so there is nothing to cancel.",
      };
    case "over":
      return {
        title: `${view.organizationName} was not deleted`,
        text: "This request is over, so there is nothing to cancel.",
      };
    case "invalid":
      return {
        title: "This link is not valid",
        text: `Open it again from the email, and check that all of it was copied. For help, write to ${SUPPORT_EMAIL}.`,
      };
    case "busy":
      return {
        title: "Too many attempts",
        text: "Wait a few minutes, then try again.",
      };
    default:
      return {
        title: "We could not load this request",
        text: "Check your connection and try again.",
      };
  }
}

/**
 * The link in the emails about a delete: cancels it without signing in. Only
 * the button does it, because mail scanners open links by themselves.
 */
export default function OrganizationDeletionPage(): React.ReactElement {
  const { token } = useParams<{ token: string }>();
  const [view, setView] = useState<View>({ state: "loading" });
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string>();
  const heading = useRef<HTMLHeadingElement>(null);

  const load = useCallback(async (): Promise<void> => {
    const response = await getDeletionLink(token).catch(() => null);
    const body = (await response?.json().catch(() => null)) as Answer | null;
    if (response?.ok && body) {
      setView(body);
    } else {
      setView({ state: FAILURE[response?.status ?? 0] ?? "failed" });
    }
  }, [token]);

  useEffect(() => {
    load().catch(() => undefined);
  }, [load]);

  // The new title takes focus, so a screen reader hears the new view.
  const { state } = view;
  useEffect(() => {
    if (state !== "loading") {
      heading.current?.focus();
    }
  }, [state]);

  const cancel = async (): Promise<void> => {
    setWorking(true);
    setError(undefined);
    const response = await cancelDeletionLink(token).catch(() => null);
    const body = (await response?.json().catch(() => null)) as
      | (Answer & { error?: string })
      | null;
    if (response?.ok && body) {
      setView(body);
    } else {
      setError(body?.error ?? FAILED);
    }
    setWorking(false);
  };

  return (
    <main className="flex min-h-dvh items-center justify-center p-4">
      <section className="w-full max-w-lg space-y-4 rounded-lg border bg-card p-6 [overflow-wrap:anywhere] sm:p-8">
        <KeeperHubLogo className="size-8" />
        {view.state === "loading" ? (
          <div className="flex justify-center py-6">
            <Spinner />
          </div>
        ) : (
          <>
            <h1
              className="font-bold text-xl leading-tight outline-none sm:text-2xl"
              ref={heading}
              tabIndex={-1}
            >
              {textOf(view).title}
            </h1>
            <p className="text-muted-foreground text-sm">{textOf(view).text}</p>
          </>
        )}
        {error && (
          <Notice role="alert" tone="danger">
            {error}
          </Notice>
        )}
        {view.state === "open" && (
          <Button
            className="w-full sm:w-auto"
            disabled={working}
            onClick={cancel}
          >
            {working ? "Working..." : "Cancel the deletion"}
          </Button>
        )}
        {(view.state === "failed" || view.state === "busy") && (
          <Button
            className="w-full sm:w-auto"
            onClick={() => {
              setView({ state: "loading" });
              load().catch(() => undefined);
            }}
          >
            Try again
          </Button>
        )}
        {!["loading", "open", "failed", "busy"].includes(view.state) && (
          <Button asChild className="w-full sm:w-auto" variant="outline">
            <Link href="/">Go to KeeperHub</Link>
          </Button>
        )}
      </section>
    </main>
  );
}
