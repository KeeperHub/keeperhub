import {
  holdOrgSwitching,
  reportPageBehind,
} from "@/components/organization/org-switch-runner";
import { authClient } from "@/lib/auth-client";

// The auth client reloads the active organization after these calls; the
// page never leaves its organization, so it is not told about the detour.
const quiet = { disableSignal: true };

type Accepted = {
  error: { message?: string; code?: string } | null;
  /** False when the page no longer shows the server's organization. */
  stayed: boolean;
};

/** Whether the shown organization is active again on the server. */
async function goBack(
  shownOrgId: string,
  joinedOrgId: string,
  accepted: boolean
): Promise<boolean> {
  const { error } = await authClient.organization
    .setActive({ organizationId: shownOrgId, fetchOptions: quiet })
    .catch((failure: unknown) => ({ error: failure }));
  if (!error) {
    return true;
  }
  reportPageBehind(joinedOrgId, {
    message: `${accepted ? "Invitation accepted, but this" : "This"} page may be out of date. Reload to continue.`,
  });
  return false;
}

/**
 * Accepts an invitation and stays in the organization shown. Accepting makes
 * the joined one active on the server, sometimes also when it then fails, so
 * the shown one is always set again. If that fails, offers Reload.
 */
export function acceptInvitationHere(
  invitation: { id: string; organizationId: string },
  shownOrgId: string | undefined
): Promise<Accepted> {
  return holdOrgSwitching(async () => {
    const back = (accepted: boolean): Promise<boolean> =>
      shownOrgId
        ? goBack(shownOrgId, invitation.organizationId, accepted)
        : Promise.resolve(true);
    try {
      const { error } = await authClient.organization.acceptInvitation({
        invitationId: invitation.id,
        fetchOptions: quiet,
      });
      return { error, stayed: await back(!error) };
    } catch (failure) {
      await back(false);
      throw failure;
    }
  });
}
