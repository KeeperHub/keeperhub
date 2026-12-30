"use client";

import { useRouter } from "next/navigation";
import { useCallback, useState } from "react";
import { toast } from "sonner";
import { switchAwayFrom } from "@/components/organization/switch-away";
import { ApiError, api } from "@/lib/api-client";
import {
  currentActiveOrgId,
  useOrganization,
  useOrganizations,
} from "@/lib/hooks/use-organization";

export type LeaveOrgState = {
  working: boolean;
  leave: () => Promise<void>;
};

/**
 * Leaving an organization. The owner cannot (the server refuses): they transfer
 * ownership first.
 */
export function useLeaveOrg(
  organizationId: string | null,
  organizationName: string
): LeaveOrgState {
  const router = useRouter();
  const { organizations, refetch } = useOrganizations();
  const { switchOrganization } = useOrganization();
  const [working, setWorking] = useState(false);

  // Whatever removed this organization, it is no longer somewhere to be.
  // Leaving the page comes first: the settings provider reconciles the active
  // organization from the URL, so lingering here would switch straight back
  // onto the one that was just removed. Replace rather than push, so back does
  // not return to a page whose organization is gone.
  const afterGone = useCallback(
    async (wasActive: boolean): Promise<void> => {
      router.replace("/settings");
      if (organizationId) {
        await switchAwayFrom({
          removed: { id: organizationId, name: organizationName },
          wasActive,
          organizations,
          done: "Left",
          switchOrganization,
          // From /settings, whether or not the replace above has landed yet.
          // Already on its way to /settings, which needs no organization, so
          // there is no goHome.
          firstFrom: "/settings",
        });
      }
      await refetch();
      router.refresh();
    },
    [
      organizations,
      organizationId,
      organizationName,
      switchOrganization,
      refetch,
      router,
    ]
  );

  const leave = useCallback(async (): Promise<void> => {
    if (!organizationId) {
      return;
    }
    setWorking(true);
    // As it is before leaving, which clears the active org (and has the
    // auth client load it again): the settings page's org is made the
    // active one, but that can still be on its way, or have failed.
    const wasActive = currentActiveOrgId() === organizationId;
    try {
      await api.organization.leave(organizationId);
      await afterGone(wasActive);
    } catch (error) {
      toast.error(
        error instanceof ApiError
          ? error.message
          : "Could not leave the organization"
      );
    } finally {
      setWorking(false);
    }
  }, [organizationId, afterGone]);

  return { leave, working };
}
