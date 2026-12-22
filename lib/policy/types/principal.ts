import type { PolicyRole, PrincipalKind } from "../constants";

/**
 * Who is acting. Org-scoped principals carry a role so the existing role model
 * stays total rather than gaining a second, parallel one; an API key or OAuth
 * grant is assigned a role at creation, defaulting to the least privileged.
 */
export type Principal =
  | {
      kind: typeof PrincipalKind.MEMBER;
      userId: string;
      organizationId: string;
      role: PolicyRole;
    }
  | {
      kind: typeof PrincipalKind.API_KEY;
      apiKeyId: string;
      organizationId: string;
      role: PolicyRole;
      scope?: string;
    }
  | {
      kind: typeof PrincipalKind.OAUTH;
      userId: string;
      organizationId: string;
      role: PolicyRole;
      scope: string;
    }
  | { kind: typeof PrincipalKind.SERVICE; service: string }
  | { kind: typeof PrincipalKind.PLATFORM; operator: string };

/** The organization a principal acts within, when it has one. */
export type PrincipalOrganizationId = string | null;

// ---------------------------------------------------------------------------
// Facts
// ---------------------------------------------------------------------------
