/**
 * Core EIP-712 typed-data signing logic shared between the web3
 * sign-typed-data step and any future direct-execution / MCP wrappers.
 *
 * IMPORTANT: This file must NOT contain "use step" or be a step file.
 *
 * Signs with the org's creator EOA, and only the kinds in REVIEWED_KINDS.
 * Payments are signed by the agentic wallet instead (plugins/agent-gateway).
 */
import "server-only";

import { isDeepStrictEqual } from "node:util";
import { TypedDataEncoder, type TypedDataField } from "ethers";
import {
  type EIP712TypedData,
  PolicyBlockedError,
  signTypedDataWithTurnkey,
  TurnkeyUpstreamError,
} from "@/lib/agentic-wallet/sign-typed-data";
import { orgHaltRefusal } from "@/lib/execute/org-halt-gate";
import { toChecksumAddress } from "@/lib/address-utils";
import { ExecutionErrorType } from "@/lib/errors/execution-error-type";
import { getOrganizationWallet } from "@/lib/web3/wallet-helpers";
import { resolveOrganizationContext } from "@/lib/web3/resolve-org-context";

// Cap the typed-data payload. Turnkey rejects oversized payloads anyway;
// catching it here returns a clean ValidationError instead of an opaque
// upstream 502.
const MAX_TYPED_DATA_BYTES = 32 * 1024;

const EIP712_DOMAIN = "EIP712Domain";

type ReviewedKind = {
  domain: Record<string, string>;
  primaryType: string;
  /** With `EIP712Domain`, which the signer is always given. */
  types: Record<string, TypedDataField[]>;
};

/** A Snapshot vote; `choice` depends on the voting system of the proposal. */
const snapshotVote = (choice: string): ReviewedKind => ({
  domain: { name: "snapshot", version: "0.1.4" },
  primaryType: "Vote",
  types: {
    [EIP712_DOMAIN]: [
      { name: "name", type: "string" },
      { name: "version", type: "string" },
    ],
    Vote: [
      { name: "from", type: "string" },
      { name: "space", type: "string" },
      { name: "timestamp", type: "uint64" },
      { name: "proposal", type: "string" },
      { name: "choice", type: choice },
      { name: "reason", type: "string" },
      { name: "app", type: "string" },
      { name: "metadata", type: "string" },
    ],
  },
});

// Everything else is refused. An entry is off chain, names no contract, and
// gives nobody a right over funds or accounts.
const REVIEWED_KINDS: readonly ReviewedKind[] = [
  snapshotVote("uint32"),
  snapshotVote("uint32[]"),
  snapshotVote("string"),
];

type SignTypedDataValidationFailure = {
  success: false;
  code: "VALIDATION";
  error: string;
  errorClass: ExecutionErrorType;
};

const invalid = (error: string): SignTypedDataValidationFailure => ({
  success: false,
  code: "VALIDATION",
  error,
  errorClass: ExecutionErrorType.USER,
});

const MAX_ERROR_FIELD_LEN = 80;

// The caller chooses these names, and they are echoed back in errors that flow
// to execution outputs and logs: strip control characters and cap the length.
function sanitizeForError(value: string): string {
  let cleaned = "";
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    // Drop C0 (0x00-0x1F) and C1 (0x7F-0x9F) control chars.
    if (code >= 0x20 && !(code >= 0x7f && code <= 0x9f)) {
      cleaned += ch;
    }
  }
  return cleaned.length > MAX_ERROR_FIELD_LEN
    ? `${cleaned.slice(0, MAX_ERROR_FIELD_LEN)}...`
    : cleaned;
}

const DIGITS_RE = /^[0-9]+$/;
const MISMATCH = "This Snapshot vote does not match the supported format:";

/**
 * Templates give numbers as text, and JSON has already changed a number that
 * is not a safe integer. Anything else is left for the encoder to refuse.
 */
function readNumber(value: unknown): unknown {
  const number =
    typeof value === "string" && DIGITS_RE.test(value) ? Number(value) : value;
  return Number.isSafeInteger(number) ? number : null;
}

function readValue(type: string, value: unknown): unknown {
  if (!type.startsWith("uint")) {
    return value;
  }
  if (!type.endsWith("[]")) {
    return readNumber(value);
  }
  return Array.isArray(value) ? value.map(readNumber) : null;
}

function isValid(field: TypedDataField, value: unknown): boolean {
  try {
    TypedDataEncoder.hashStruct(
      "Field",
      { Field: [field] },
      { [field.name]: value }
    );
    return true;
  } catch {
    return false;
  }
}

