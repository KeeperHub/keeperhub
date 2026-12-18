import type { PolicyCompileError } from "../types";

export type Ctx = {
  policyId: string;
  errors: PolicyCompileError[];
};

export function fail(ctx: Ctx, message: string, sid?: string): void {
  ctx.errors.push({ policyId: ctx.policyId, sid, message });
}
