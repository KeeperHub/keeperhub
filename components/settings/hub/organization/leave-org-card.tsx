"use client";

import { ArrowRightLeft, LogOut, Trash2 } from "lucide-react";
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
import { useLeaveOrg } from "../hooks/use-leave-org";
import { settingsAnchor } from "../nav";
import { SettingsCard } from "../section";

/** Why the Owner cannot leave, and what to do instead. */
export const OWNER_CANNOT_LEAVE =
  "You are the Owner, so you cannot leave. Transfer ownership to an Admin first (they accept by email), then leave as an Admin. If no one else is an Admin, make a member an Admin first.";

/** Ownership moves from the Members card on the Users page. */
export const transferOwnershipHref = (organizationId: string): string =>
  `/settings/${organizationId}/users?highlight=${settingsAnchor("Members")}`;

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
  const [confirmDelete, setConfirmDelete] = useState(false);

  // The organization drops out of the list the moment it is gone, taking its
  // name with it, so the dialogs fall back rather than reading "Delete ?".
  const label = organizationName || "this organization";

  const doLeave = async (): Promise<void> => {
    await state.leave();
    setConfirmLeave(false);
  };

  const doDelete = async (): Promise<void> => {
    await state.remove();
    setConfirmDelete(false);
  };

  return (
    <SettingsCard
      description={
        isOwner
          ? "The Owner cannot leave. Deleting removes the organization and everything in it for everyone."
          : "Leaving hands your access back."
      }
      title={isOwner ? "Leave or delete" : "Leave"}
    >
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 flex-col">
            <span className="font-medium text-sm">Leave this organization</span>
            <span className="text-muted-foreground text-xs">
              {isOwner
                ? `${OWNER_CANNOT_LEAVE} Or delete the organization below.`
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

        {isOwner && (
          <div className="flex flex-wrap items-center justify-between gap-3 border-t pt-3">
            <div className="flex min-w-0 flex-col">
              <span className="font-medium text-sm">
                Delete this organization
              </span>
              <span className="text-muted-foreground text-xs">
                Its workflows, members and wallet go with it. This cannot be
                undone.
              </span>
            </div>
            <Button
              className="shrink-0"
              disabled={state.working}
              onClick={() => setConfirmDelete(true)}
              variant="destructive"
            >
              <Trash2 className="size-4" />
              Delete
            </Button>
          </div>
        )}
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

      <AlertDialog onOpenChange={setConfirmDelete} open={confirmDelete}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete {label}?</AlertDialogTitle>
            <AlertDialogDescription>
              Every workflow, member and wallet in this organization is removed
              permanently. This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              disabled={state.working}
              onClick={doDelete}
            >
              Delete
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
