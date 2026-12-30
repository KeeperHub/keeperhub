import "server-only";

import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { isWalletEmail } from "@/lib/auth/wallet-constants";
import { HttpStatus } from "@/lib/http-status";
import {
  type AuthorizeSession,
  factorDenial,
} from "@/lib/middleware/authorize-action";
import { deleteRefusal } from "@/lib/org/delete-errors";
import { deleteLimiter } from "@/lib/org/delete-limit";
import { unauthorized } from "@/lib/org/transfer-errors";
import { OrgRoles } from "@/lib/organization/role-label";
import { getOrgRole } from "@/lib/security/org-role";

export type DeletionContext = { params: Promise<{ organizationId: string }> };

type Checked =
  | { ok: false; response: NextResponse }
  | { ok: true; organizationId: string; session: AuthorizeSession };

/**
 * The Owner, from a session that passed every sign-in step. Anybody else
 * learns nothing about the organization. Counts against the limit.
 */
export async function checkOwner(
  request: Request,
  context: DeletionContext,
  limiter: typeof deleteLimiter | null = deleteLimiter
): Promise<Checked> {
  const { organizationId } = await context.params;
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session?.user?.id) {
    return { ok: false, response: unauthorized() };
  }
  if ((await getOrgRole(session.user.id, organizationId)) !== OrgRoles.OWNER) {
    return { ok: false, response: deleteRefusal("NOT_OWNER") };
  }
  const { requiresMfa } = session.session as { requiresMfa?: boolean | null };
  if (requiresMfa === true && !isWalletEmail(session.user.email)) {
    const denial = await factorDenial(session, organizationId);
    if (denial) {
      return { ok: false, response: denial };
    }
  }
  const rate = limiter?.check(session.user.id);
  if (rate && !rate.allowed) {
    return {
      ok: false,
      response: NextResponse.json(
        {
          error: "Too many attempts. Wait and try again.",
          code: "rate_limited",
        },
        {
          status: HttpStatus.TOO_MANY_REQUESTS,
          headers: { "Retry-After": String(rate.retryAfter) },
        }
      ),
    };
  }
  return { ok: true, organizationId, session };
}
