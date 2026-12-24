import { ExecutionErrorType } from "@/lib/errors/execution-error-type";
import { OrgHaltedError } from "@/lib/execute/org-halted-error";
import { isOrgRpcError } from "../engine/org-rpc-error";

/**
 * Failover exhausted against the chain's private-mempool relay (Flashbots
 * Protect and friends), with every attempt failing on transport.
 *
 * Every other endpoint we route to is one we run: chain defaults point at
 * env-configured infrastructure, so their failures are ours to answer for and
 * stay `system`. The relay is a pointer we configure and a node we do not
 * operate, which makes it a third-party dependency.
 *
 * `errorClass` lets the step that catches this hand the executor an
 * authoritative classification instead of leaving the message classifier to
 * infer one from prose, which reads every `RPC failed ...` string as a
 * platform fault.
 */
export class RpcRelayTransportError extends Error {
  override readonly name = "RpcRelayTransportError" as const;
  readonly errorClass = ExecutionErrorType.EXTERNAL;
}

/**
 * The step asked for the private relay and none is usable on its chain (no
 * relay, or one serving another chain). Refused before anything is sent.
 */
export class PrivateRelayUnavailableError extends Error {
  override readonly name = "PrivateRelayUnavailableError" as const;
  readonly errorClass = ExecutionErrorType.USER;
}

/** A `sendMode` that names no mode: refused rather than sent as Normal. */
export class InvalidSendModeError extends Error {
  override readonly name = "InvalidSendModeError" as const;
  readonly errorClass = ExecutionErrorType.USER;
}

/** An RPC endpoint answered with a 3xx: redirects are never followed. */
export class RpcRedirectError extends Error {
  override readonly name = "RpcRedirectError" as const;
}

export const RPC_REDIRECT_MESSAGE =
  "RPC endpoint answered with a redirect, which is not followed";

/** Every endpoint tried was the organization's own and it redirected. */
export class RpcUserEndpointError extends Error {
  override readonly name = "RpcUserEndpointError" as const;
  readonly errorClass = ExecutionErrorType.USER;
}

/**
 * The fault domain a relay, Send as or organization endpoint failure
 * declares, or undefined for anything else (the caller keeps its own
 * classification). A failure on an organization's own endpoints is external.
 */
export function rpcRelayErrorClass(
  error: unknown
): ExecutionErrorType | undefined {
  if (
    error instanceof RpcRelayTransportError ||
    error instanceof PrivateRelayUnavailableError ||
    error instanceof InvalidSendModeError ||
    error instanceof RpcUserEndpointError ||
    error instanceof OrgHaltedError
  ) {
    return error.errorClass;
  }
  return isOrgRpcError(error) ? ExecutionErrorType.EXTERNAL : undefined;
}

/**
 * `{ errorClass }` when the error declares one, for a step that wraps an RPC
 * error in its own message: the class survives the new text.
 */
export function declaredErrorClass(error: unknown): {
  errorClass?: ExecutionErrorType;
} {
  const errorClass = rpcRelayErrorClass(error);
  return errorClass ? { errorClass } : {};
}
