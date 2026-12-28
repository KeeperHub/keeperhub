import {
  holdOrgSwitching,
  reportPageBehind,
} from "@/components/organization/org-switch-runner";
import { authClient } from "@/lib/auth-client";

// The auth client reloads the active organization after these calls; the
// page never leaves its organization, so it is not told about the detour.
const quiet = { disableSignal: true };

type Accepted =
  | { error: { message?: string; code?: string } }
  | { error: null; stayed: boolean };

/**
 * Accepts an invitation and stays in the organization shown: accepting makes
 * the joined one active on the server, so the one before is set again. If
 * that fails, says so with Reload (`stayed` is then false).
 */
export function acceptInvitationHere(
  invitationId: string,
  shownOrgId: string | undefined
): Promise<Accepted> {
  return holdOrgSwitching(async () => {
    const accepted = await authClient.organization.acceptInvitation({
      invitationId,
      fetchOptions: quiet,
    });
    if (accepted.error) {
      return { error: accepted.error };
    }
    if (!shownOrgId) {
      return { error: null, stayed: true };
    }
    const back = await authClient.organization
      .setActive({ organizationId: shownOrgId, fetchOptions: quiet })
      .catch((error: unknown) => ({ error }));
    if (back.error) {
      reportPageBehind(accepted.data.invitation.organizationId, {
        message:
          "Invitation accepted, and you are now in that organization. Reload to show it.",
      });
      return { error: null, stayed: false };
    }
    return { error: null, stayed: true };
  });
}
