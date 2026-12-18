/**
 * Capabilities that grant authority over the policy system itself.
 *
 * Uniform treatment is the trap here: if every capability is handled the same,
 * a statement permitting "organization changes" quietly permits rewriting the
 * rules that constrain the person making the change. Granting one of these
 * requires an explicit acknowledgement on the document.
 */
export const SELF_REFERENTIAL_PREFIXES: readonly string[] = [
  "policy.",
  "member.",
  "apikey.",
  "addressbook.",
  "wallet.role.",
];

export function isSelfReferential(capability: string): boolean {
  return SELF_REFERENTIAL_PREFIXES.some((p) => capability.startsWith(p));
}
