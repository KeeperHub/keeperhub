export const AT_NODE = "runs the workflow engine, governed at the node check";
/** Signing is governed at the signer, which every path reaches. */
export const AT_SIGNER = "moves value, governed at the signing check";
export const PERSONAL = "a person's own account, not an organization resource";
export const PLATFORM = "platform operator surface, above organization policy";
export const READ_ONLY = "changes nothing an organization owns";
/**
 * The one place policy deliberately does not reach.
 *
 * A rule that could refuse a policy edit can be written so that no one can undo
 * it, and the organization is locked out of its own guardrails for good. Owner
 * plus an audit record is the bar here instead, which is the exception the
 * model names rather than an oversight.
 */
export const POLICY_ESCAPE_HATCH =
  "editing policy stays reachable by the owner, or a bad rule locks an organization out of its own rules";
/**
 * Reached before there is an organization answerable for the wallet, which is
 * recorded at link time. Policy is written by an organization, so there is
 * nobody to ask yet.
 */
export const NO_ORGANIZATION_YET =
  "runs before the wallet belongs to an organization, so no rule can reach it";
