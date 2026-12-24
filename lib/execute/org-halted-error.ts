import type { ExecutionErrorType } from "@/lib/errors/execution-error-type";

/** A send refused by the circuit breaker, for code that reports by throwing. */
export class OrgHaltedError extends Error {
  override readonly name = "OrgHaltedError" as const;
  readonly errorClass: ExecutionErrorType;

  constructor(refusal: { error: string; errorClass: ExecutionErrorType }) {
    super(refusal.error);
    this.errorClass = refusal.errorClass;
  }
}
