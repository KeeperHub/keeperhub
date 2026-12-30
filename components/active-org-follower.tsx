"use client";

import { useEffect } from "react";
import { authClient } from "@/lib/auth-client";
import {
  isSwitchingOrganization,
  useOrganization,
} from "@/lib/hooks/use-organization";

/** The organization the server's session is on, or null when it cannot tell. */
async function sessionOrgId(): Promise<string | null> {
  const { data } = await authClient.getSession();
  const session = data?.session as
    | { activeOrganizationId?: string | null }
    | undefined;
  return session?.activeOrganizationId ?? null;
}

/**
 * Keeps this tab on the organization the server's session is on. A switch in
 * another tab or on another device moves the session, and every request then
 * runs as that organization while this tab still shows the old one. When the
 * tab comes back into view it checks, and follows the switch the same way a
 * switch from its own menu does.
 *
 * Mounted once, next to OrgDataSync, so one check runs per focus.
 */
export function ActiveOrgFollower(): null {
  const { organization, followOrganization } = useOrganization();
  const shownId = organization?.id ?? null;

  useEffect(() => {
    if (!shownId) {
      return;
    }
    let checking = false;
    const check = async (): Promise<void> => {
      if (
        checking ||
        document.visibilityState !== "visible" ||
        isSwitchingOrganization()
      ) {
        return;
      }
      checking = true;
      try {
        const serverId = await sessionOrgId();
        if (serverId && serverId !== shownId && !isSwitchingOrganization()) {
          await followOrganization(serverId);
        }
      } catch (error) {
        console.error("[ActiveOrgFollower] Could not check the session", error);
      } finally {
        checking = false;
      }
    };
    const onChange = (): void => {
      check().catch(() => undefined);
    };
    window.addEventListener("focus", onChange);
    document.addEventListener("visibilitychange", onChange);
    return () => {
      window.removeEventListener("focus", onChange);
      document.removeEventListener("visibilitychange", onChange);
    };
  }, [shownId, followOrganization]);

  return null;
}
