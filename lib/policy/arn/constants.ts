/**
 * The resource identifier grammar.
 *
 * Two namespaces. The organization is implicit, since policies are org-scoped,
 * so it never appears in an identifier.
 *
 *   cap:<dotted.path>                  what is being done  (see ./capabilities)
 *   kh:<type>/<id>[/<type>/<id>...]    what it is done to  (this file)
 *
 * The canonical form for an onchain call is:
 *
 *   kh:chain/8453/contract/0xa238.../fn/0x617ba037
 *
 * Functions are identified by SELECTOR, never by signature. The selector is what
 * is actually on the wire; the signing-time check holds only {to, data, value}
 * with no ABI, so it can key on nothing else. Signature strings are also
 * ambiguous across parameter names, tuple expansion and whitespace, and every
 * normalization difference is a rule that silently stops matching. A signature
 * is an authoring and display form, converted to a selector when a policy is
 * compiled.
 *
 * Attributes are conditions, never path segments. `kh:workflow/*` plus a
 * `workflowTag` condition, not `kh:workflow/*\/tag/production`, so the path stays
 * a pure containment hierarchy and `**` keeps a single meaning.
 */

/** Namespace prefixes. */
export const ARN_PREFIX = {
  RESOURCE: "kh",
  CAPABILITY: "cap",
} as const;

export const ARN_SEGMENT_SEPARATOR = "/" as const;
export const ARN_PREFIX_SEPARATOR = ":" as const;

/** Matches exactly one segment. */
export const ARN_WILDCARD_SEGMENT = "*" as const;
/** Matches any number of remaining segments, including zero. */
export const ARN_WILDCARD_DEEP = "**" as const;

/**
 * Sentinel for a call carrying no calldata, such as a bare native transfer.
 * Leaving that case undefined is a gap rather than a sensible default.
 */
export const ARN_SELECTOR_NONE = "none" as const;

/** Segment types that may appear in a resource identifier. */
export const ArnSegment = {
  // Concrete, onchain
  CHAIN: "chain",
  CONTRACT: "contract",
  FUNCTION: "fn",
  ASSET: "asset",
  // Abstract, resolved through the ontology to concrete identifiers
  PROTOCOL: "protocol",
  PROTOCOL_CATEGORY: "protocolCategory",
  CLASS: "class",
  COUNTERPARTY: "counterparty",
  ADDRESSBOOK: "addressbook",
  // Control plane
  WORKFLOW: "workflow",
  INTEGRATION: "integration",
  WALLET: "wallet",
  MEMBER: "member",
  APIKEY: "apikey",
  POLICY: "policy",
  PROJECT: "project",
  TAG: "tag",
  ORGANIZATION: "organization",
  EXECUTION: "execution",
  AGENT_CONNECTION: "agentconnection",
  INVITATION: "invitation",
} as const;

export type ArnSegment = (typeof ArnSegment)[keyof typeof ArnSegment];

const ARN_SEGMENT_VALUES: readonly string[] = Object.values(ArnSegment);

export function isArnSegment(value: string): value is ArnSegment {
  return ARN_SEGMENT_VALUES.includes(value);
}

/**
 * Segments that carry an address and are therefore lowercased on parse, so
 * matching at decision time is a plain string compare with no case handling.
 */
export const ADDRESS_SEGMENTS: readonly ArnSegment[] = [
  ArnSegment.CONTRACT,
  ArnSegment.ASSET,
  ArnSegment.COUNTERPARTY,
  ArnSegment.WALLET,
] as const;