/** The payload to sign, built from the reviewed kind and the caller's message. */
function readReviewed(
  typedData: EIP712TypedData
): EIP712TypedData | SignTypedDataValidationFailure {
  const { domain, types, primaryType, message } = typedData;
  const named = REVIEWED_KINDS.filter(
    (kind) =>
      kind.primaryType === primaryType && kind.domain.name === domain.name
  );
  if (named.length === 0) {
    const name = sanitizeForError(primaryType);
    return invalid(
      `Refusing to sign ${name ? `"${name}"` : "this message"}. This step signs Snapshot votes only. Contact KeeperHub support to ask for another kind.`
    );
  }
  const sameDomain = named.filter((kind) =>
    isDeepStrictEqual(domain, kind.domain)
  );
  if (sameDomain.length === 0) {
    return invalid(`${MISMATCH} check domain.`);
  }
  const kind = sameDomain.find((candidate) =>
    isDeepStrictEqual(
      { [EIP712_DOMAIN]: candidate.types[EIP712_DOMAIN], ...types },
      candidate.types
    )
  );
  if (!kind) {
    return invalid(`${MISMATCH} check types.`);
  }

  const fields = kind.types[kind.primaryType];
  const extra = Object.keys(message).find(
    (key) => !fields.some((field) => field.name === key)
  );
  if (extra !== undefined) {
    return invalid(
      `${MISMATCH} "message.${sanitizeForError(extra)}" is not supported.`
    );
  }
  const checked: Record<string, unknown> = {};
  for (const field of fields) {
    const { name, type } = field;
    if (!Object.hasOwn(message, name)) {
      return invalid(`${MISMATCH} "message.${name}" is missing.`);
    }
    checked[name] = readValue(type, message[name]);
    if (!isValid(field, checked[name])) {
      return invalid(`${MISMATCH} "message.${name}" must be ${type}.`);
    }
  }
  return {
    // Copies, so that nothing later can change the list.
    domain: structuredClone(kind.domain),
    types: structuredClone(kind.types),
    primaryType: kind.primaryType,
    message: checked,
  };
}

export type SignTypedDataCoreInput = {
  /**
   * The EIP-712 typed-data payload. Standard shape:
   *   { domain, types, primaryType, message }
   * Accepted as either a native object (direct/MCP callers) or a JSON
   * string (the workflow UI's `json-editor` field emits this shape via
   * Monaco). Only a kind in REVIEWED_KINDS is signed, from a payload
   * that is built anew.
   */
  typedData: EIP712TypedData | string;
  _context?: {
    executionId?: string;
    organizationId?: string;
    userId?: string;
  };
};

export type SignTypedDataResult =
  | {
      success: true;
      signature: string;
      signer: string;
    }
  | {
      success: false;
      error: string;
      code:
        | "VALIDATION"
        | "NO_WALLET"
        | "POLICY_BLOCKED"
        | "UPSTREAM"
        | "UNKNOWN";
      errorClass?: ExecutionErrorType;
    };

function validateTypedData(typedData: unknown): typedData is EIP712TypedData {
  if (!typedData || typeof typedData !== "object") {
    return false;
  }
  const td = typedData as Record<string, unknown>;
  if (!td.domain || typeof td.domain !== "object") {
    return false;
  }
  if (!td.types || typeof td.types !== "object") {
    return false;
  }
  if (typeof td.primaryType !== "string" || td.primaryType.length === 0) {
    return false;
  }
  if (!td.message || typeof td.message !== "object") {
    return false;
  }
  return true;
}

export async function signTypedDataCore(
  input: SignTypedDataCoreInput
): Promise<SignTypedDataResult> {
  // The `json-editor` UI field emits a JSON string, direct/MCP callers pass a
  // native object. Both become one parsed copy, which is checked and signed.
  let serialized: string;
  let parsed: unknown;
  try {
    serialized =
      typeof input.typedData === "string"
        ? input.typedData
        : JSON.stringify(input.typedData);
    parsed = JSON.parse(serialized);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return invalid(`typedData is not valid JSON: ${detail}`);
  }

  if (!validateTypedData(parsed)) {
    return invalid(
      "typedData must be an object with domain, types, primaryType, and message fields"
    );
  }

  if (serialized.length > MAX_TYPED_DATA_BYTES) {
    return invalid(
      `typedData payload exceeds ${MAX_TYPED_DATA_BYTES}-byte limit (got ${serialized.length})`
    );
  }

  const typedData = readReviewed(parsed);
  if ("success" in typedData) {
    return typedData;
  }

  const ctx = await resolveOrganizationContext(
    {
      executionId: input._context?.executionId,
      organizationId: input._context?.organizationId,
    },
    "[sign-typed-data]",
    "sign-typed-data"
  );
  if (!ctx.success) {
    return {
      success: false,
      code: "NO_WALLET",
      error: ctx.error,
    };
  }
  const { organizationId } = ctx;

  // Nothing is signed while the organization is halted.
  const halted = await orgHaltRefusal(organizationId, "sign-typed-data");
  if (halted) {
    return {
      success: false,
      code: "POLICY_BLOCKED",
      error: halted.error,
      errorClass: halted.errorClass,
    };
  }

  let wallet: { walletAddress: string; turnkeySubOrgId: string | null };
  try {
    wallet = await getOrganizationWallet(organizationId);
  } catch (err) {
    return {
      success: false,
      code: "NO_WALLET",
      error: err instanceof Error ? err.message : "Failed to load organization wallet",
    };
  }

  if (!wallet.turnkeySubOrgId) {
    return {
      success: false,
      code: "NO_WALLET",
      error:
        "Organization wallet is not Turnkey-backed; EIP-712 signing requires a Turnkey wallet",
    };
  }

  const checksummed = toChecksumAddress(wallet.walletAddress);

  try {
    const signature = await signTypedDataWithTurnkey(
      wallet.turnkeySubOrgId,
      checksummed,
      typedData
    );
    return {
      success: true,
      signature,
      signer: checksummed,
    };
  } catch (err) {
    if (err instanceof PolicyBlockedError) {
      return {
        success: false,
        code: "POLICY_BLOCKED",
        error: err.message,
      };
    }
    if (err instanceof TurnkeyUpstreamError) {
      return {
        success: false,
        code: "UPSTREAM",
        error: err.message,
        errorClass: ExecutionErrorType.PROVIDER,
      };
    }
    return {
      success: false,
      code: "UNKNOWN",
      error: err instanceof Error ? err.message : "Signing failed",
    };
  }
}
