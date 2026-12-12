import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { type AccountKind, classifyAccountKind } from "@/lib/auth/account-kind";
import { db } from "@/lib/db";
import { users } from "@/lib/db/schema";
import { checkWalletOrgMfaCompliance } from "@/lib/mfa/org-mfa-enforcement";
import { STEP_UP_CODE } from "@/lib/mfa/step-up-policy";
import { requireStepUp, stepUpErrorResponse } from "@/lib/mfa/wallet-step-up";
import { getOrgRole } from "@/lib/security/org-role";

/**
 * One authorization guard for every sensitive action. It replaces the scattered
 * requireOwnerWithMfa / requireAdminOrOwnerWithMfa / requireMfaEnrolled /
 * requireDualFactor stacks so the account-type branching lives in exactly one
 * ordered pipeline:
 *
 *   0. classify account kind (wallet / oauth / email / anonymous)
 *   1. reject anonymous
 *   2. role floor (org-scoped actions only)
 *   3. non-wallet enrollment + session step-up (wallet accounts are exempt;
 *      their signature is the factor, proven in stage 5)
 *   4. wallet org-MFA enforcement compliance
 *   5. the action step-up challenge via the unchanged requireStepUp
 *      (wallet -> signature + opted-in factors; email/oauth -> dual factor)
 *
 * Failures return a ready NextResponse reproducing the exact status + `code`
 * the previous guards emitted, so callers stay one-liners and the client
 * challenge handling keeps working byte-for-byte.
 */

export type RoleFloor = "none" | "member" | "admin" | "owner";

export type AuthorizeSession = {
  user: { id: string; email: string | null; name?: string | null };
  session: Record<string, unknown>;
};

type AuthorizeArgs = {
  session: AuthorizeSession;
  action: string;
  roleFloor: RoleFloor;
  organizationId?: string | null;
  body: { code?: string; emailOtp?: string; signature?: string };
  headers: Headers;
  /** Lines the wallet signature also covers (wallet accounts). */
  details?: readonly string[];
  /** A refusal the route already knows (wrong id, not allowed for this
   * wallet): answered after the role and MFA checks, before the challenge. */
  refusal?: NextResponse;
};

export type AuthorizeResult =
  | { ok: true; session: AuthorizeSession; accountKind: AccountKind }
  | { ok: false; response: NextResponse };

const ROLE_RANK: Record<string, number> = { member: 1, admin: 2, owner: 3 };

function deny(
  status: number,
  code: string,
  error: string
): { ok: false; response: NextResponse } {
  return {
    ok: false,
    response: NextResponse.json({ error, code }, { status }),
  };
}

export async function hasTwoFactor(userId: string): Promise<boolean> {
  const [row] = await db
    .select({ twoFactorEnabled: users.twoFactorEnabled })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return row?.twoFactorEnabled === true;
}

function roleFloorDenial(roleFloor: RoleFloor): {
  ok: false;
  response: NextResponse;
} {
  if (roleFloor === "owner") {
    return deny(
      403,
      "not_owner",
      "Only organization owners can perform this action"
    );
  }
  if (roleFloor === "admin") {
    return deny(
      403,
      "not_admin_or_owner",
      "Only organization admins and owners can perform this action"
    );
  }
  return deny(
    403,
    "insufficient_role",
    "You do not have permission to perform this action"
  );
}

/** A session still waiting on its second factor: refused before a route's
 * own change checks. Null once fully signed in. */
export function secondFactorPending(
  session: AuthorizeSession
): NextResponse | null {
  const sess = session.session as { requiresMfa?: boolean | null };
  return sess.requiresMfa === true
    ? deny(403, "mfa_pending", MFA_PENDING_MESSAGE).response
    : null;
}

const MFA_PENDING_MESSAGE = "Complete step-up verification before this action";

export async function authorizeAction(
  args: AuthorizeArgs
): Promise<AuthorizeResult> {
  const { session, action, roleFloor, body, headers } = args;
  const { user } = session;
  const sess = session.session as {
    requiresMfa?: boolean | null;
    activeOrganizationId?: string | null;
  };

  // Stage 0: account kind.
  const accountKind = classifyAccountKind({
    email: user.email,
    name: user.name,
    isAnonymous: (user as { isAnonymous?: boolean | null }).isAnonymous,
  });

  // Stage 1: anonymous accounts cannot perform gated actions.
  if (accountKind === "anonymous") {
    return deny(
      403,
      "anonymous_forbidden",
      "Anonymous users cannot perform this action"
    );
  }

  // Stage 2: role floor (org-scoped actions only).
  if (roleFloor !== "none") {
    if (!args.organizationId) {
      return deny(400, "no_active_organization", "No active organization");
    }
    const role = await getOrgRole(user.id, args.organizationId);
    const rank = role ? ROLE_RANK[role] : undefined;
    if (rank === undefined || rank < ROLE_RANK[roleFloor]) {
      return roleFloorDenial(roleFloor);
    }
  }
  // Stage 3: non-wallet enrollment + session step-up. Wallet accounts are
  // exempt -- their signature is the factor, enforced in stage 5.
  if (accountKind !== "wallet") {
    if (sess.requiresMfa === true) {
      return deny(403, "mfa_pending", MFA_PENDING_MESSAGE);
    }
    if (!(await hasTwoFactor(user.id))) {
      return deny(
        403,
        STEP_UP_CODE.MFA_NOT_ENROLLED,
        "Enable two-factor authentication on your account before this action"
      );
    }
  }

  // Stage 4: wallet org-MFA enforcement compliance.
  if (accountKind === "wallet") {
    const compliance = await checkWalletOrgMfaCompliance({
      userId: user.id,
      activeOrganizationId: args.organizationId ?? sess.activeOrganizationId,
    });
    if (!compliance.compliant) {
      return deny(
        403,
        "org_mfa_enrollment_required",
        "Your organization requires two-factor authentication. Add a second factor to continue."
      );
    }
  }

  // The session is fully signed in: the route's known refusal, before any
  // code or signature is used up.
  if (args.refusal) {
    return { ok: false, response: args.refusal };
  }

  // Stage 5: the action step-up challenge, surfaced unchanged.
  const stepUp = await requireStepUp({
    userId: user.id,
    email: user.email ?? "",
    action,
    code: body.code,
    emailOtp: body.emailOtp,
    signature: body.signature,
    headers,
    details: args.details,
  });
  if (!stepUp.ok) {
    return { ok: false, response: stepUpErrorResponse(stepUp) };
  }

  return { ok: true, session, accountKind };
}
