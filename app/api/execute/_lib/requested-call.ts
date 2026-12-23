/**
 * An allowlist, not a pass-through: the stored `input` of a node execution can
 * carry request headers. `abi` is left out because the stored copy is truncated.
 */

export type RequestedContractCall = {
  chainId: unknown;
  network: unknown;
  contractAddress: unknown;
  functionName: unknown;
  functionArgs: unknown;
  value: unknown;
};

export type RequestedTransfer = {
  chainId: unknown;
  network: unknown;
  recipientAddress: unknown;
  tokenAddress: unknown;
  amount: unknown;
};

export type RequestedCall = RequestedContractCall | RequestedTransfer;

const REQUESTED_CALL_FIELDS = {
  "contract-call": [
    "chainId",
    "network",
    "contractAddress",
    "functionName",
    "functionArgs",
    "value",
  ],
  transfer: [
    "chainId",
    "network",
    "recipientAddress",
    "tokenAddress",
    "amount",
  ],
} as const satisfies Record<string, readonly string[]>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Builds the `requestedCall` field from a direct execution's type and stored
 * input. Every allowlisted key is always present, `null` when the request did
 * not carry it, so the shape per type is fixed.
 */
export function buildRequestedCall(
  type: string,
  input: unknown
): RequestedCall | null {
  if (!Object.hasOwn(REQUESTED_CALL_FIELDS, type)) {
    return null;
  }
  if (!isRecord(input)) {
    return null;
  }

  const fields =
    REQUESTED_CALL_FIELDS[type as keyof typeof REQUESTED_CALL_FIELDS];
  const requested: Record<string, unknown> = {};
  for (const field of fields) {
    requested[field] = input[field] ?? null;
  }
  return requested as RequestedCall;
}
