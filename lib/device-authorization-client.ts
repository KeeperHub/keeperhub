/**
 * Client side of the CLI login (`kh auth login`): what approving hands out,
 * and the approval itself, which asks for step-up codes first.
 */
import type { StepUpExtra } from "@/lib/wallet/step-up-client";

const CLI_LOGIN_PATH = "/api/user/cli-login";

export type CliLoginDetails = {
  organizationId: string;
  organizationName: string;
  /** "Full access", "Read and write" or "Read only". */
  access: string;
  days: number;
};

export function getCliLogin(): Promise<Response> {
  return fetch(CLI_LOGIN_PATH, { credentials: "include" });
}

export function approveCliLogin(
  userCode: string,
  organizationId: string,
  factors: StepUpExtra
): Promise<Response> {
  return fetch(CLI_LOGIN_PATH, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "include",
    body: JSON.stringify({ ...factors, userCode, organizationId }),
  });
}
