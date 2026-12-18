import { buildArn } from "./build";
import {
  ARN_PREFIX,
  ARN_PREFIX_SEPARATOR,
  ARN_SEGMENT_SEPARATOR,
  ARN_WILDCARD_DEEP,
  ArnSegment,
  isArnSegment,
} from "./constants";
import type { ArnParseResult, ArnPart } from "./types";
import { normalizeId } from "./validate";

/**
 * Parse and normalize a resource identifier. Returns a discriminated result
 * rather than throwing, so a malformed policy surfaces as a compile error the
 * author can act on rather than an exception at evaluation time.
 */
export function parseArn(value: string): ArnParseResult {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: "Identifier is empty" };
  }

  const prefixIdx = trimmed.indexOf(ARN_PREFIX_SEPARATOR);
  if (prefixIdx === -1) {
    return {
      ok: false,
      error: `Identifier must start with "${ARN_PREFIX.RESOURCE}${ARN_PREFIX_SEPARATOR}"`,
    };
  }

  const prefix = trimmed.slice(0, prefixIdx);
  if (prefix !== ARN_PREFIX.RESOURCE) {
    return {
      ok: false,
      error: `Unknown identifier prefix "${prefix}", expected "${ARN_PREFIX.RESOURCE}"`,
    };
  }

  const body = trimmed.slice(prefixIdx + 1);
  const segments = body.split(ARN_SEGMENT_SEPARATOR);

  // A trailing "**" stands alone rather than pairing with a type.
  const hasDeepTail = segments.at(-1) === ARN_WILDCARD_DEEP;
  const paired = hasDeepTail ? segments.slice(0, -1) : segments;

  if (paired.length % 2 !== 0) {
    return {
      ok: false,
      error: `Identifier must be <type>/<id> pairs, optionally ending in "${ARN_WILDCARD_DEEP}"`,
    };
  }

  const parts: ArnPart[] = [];
  for (let i = 0; i < paired.length; i += 2) {
    const type = paired[i];
    const id = paired[i + 1];
    if (!(type && id)) {
      return { ok: false, error: "Identifier contains an empty segment" };
    }
    if (!isArnSegment(type)) {
      return { ok: false, error: `Unknown segment type "${type}"` };
    }
    parts.push({ type, id: normalizeId(type, id) });
  }

  if (hasDeepTail) {
    parts.push({
      type: ArnSegment.CHAIN,
      id: ARN_WILDCARD_DEEP,
    });
  }

  const normalized = buildArn(
    hasDeepTail ? parts.slice(0, -1) : parts,
    hasDeepTail
  );

  return { ok: true, arn: { parts, value: normalized } };
}
