import {
  ARN_WILDCARD_DEEP,
  ARN_WILDCARD_SEGMENT,
  ArnSegment,
} from "./constants";
import { parseArn } from "./parse";
import type { ParsedArn } from "./types";

/**
 * True when `pattern` covers `target`.
 *
 * Both are parsed identifiers. A pattern segment matches when its type is equal
 * and its id is equal, `*`, or the pattern ends in `**` at that depth.
 *
 * A pattern with fewer parts than the target only matches when it ends in `**`;
 * otherwise `kh:chain/8453` does not cover
 * `kh:chain/8453/contract/0xabc.../fn/0x11223344`, which keeps the containment
 * hierarchy honest.
 */
export function arnMatches(pattern: ParsedArn, target: ParsedArn): boolean {
  const patternParts = pattern.parts;
  const deep = patternParts.at(-1)?.id === ARN_WILDCARD_DEEP;
  const comparable = deep ? patternParts.slice(0, -1) : patternParts;

  if (!deep && comparable.length !== target.parts.length) {
    return false;
  }
  if (comparable.length > target.parts.length) {
    return false;
  }

  for (const [i, patternPart] of comparable.entries()) {
    const targetPart = target.parts[i];
    if (!targetPart) {
      return false;
    }
    if (patternPart.type !== targetPart.type) {
      return false;
    }
    if (patternPart.id === ARN_WILDCARD_SEGMENT) {
      continue;
    }
    if (patternPart.id !== targetPart.id) {
      return false;
    }
  }

  return true;
}

/** String-level convenience wrapper. Invalid identifiers never match. */
export function arnStringMatches(pattern: string, target: string): boolean {
  const p = parseArn(pattern);
  const t = parseArn(target);
  if (!(p.ok && t.ok)) {
    return false;
  }
  return arnMatches(p.arn, t.arn);
}

/**
 * True when an identifier names concrete onchain state rather than an ontology
 * class. Concrete identifiers are what a decision is evaluated against;
 * abstract ones are expanded to concrete ones when a policy is compiled.
 */
export function isConcreteArn(arn: ParsedArn): boolean {
  const abstractTypes: readonly ArnSegment[] = [
    ArnSegment.PROTOCOL,
    ArnSegment.PROTOCOL_CATEGORY,
    ArnSegment.CLASS,
    ArnSegment.ADDRESSBOOK,
  ];
  return !arn.parts.some((p) => abstractTypes.includes(p.type));
}
