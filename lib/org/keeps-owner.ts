import { AsyncLocalStorage } from "node:async_hooks";
import { findInErrorChain } from "@/lib/errors/cause-chain";
import { ErrorCategory, logSystemWarn } from "@/lib/logging";

// No "server-only" here: lib/auth imports it, and tests load lib/auth.
const CONSTRAINT = "member_org_keeps_owner";

export const KEEPS_OWNER_MESSAGE =
  "The organization's Owner just changed, so this change was not made. Check the current roles and try again.";

/** The member_org_keeps_owner trigger's refusal, under any wrappers. */
export function isKeepsOwnerRefusal(error: unknown): boolean {
  return (
    findInErrorChain(error, (candidate) => {
      const link = candidate as {
        code?: unknown;
        constraint_name?: unknown;
        constraint?: unknown;
      };
      return (
        link.code === "23514" &&
        (link.constraint_name === CONSTRAINT || link.constraint === CONSTRAINT)
      );
    }) !== undefined
  );
}

const refusals = new AsyncLocalStorage<{ refused: boolean }>();

/** From better-auth's onAPIError: marks the request the trigger refused. */
export function noteKeepsOwnerRefusal(error: unknown): void {
  const store = refusals.getStore();
  if (store && isKeepsOwnerRefusal(error)) {
    store.refused = true;
    // A role change raced an ownership change: rare, worth seeing.
    logSystemWarn(
      ErrorCategory.DATABASE,
      "[Org] Refused a change that would leave no Owner",
      error
    );
  }
}

/** better-auth answers that refusal with an empty 500; this makes it a 409. */
export async function withKeepsOwnerReply(
  run: () => Promise<Response>
): Promise<Response> {
  const store = { refused: false };
  const response = await refusals.run(store, run);
  if (!store.refused || response.status !== 500) {
    return response;
  }
  return Response.json(
    { code: "ORGANIZATION_MUST_KEEP_OWNER", message: KEEPS_OWNER_MESSAGE },
    { status: 409, headers: { "Cache-Control": "no-store" } }
  );
}
