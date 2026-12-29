import "server-only";

import { NextResponse } from "next/server";
import type { DeleteRefusal } from "@/lib/org/delete-organization";
import { SUPPORT_EMAIL } from "@/lib/social-links";

// Every refusal leaves the organization as it was.
const ERRORS: Record<
  DeleteRefusal,
  { message: string; status: number; code: string }
> = {
  NOT_OWNER: {
    message: "Only the organization Owner can delete it.",
    status: 403,
    code: "not_owner",
  },
  HAS_RECORDS: {
    message: `This organization has records that must be kept, so it cannot be deleted yet. Nothing was changed. To stop using it, turn off its workflows, withdraw its funds and cancel its plan. Questions: ${SUPPORT_EMAIL}.`,
    status: 409,
    code: "organization_has_records",
  },
  HAS_WALLET: {
    message: `This organization has a wallet, so it cannot be deleted yet. Nothing was changed. Questions: ${SUPPORT_EMAIL}.`,
    status: 409,
    code: "organization_has_wallet",
  },
  HAS_PLAN: {
    message: `This organization has a paid plan. Cancel it under Billing first. It can be deleted after the paid period ends. Nothing was changed. If you cannot, write to ${SUPPORT_EMAIL}.`,
    status: 409,
    code: "organization_has_plan",
  },
  PLAN_CHANGED: {
    message:
      "The plan of this organization just changed, so it was not deleted. Nothing was changed. Check Billing, then try again.",
    status: 409,
    code: "organization_plan_changed",
  },
  PLAN_UNREADABLE: {
    message:
      "We could not check whether this organization still has a paid plan, so it was not deleted. Nothing was changed. Try again later.",
    status: 503,
    code: "organization_plan_unreadable",
  },
};

export function deleteRefusal(refusal: DeleteRefusal): NextResponse {
  const { message, status, code } = ERRORS[refusal];
  return NextResponse.json({ error: message, code }, { status });
}
