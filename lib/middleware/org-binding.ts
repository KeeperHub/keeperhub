import type { AuthMethod } from "@/lib/middleware/auth-helpers";

/** True when an API key or OAuth token is used against an org other than its own. */
export function isCrossOrgTokenCaller(
  authMethod: AuthMethod,
  callerOrgId: string | null | undefined,
  pathOrgId: string
): boolean {
  return authMethod !== "session" && callerOrgId !== pathOrgId;
}
