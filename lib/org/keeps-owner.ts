import { AsyncLocalStorage } from "node:async_hooks";
import { isConstraintViolationOn } from "@/lib/db/errors";
import { ErrorCategory, logSystemWarn } from "@/lib/logging";
import { DELETE_LOCK_REPLY, isDeleteLock } from "@/lib/org/delete-lock";

// No "server-only" here: lib/auth imports it, and tests load lib/auth.
const CONSTRAINT = "member_org_keeps_owner";
const CHECK_VIOLATION = "23514";

export const KEEPS_OWNER_MESSAGE =
  "The organization's Owner just changed, so this change was not made. Check the current roles and try again.";

/** The member_org_keeps_owner trigger's refusal, under any wrappers. */
export function isKeepsOwnerRefusal(error: unknown): boolean {
  return isConstraintViolationOn(error, CHECK_VIOLATION, CONSTRAINT);
}

type Reply = { code: string; message: string };

const KEEPS_OWNER_REPLY: Reply = {
  code: "ORGANIZATION_MUST_KEEP_OWNER",
  message: KEEPS_OWNER_MESSAGE,
};

const refusals = new AsyncLocalStorage<{ reply: Reply | null }>();

/** From better-auth's onAPIError: marks the request a trigger refused. */
export function noteKeepsOwnerRefusal(error: unknown): void {
  const store = refusals.getStore();
  if (store && isDeleteLock(error)) {
    store.reply = DELETE_LOCK_REPLY;
  }
  if (store && isKeepsOwnerRefusal(error)) {
    store.reply = KEEPS_OWNER_REPLY;
    // A role change raced an ownership change: rare, worth seeing.
    logSystemWarn(
      ErrorCategory.DATABASE,
      "[Org] Refused a change that would leave no Owner",
      error
    );
  }
}

/** better-auth answers such a refusal with an empty 500; this makes it a 409. */
export async function withKeepsOwnerReply(
  run: () => Promise<Response>
): Promise<Response> {
  const store: { reply: Reply | null } = { reply: null };
  const response = await refusals.run(store, run);
  if (!store.reply || response.status !== 500) {
    return response;
  }
  return Response.json(store.reply, {
    status: 409,
    headers: { "Cache-Control": "no-store" },
  });
}
