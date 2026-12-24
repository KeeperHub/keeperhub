import "server-only";

import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { ExecutionErrorType } from "@/lib/errors/execution-error-type";
import {
  isOrgHalted,
  ORG_HALTED_REASON,
} from "@/lib/execute/org-circuit-breaker";
import { HttpStatus } from "@/lib/http-status";
import { ErrorCategory, logSecurityEvent, logSystemError } from "@/lib/logging";

export type OrgHaltRefusal = {
  success: false;
  error: string;
  errorClass: ExecutionErrorType;
  broadcastAttempted: false;
};

/**
 * Refuses a send while the organization's circuit breaker is engaged. The value
 * reservation reads the breaker too, but only for native value: a token
 * transfer, an approval or a plain contract write reserves nothing. Call it
 * right before the send, after any wait for the wallet. Fails closed.
 */
export async function orgHaltRefusal(
  organizationId: string,
  surface: string
): Promise<OrgHaltRefusal | undefined> {
  try {
    if (!(await isOrgHalted(db, organizationId))) {
      return;
    }
  } catch (error) {
    logSystemError(
      ErrorCategory.DATABASE,
      "[Circuit Breaker] Could not read the breaker before a send",
      error,
      { surface }
    );
    return refusal(
      "Refused: could not check your organization's circuit breaker. Try again.",
      ExecutionErrorType.SYSTEM
    );
  }
  logSecurityEvent("org_circuit_breaker_blocked", { organizationId, surface });
  return refusal(ORG_HALTED_REASON, ExecutionErrorType.USER);
}

function refusal(
  error: string,
  errorClass: ExecutionErrorType
): OrgHaltRefusal {
  return { success: false, error, errorClass, broadcastAttempted: false };
}

/** The API answer: 403 while halted, 503 when the breaker could not be read. */
export function orgHaltAnswer(refusal: {
  error: string;
  errorClass: ExecutionErrorType;
}): NextResponse {
  return refusal.errorClass === ExecutionErrorType.USER
    ? NextResponse.json(
        { error: refusal.error, code: "halted" },
        { status: HttpStatus.FORBIDDEN }
      )
    : NextResponse.json(
        { error: refusal.error, code: "halt-unknown" },
        { status: HttpStatus.SERVICE_UNAVAILABLE }
      );
}
