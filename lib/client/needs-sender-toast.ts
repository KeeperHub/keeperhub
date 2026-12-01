"use client";

import { toast } from "sonner";
import { authClient } from "@/lib/auth-client";
import { isAnonymousUser } from "@/lib/is-anonymous";
import {
  type StepNeedingSender,
  stepsNeedingSenderNotice,
} from "@/lib/workflow/copy-safe-connections";

// Read at toast time: a Hub copy may have signed in anonymously just before.
async function isAnonymousSession(): Promise<boolean> {
  const { data, error } = await authClient.getSession();
  if (error) {
    return false;
  }
  return data?.user.isAnonymous === true || isAnonymousUser(data?.user);
}

/** After a copy or import, names the steps that need a sender; stays until closed. */
export function toastStepsNeedingSender(copy: {
  stepsNeedingSender?: readonly StepNeedingSender[];
}): void {
  // A response from a server without the list names nothing.
  const steps = copy.stepsNeedingSender ?? [];
  if (steps.length === 0) {
    return;
  }
  // Not awaited by callers: the toast follows the session read on its own.
  isAnonymousSession()
    .catch(() => false)
    .then((anonymous) => {
      const notice = stepsNeedingSenderNotice(steps, { anonymous });
      if (notice !== null) {
        toast.warning(notice, {
          closeButton: true,
          duration: Number.POSITIVE_INFINITY,
        });
      }
    })
    .catch(() => {
      // A toast that cannot show is dropped, never an unhandled rejection.
    });
}
