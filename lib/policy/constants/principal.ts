/** Which half of the system a capability belongs to. */
export const PolicyPlane = {
  /** What a running workflow does onchain. */
  DATA: "data",
  /** What members and agents may change about the organization. */
  CONTROL: "control",
} as const;

export type PolicyPlane = (typeof PolicyPlane)[keyof typeof PolicyPlane];

/**
 * Who is acting. Every decision needs a subject, and today the answer is spread
 * across five different mechanisms; this is the single vocabulary they collapse
 * into.
 */
export const PrincipalKind = {
  /** A signed-in organization member. */
  MEMBER: "member",
  /** An organization-scoped API key. */
  API_KEY: "api_key",
  /** An MCP OAuth token. The principal an agent typically uses. */
  OAUTH: "oauth",
  /** Internal service-to-service call, HMAC authenticated. */
  SERVICE: "service",
  /** Platform operator. Outside org policy by construction. */
  PLATFORM: "platform",
} as const;

export type PrincipalKind = (typeof PrincipalKind)[keyof typeof PrincipalKind];

/**
 * Principal kinds that carry an organization role and are therefore subject to
 * org policy. SERVICE and PLATFORM are not: they are the platform acting on its
 * own behalf and are governed by deployment controls, not by customer policy.
 */
export const ORG_SCOPED_PRINCIPAL_KINDS: readonly PrincipalKind[] = [
  PrincipalKind.MEMBER,
  PrincipalKind.API_KEY,
  PrincipalKind.OAUTH,
] as const;

export function isOrgScopedPrincipalKind(kind: PrincipalKind): boolean {
  return ORG_SCOPED_PRINCIPAL_KINDS.includes(kind);
}

/** Organization roles, ordered. Mirrors the Better Auth role vocabulary. */
export const PolicyRole = {
  /**
   * Reads everything, changes nothing. Carried here so a rule can name one:
   * without it a viewer reaches the engine as a string the vocabulary does not
   * model, and a deny listing every role the editor offers would not match the
   * one role that is defined by not being allowed to act.
   */
  VIEWER: "viewer",
  MEMBER: "member",
  ADMIN: "admin",
  OWNER: "owner",
} as const;

export type PolicyRole = (typeof PolicyRole)[keyof typeof PolicyRole];

const POLICY_ROLES = new Set<string>(Object.values(PolicyRole));

/**
 * The role a stored value names, or nothing when it names none.
 *
 * The role column is plain text and the organization vocabulary has grown
 * before. Casting it and defaulting the misses to a real role reads an unknown
 * principal as a member, which is the one direction a guess must never go, so
 * callers take the nothing and refuse.
 */
export function toPolicyRole(value: unknown): PolicyRole | null {
  return typeof value === "string" && POLICY_ROLES.has(value)
    ? (value as PolicyRole)
    : null;
}

/**
 * Rank for floor comparisons. An unrecognised role yields undefined and is
 * denied, which is the intended fail-closed behaviour for a plain text column.
 */
export const POLICY_ROLE_RANK: Readonly<Record<PolicyRole, number>> = {
  [PolicyRole.VIEWER]: 0,
  [PolicyRole.MEMBER]: 1,
  [PolicyRole.ADMIN]: 2,
  [PolicyRole.OWNER]: 3,
} as const;
