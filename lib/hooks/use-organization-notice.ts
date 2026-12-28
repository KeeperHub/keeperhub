"use client";

import { useEffect, useState } from "react";
import { getOrganizationNotice } from "@/lib/api-client";
import type { OrganizationNotice } from "@/lib/org/delete-request-types";

const ASK_AGAIN_MS = 5 * 60_000;
const listeners = new Set<() => void>();

/** Asks again at once, after something about it changed here. */
export function refreshOrganizationNotice(): void {
  for (const ask of listeners) {
    ask();
  }
}

/**
 * The open delete request of the organization, or that it is stopped. A failed
 * read keeps what was shown: this must not vanish on a bad connection.
 */
export function useOrganizationNotice(
  organizationId: string | null | undefined
): OrganizationNotice | null {
  const [found, setFound] = useState<{
    organizationId: string;
    notice: OrganizationNotice;
  } | null>(null);

  useEffect(() => {
    if (!organizationId) {
      return;
    }
    // Only the latest answer counts: an older one can come last.
    let latest = 0;
    const ask = (): void => {
      latest += 1;
      const ticket = latest;
      getOrganizationNotice(organizationId).then((notice) => {
        if (notice && ticket === latest) {
          setFound({ organizationId, notice });
        }
      });
    };
    ask();
    listeners.add(ask);
    window.addEventListener("focus", ask);
    const timer = window.setInterval(ask, ASK_AGAIN_MS);
    return () => {
      latest = -1;
      listeners.delete(ask);
      window.removeEventListener("focus", ask);
      window.clearInterval(timer);
    };
  }, [organizationId]);

  return found && found.organizationId === organizationId ? found.notice : null;
}
