import "server-only";

import { NextResponse } from "next/server";
import type { TransferOwnershipError } from "@/lib/org/transfer-ownership";

export type TransferRefusal = TransferOwnershipError | "TARGET_UNREACHABLE";

// Every refusal leaves the roles as they were.
const ERRORS: Record<
  TransferRefusal,
  { message: string; status: number; code: string }
> = {
  NOT_MEMBER: {
    message: "You are not a member of this organization.",
    status: 403,
    code: "not_member",
  },
  NOT_OWNER: {
    message: "Only the organization owner can transfer ownership.",
    status: 403,
    code: "not_owner",
  },
  TARGET_IS_SELF: {
    message: "You are already the Owner of this organization.",
    status: 400,
    code: "target_is_self",
  },
  TARGET_NOT_FOUND: {
    message:
      "That member is no longer in this organization, so nothing changed. You are still the Owner.",
    status: 404,
    code: "target_not_found",
  },
  TARGET_NOT_ADMIN: {
    message:
      "That member is no longer an Admin, so nothing changed. Only an Admin can become the Owner.",
    status: 409,
    code: "target_not_admin",
  },
  TARGET_DEACTIVATED: {
    message:
      "That member's account is deactivated, so nothing changed. A deactivated account cannot own the organization.",
    status: 409,
    code: "target_deactivated",
  },
  TARGET_UNREACHABLE: {
    message:
      "We cannot email that Admin: their account has no verified email address. Ask them to verify one (wallet accounts add an email under Account security), then try again.",
    status: 409,
    code: "target_unreachable",
  },
};

export function refusal(error: TransferRefusal): NextResponse {
  const { message, status, code } = ERRORS[error];
  return NextResponse.json({ error: message, code }, { status });
}

/** The request email did not go out; the request was not kept. */
export const emailFailed = (): NextResponse =>
  NextResponse.json(
    {
      error: "We could not send the email. Try again in a minute.",
      code: "email_send_failed",
    },
    { status: 503 }
  );

const asString = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

export type StepUpFactors = {
  code?: string;
  emailOtp?: string;
  signature?: string;
};

/** The JSON body's fields, and the step-up factors in it. */
export async function readFields(
  request: Request
): Promise<{ fields: Record<string, unknown>; factors: StepUpFactors }> {
  const body: unknown = await request.json().catch(() => null);
  const fields =
    typeof body === "object" && body !== null
      ? (body as Record<string, unknown>)
      : {};
  return {
    fields,
    factors: {
      code: asString(fields.code),
      emailOtp: asString(fields.emailOtp),
      signature: asString(fields.signature),
    },
  };
}

export { asString };
