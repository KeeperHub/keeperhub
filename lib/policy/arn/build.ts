import {
  ARN_PREFIX,
  ARN_PREFIX_SEPARATOR,
  ARN_SEGMENT_SEPARATOR,
  ARN_SELECTOR_NONE,
  ARN_WILDCARD_DEEP,
  ArnSegment,
} from "./constants";
import type { ArnPart } from "./types";
import { normalizeId } from "./validate";

/** Build a normalized identifier string from parts. */
export function buildArn(parts: readonly ArnPart[], deepTail = false): string {
  const body = parts
    .map((p) => `${p.type}${ARN_SEGMENT_SEPARATOR}${normalizeId(p.type, p.id)}`)
    .join(ARN_SEGMENT_SEPARATOR);
  const tail = deepTail ? `${ARN_SEGMENT_SEPARATOR}${ARN_WILDCARD_DEEP}` : "";
  return `${ARN_PREFIX.RESOURCE}${ARN_PREFIX_SEPARATOR}${body}${tail}`;
}

/** Convenience builder for the canonical onchain call form. */
export function buildContractCallArn(input: {
  chainId: number;
  contractAddress: string;
  selector: string | null;
}): string {
  return buildArn([
    { type: ArnSegment.CHAIN, id: String(input.chainId) },
    { type: ArnSegment.CONTRACT, id: input.contractAddress },
    { type: ArnSegment.FUNCTION, id: input.selector ?? ARN_SELECTOR_NONE },
  ]);
}

export function buildAssetArn(input: {
  chainId: number;
  tokenAddress: string;
}): string {
  return buildArn([
    { type: ArnSegment.CHAIN, id: String(input.chainId) },
    { type: ArnSegment.ASSET, id: input.tokenAddress },
  ]);
}

/** Control-plane resources are flat: one type, one id. */
export function buildResourceArn(type: ArnSegment, id: string): string {
  return buildArn([{ type, id }]);
}
