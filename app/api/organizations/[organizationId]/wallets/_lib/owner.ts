import "server-only";

import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { isWalletEmail } from "@/lib/auth/wallet-constants";
import { db } from "@/lib/db";
import { organization } from "@/lib/db/schema";
import {
  resolveRequiredFactors,
  STEP_UP_ACTIONS,
  type StepUpFactor,
} from "@/lib/mfa/step-up-policy";
import {
  AUTHENTICATOR_REQUIRED,
  stepUpErrorResponse,
} from "@/lib/mfa/wallet-step-up";
import { personLabel } from "@/lib/org/person-label";
import { unauthorized } from "@/lib/org/transfer-errors";
import { WALLET_ERROR } from "@/lib/org-wallets/constants";
import type {
  OwnerContext,
  WalletErrorCode,
  WalletRefused,
} from "@/lib/org-wallets/types";
import { getOrgRole } from "@/lib/security/org-role";

const STATUS: Record<WalletErrorCode, number> = {
  [WALLET_ERROR.FEATURE_OFF]: 403,
  [WALLET_ERROR.NOT_ENTERPRISE]: 403,
  [WALLET_ERROR.PLAN_UNKNOWN]: 503,
  [WALLET_ERROR.ORG_HALTED]: 409,
  [WALLET_ERROR.AT_CAP]: 409,
  [WALLET_ERROR.NO_PRIMARY]: 409,
  [WALLET_ERROR.LABEL_INVALID]: 400,
  [WALLET_ERROR.LABEL_TAKEN]: 409,
  [WALLET_ERROR.EMAIL_INVALID]: 400,
  [WALLET_ERROR.EMAIL_TAKEN]: 409,
  [WALLET_ERROR.REQUEST_LIMIT]: 429,
  [WALLET_ERROR.REQUEST_NOT_FOUND]: 404,
  [WALLET_ERROR.REQUEST_EXPIRED]: 410,
  [WALLET_ERROR.CODE_INVALID]: 400,
  [WALLET_ERROR.CODE_EXPIRED]: 410,
  [WALLET_ERROR.CODE_TRIES_USED]: 429,
  [WALLET_ERROR.RESEND_LIMIT]: 429,
  [WALLET_ERROR.EMAIL_SEND_FAILED]: 503,
  [WALLET_ERROR.WALLET_NOT_FOUND]: 404,
  [WALLET_ERROR.CREATE_FAILED]: 503,
  [WALLET_ERROR.REQUEST_CONFLICT]: 409,
  [WALLET_ERROR.REQUEST_USED]: 409,
  [WALLET_ERROR.CREATE_PENDING]: 409,
  [WALLET_ERROR.NOT_OWNER]: 403,
  [WALLET_ERROR.FORBIDDEN]: 403,
  [WALLET_ERROR.NOT_MANAGER]: 403,
  [WALLET_ERROR.WORKFLOW_NOT_FOUND]: 404,
  [WALLET_ERROR.FALLBACK_SAME]: 400,
  [WALLET_ERROR.SAFE_SENDER]: 409,
  [WALLET_ERROR.WALLET_LOCKED]: 403,
  [WALLET_ERROR.RUN_WALLET_GONE]: 409,
};

/** Fields a refusal may carry besides the error. */
type RefusalExtras = {
  ownerFactors?: StepUpFactor[];
};

export function walletRefusal(
  refused: WalletRefused,
  extras: RefusalExtras = {}
): NextResponse {
  return NextResponse.json(
    {
      error: refused.message,
      code: refused.code,
      ...(refused.requestId === undefined
        ? {}
        : { requestId: refused.requestId, ...extras }),
      ...(refused.walletId === undefined ? {} : { walletId: refused.walletId }),
    },
    { status: STATUS[refused.code] }
  );
}

type Session = NonNullable<Awaited<ReturnType<typeof auth.api.getSession>>>;

type OwnerFound = {
  ok: true;
  session: Session;
  owner: OwnerContext;
  /** What the owner check asks this account for. */
  ownerFactors: StepUpFactor[];
};

type OwnerMissing = {
  ok: false;
  response: NextResponse;
};

/** A browser session of this org's Owner; API keys and tokens are refused. */
export async function requireOwnerSession(
  request: Request,
  organizationId: string
): Promise<OwnerFound | OwnerMissing> {
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session?.user?.id) {
    return { ok: false, response: unauthorized("Sign in to continue.") };
  }
  const role = await getOrgRole(session.user.id, organizationId);
  if (role !== "owner") {
    return {
      ok: false,
      response: NextResponse.json(
        {
          error: "Only an owner of the organization can add or rename wallets.",
          code: WALLET_ERROR.NOT_OWNER,
        },
        { status: 403 }
      ),
    };
  }
  const [org] = await db
    .select({ name: organization.name })
    .from(organization)
    .where(eq(organization.id, organizationId))
    .limit(1);
  return {
    ok: true,
    session,
    owner: {
      organizationId,
      organizationName: org?.name ?? "your organization",
      ownerUserId: session.user.id,
      ownerLabel: personLabel(session.user, "The organization owner"),
    },
    ownerFactors: resolveRequiredFactors({
      isWalletUser: isWalletEmail(session.user.email ?? ""),
      enrolled: { wallet: true, totp: true, email: false },
      action: STEP_UP_ACTIONS.walletCreate,
    }),
  };
}

/** Owners without an authenticator set one up before any code is emailed. */
export function authenticatorMissing(): NextResponse {
  return stepUpErrorResponse(AUTHENTICATOR_REQUIRED);
}

/** The part after "@", for audit rows and alerts that must not hold the inbox. */
export function emailDomainOf(email: unknown): string {
  if (typeof email !== "string") {
    return "";
  }
  const clean = email.trim().toLowerCase();
  return clean.slice(clean.lastIndexOf("@") + 1);
}
