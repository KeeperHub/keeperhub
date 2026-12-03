"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import {
  cancelOwnershipTransfer,
  getOwnershipTransfer,
  type PendingOwnershipTransfer,
  resendOwnershipTransfer,
} from "@/lib/api-client";
import { personLabel } from "@/lib/org/person-label";
import type { OrgMember } from "./use-org-members";

export type PendingTransferState = {
  pending: PendingOwnershipTransfer | null;
  /** After the dialog: the request was sent, or may have been. */
  afterRequest: (member: OrgMember, sent: boolean) => Promise<void>;
  resend: () => Promise<void>;
  cancel: () => Promise<void>;
  /** Re-read it, e.g. after the member list changed. */
  reload: () => void;
  working: boolean;
};

const messageOf = async (response: Response, fallback: string) =>
  ((await response.json().catch(() => ({}))) as { error?: string }).error ??
  fallback;

/** The owner's open ownership request: shown in Users, resent or cancelled. */
export function usePendingTransfer(
  organizationId: string | null,
  enabled: boolean
): PendingTransferState {
  const [pending, setPending] = useState<PendingOwnershipTransfer | null>(null);
  const [working, setWorking] = useState(false);
  // Only the latest read may set the state: an older one can answer last.
  const latest = useRef(0);

  const load =
    useCallback(async (): Promise<PendingOwnershipTransfer | null> => {
      latest.current += 1;
      const ticket = latest.current;
      if (!(organizationId && enabled)) {
        setPending(null);
        return null;
      }
      const response = await getOwnershipTransfer(organizationId).catch(
        () => null
      );
      if (!response?.ok || ticket !== latest.current) {
        return null;
      }
      const data = (await response.json().catch(() => ({}))) as {
        pending?: PendingOwnershipTransfer | null;
      };
      if (ticket !== latest.current) {
        return null;
      }
      setPending(data.pending ?? null);
      return data.pending ?? null;
    }, [organizationId, enabled]);

  useEffect(() => {
    load().catch(() => undefined);
  }, [load]);

  const reload = useCallback((): void => {
    load().catch(() => undefined);
  }, [load]);

  const afterRequest = useCallback(
    async (member: OrgMember, sent: boolean): Promise<void> => {
      // A lost answer can hide a request that was sent.
      const now = await load();
      if (sent || now?.memberId === member.id) {
        toast.success(
          `We asked ${personLabel(member.user)} to accept. Nothing changes until they do.`
        );
      }
    },
    [load]
  );

  const act = async (
    call: (id: string) => Promise<Response>,
    done: string,
    failed: string,
    onOk?: () => void
  ): Promise<void> => {
    if (!organizationId) {
      return;
    }
    setWorking(true);
    try {
      const response = await call(organizationId);
      if (response.ok) {
        // Shown at once, even if the re-read below fails.
        onOk?.();
        const data = (await response.json().catch(() => ({}))) as {
          cancelled?: boolean;
        };
        if (data.cancelled === false) {
          // Accepted, declined or expired just before.
          toast.info(
            "There was no open request to cancel. Check the roles below."
          );
        } else {
          toast.success(done);
        }
      } else {
        toast.error(await messageOf(response, failed));
      }
    } catch {
      toast.error(failed);
    } finally {
      await load().catch(() => undefined);
      setWorking(false);
    }
  };

  return {
    pending,
    afterRequest,
    working,
    reload,
    resend: () =>
      act(
        resendOwnershipTransfer,
        "We emailed the request again. The earlier link no longer works.",
        "We could not resend the email. Try again."
      ),
    cancel: () =>
      act(
        cancelOwnershipTransfer,
        "Ownership transfer cancelled. Its link no longer works.",
        "We could not cancel the transfer. Try again.",
        () => setPending(null)
      ),
  };
}
