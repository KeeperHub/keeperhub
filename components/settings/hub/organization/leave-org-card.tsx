"use client";

import { ArrowRightLeft, LogOut } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { OWNER_CANNOT_LEAVE } from "@/lib/org/leave-copy";
import { useLeaveOrg } from "../hooks/use-leave-org";
import { transferOwnershipHref } from "../nav";
import { SettingsCard } from "../section";

export function LeaveOrgCard({
  organizationId,
  organizationName,
  isOwner,
}: {
  organizationId: string | null;
  organizationName: string;
  isOwner: boolean;
}): React.ReactElement {
  const state = useLeaveOrg(organizationId, organizationName);
  const [confirmLeave, setConfirmLeave] = useState(false);

  // The organization drops out of the list the moment it is gone, taking its
  // name with it, so the dialog falls back rather than reading "Leave ?".
  const label = organizationName || "this organization";

  const doLeave = async (): Promise<void> => {
    await state.leave();
    setConfirmLeave(false);
  };

  return (
    <SettingsCard
      description={
        isOwner
          ? "An organization always has one Owner."
          : "Leaving hands your access back."
      }
      title="Leave"
    >
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 flex-col">
            <span className="font-medium text-sm">Leave this organization</span>
            <span className="text-muted-foreground text-xs">
              {isOwner
                ? OWNER_CANNOT_LEAVE
                : "You lose access to its workflows and wallet."}
            </span>
          </div>
          {isOwner ? (
            <TransferLink organizationId={organizationId} />
          ) : (
            <Button
              className="shrink-0"
              disabled={state.working}
              onClick={() => setConfirmLeave(true)}
              variant="outline"
            >
              <LogOut className="size-4" />
              Leave
            </Button>
          )}
        </div>
      </div>

      <AlertDialog onOpenChange={setConfirmLeave} open={confirmLeave}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Leave {label}?</AlertDialogTitle>
            <AlertDialogDescription>
              You will lose access to this organization's workflows and wallet.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction disabled={state.working} onClick={doLeave}>
              Leave
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SettingsCard>
  );
}

function TransferLink({
  organizationId,
}: {
  organizationId: string | null;
}): React.ReactElement {
  const content = (
    <>
      <ArrowRightLeft className="size-4" />
      Transfer ownership
    </>
  );
  // Until the organization has loaded there is no path to go to.
  if (!organizationId) {
    return (
      <Button className="shrink-0" disabled variant="outline">
        {content}
      </Button>
    );
  }
  return (
    <Button asChild className="shrink-0" variant="outline">
      <Link
        data-testid="leave-org-transfer-link"
        href={transferOwnershipHref(organizationId)}
      >
        {content}
      </Link>
    </Button>
  );
}
