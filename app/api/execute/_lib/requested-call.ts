/**
 * #2503: the call a direct execution was asked to make, returned on the status
 * response so a caller can compare what executed against what it requested.
 *
 * This is an allowlist, not a redaction. The stored `input` column is a
 * denylist copy (`redactInput` masks four top-level key names and nothing
 * else), `/api/execute/node` stores whatever config its action took, and
 * webhook and HTTP Request actions carry their headers inside that config. The
 * status route only needs `mcp:read` and scopes the row to the organization,
 * not to the key that created it, so returning `input` as stored would let a
 * read-only key read a bearer token another key sent. Only the fields named
 * below ever leave the row, and every other execution type returns `null`.
 *
 * `abi` is left out on purpose: past 100 characters the stored value is a
 * truncated string, not a usable ABI.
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
