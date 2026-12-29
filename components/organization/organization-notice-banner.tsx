"use client";

import { AlertTriangle } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { AppBannerSlot } from "@/components/app-banner-slot";
import { TOUCH_TARGET } from "@/components/failure-alerts/format";
import { showDeletionCancelled } from "@/components/organization/deletion-cancelled";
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
import { NOTICE_TONE_CLASS } from "@/components/ui/notice";
import {
  cancelOrganizationDeletion,
  startOrganizationAgain,
} from "@/lib/api-client";
import { refreshOrganizationNotice } from "@/lib/hooks/use-organization-notice";
import type { OrganizationNotice } from "@/lib/org/delete-request-types";
import { requestExpiry } from "@/lib/org/request-expiry";
import { SUPPORT_EMAIL } from "@/lib/social-links";
import { cn } from "@/lib/utils";

const YEAR = / \d{4},/;
const YEAR_AND_TIME = / \d{4},.*/;

type Ask = {
  title: string;
  text: string;
  /** Closes the window without doing it. */
  no: string;
  yes: string;
  call: () => Promise<Response>;
  done: (planUntil?: string | null) => void;
  failed: string;
};

const START_AGAIN: Ask = {
  title: "Start again?",
  text: "Runs and payments work again right away, and workflows that are on run on their next trigger.",
  no: "Not now",
  yes: "Start again",
  call: startOrganizationAgain,
  done: () => toast.success("Runs and payments work again."),
  failed: "We could not start it again. Try again.",
};

const cancelAsk = (
  organizationId: string,
  name: string,
  requesterName: string,
  openBilling: () => void
): Ask => ({
  title: `Keep ${name}?`,
  text: `${requesterName} asked to delete it. When you cancel, nothing is deleted. A plan you cancelled before stays cancelled. To delete the organization later, you ask for it again and wait again.`,
  no: "Back",
  yes: "Cancel deletion",
  call: () => cancelOrganizationDeletion(organizationId),
  done: (planUntil) => showDeletionCancelled(name, planUntil, openBilling),
  failed: "We could not cancel the deletion. Try again.",
});

/** The two texts: short on small and low screens, whole on the others. */
function Text({ short, full }: { short: string; full: string }) {
  return (
    <span className="min-w-0 truncate" title={full}>
      <span className="lg:hidden [@media(max-height:500px)]:inline">
        {short}
      </span>
      <span className="hidden lg:inline [@media(max-height:500px)]:hidden">
        {full}
      </span>
    </span>
  );
}

/** Without the year: it must fit beside the button on a phone. */
const shortDate = (date: string): string => date.replace(YEAR, ",");
const dayOf = (date: string): string => date.replace(YEAR_AND_TIME, "");

function textsOf(
  { deletion, stopped }: OrganizationNotice,
  name: string
): { short: string; full: string } {
  if (!deletion) {
    return {
      short: "Everything here is stopped.",
      full: `Everything in ${name} is stopped: no workflow runs and no payment is sent.`,
    };
  }
  const { deleteAfter, requesterName, triesUntil, isRunning } = deletion;
  // The end of a line can be cut, so what matters most comes first.
  const all = stopped ? " Everything in it is stopped." : "";
  const who = `${requesterName} asked to delete ${name}.`;
  if (isRunning) {
    return {
      short: "Being deleted now. All is stopped.",
      full: `Being deleted now, and everything in it is stopped. ${who}`,
    };
  }
  if (triesUntil) {
    const until = requestExpiry(triesUntil);
    return {
      short: stopped
        ? "Stopped. Not deleted yet."
        : `Not deleted yet. Tries until ${dayOf(until)}.`,
      full: `Could not be deleted yet: we try again until ${until}.${all} ${who}`,
    };
  }
  const when = requestExpiry(deleteAfter);
  return {
    short: stopped
      ? `Stopped. Deletion ${dayOf(when)}.`
      : `Deletion on ${shortDate(when)}.`,
    full: `Will be deleted on ${when}.${all} ${who}`,
  };
}

/**
 * On every page, above every other banner and without a way to close it: the
 * organization will be deleted, or everything in it is stopped.
 */
export function OrganizationNoticeBanner({
  organizationId,
  organizationName,
  notice,
}: {
  organizationId: string;
  organizationName: string;
  notice: OrganizationNotice;
}): React.ReactElement {
  const router = useRouter();
  const [asked, setAsked] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const { deletion } = notice;
  // Both when somebody else stopped it while its deletion is open.
  const asks: Ask[] = [];
  if (deletion?.canCancel) {
    asks.push(
      cancelAsk(organizationId, organizationName, deletion.requesterName, () =>
        router.push(`/settings/${organizationId}/billing`)
      )
    );
  }
  if (notice.stopped && notice.canReset) {
    asks.push(START_AGAIN);
  }
  // By its name: the notice can change while the window is open, and then it
  // closes instead of asking something else.
  const ask = asks.find(({ yes }) => yes === asked);
  useEffect(() => {
    if (!ask) {
      setAsked(null);
    }
  }, [ask]);
  const { short, full } = textsOf(notice, organizationName);

  const act = async (): Promise<void> => {
    if (!ask) {
      return;
    }
    setWorking(true);
    const response = await ask.call().catch(() => null);
    const body = (await response?.json().catch(() => ({}))) as
      | { error?: string; planUntil?: string | null }
      | undefined;
    if (response?.ok) {
      ask.done(body?.planUntil);
    } else {
      toast.error(body?.error ?? ask.failed);
    }
    refreshOrganizationNotice();
    setWorking(false);
    setAsked(null);
  };

  return (
    <>
      <AppBannerSlot
        className={cn(NOTICE_TONE_CLASS.danger, "px-4 sm:px-12")}
        data-testid="organization-notice-banner"
        role="status"
      >
        <div className="flex min-w-0 items-center gap-2">
          <AlertTriangle aria-hidden="true" className="size-4 shrink-0" />
          <Text full={full} short={short} />
          {asks.map(({ yes }) => (
            <button
              className={cn(
                "shrink-0 font-medium underline underline-offset-4",
                TOUCH_TARGET
              )}
              key={yes}
              onClick={() => setAsked(yes)}
              type="button"
            >
              {yes}
            </button>
          ))}
          {deletion && !deletion.canCancel && (
            <a
              className={cn(
                "shrink-0 font-medium underline underline-offset-4",
                TOUCH_TARGET
              )}
              href={`mailto:${SUPPORT_EMAIL}`}
            >
              A mistake?
              <span className="hidden lg:inline"> {SUPPORT_EMAIL}</span>
            </a>
          )}
        </div>
      </AppBannerSlot>
      <AlertDialog
        onOpenChange={(next) => !(next || working) && setAsked(null)}
        open={ask !== undefined}
      >
        {ask && (
          <AlertDialogContent className="[overflow-wrap:anywhere]">
            <AlertDialogHeader>
              <AlertDialogTitle className="px-6 sm:pl-0">
                {ask.title}
              </AlertDialogTitle>
              <AlertDialogDescription>{ask.text}</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={working}>{ask.no}</AlertDialogCancel>
              <Button disabled={working} onClick={act}>
                {working ? "Working..." : ask.yes}
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        )}
      </AlertDialog>
    </>
  );
}
