import { ARN_WILDCARD_DEEP, ARN_WILDCARD_SEGMENT } from "../arn";

/** Capability paths are dotted, unlike resource identifiers which are slashed. */
export const CAPABILITY_SEPARATOR = "." as const;

export const CAPABILITY_WILDCARD_SUFFIX =
  `${CAPABILITY_SEPARATOR}${ARN_WILDCARD_SEGMENT}` as const;

export const CAPABILITY_WILDCARD_DEEP_SUFFIX =
  `${CAPABILITY_SEPARATOR}${ARN_WILDCARD_DEEP}` as const;

/**
 * Every capability the engine understands, keyed by its dotted path.
 *
 * Data-plane leaves describe onchain effects. Control-plane leaves reuse the
 * resource and action names from the Better Auth permission statement so the
 * two systems share one vocabulary rather than competing.
 */
export const Capability = {
  // Data plane: value movement
  ASSET_TRANSFER_NATIVE: "asset.transfer.native",
  ASSET_TRANSFER_TOKEN: "asset.transfer.token",
  ASSET_APPROVE: "asset.approve",
  /** An offchain signature that authorizes value movement: permit, EIP-3009. */
  ASSET_PERMIT: "asset.permit",

  // Data plane: raw contract interaction
  CONTRACT_READ: "contract.read",
  CONTRACT_WRITE: "contract.write",

  // Data plane: protocol semantics
  PROTOCOL_LENDING_SUPPLY: "protocol.lending.supply",
  PROTOCOL_LENDING_WITHDRAW: "protocol.lending.withdraw",
  PROTOCOL_LENDING_BORROW: "protocol.lending.borrow",
  PROTOCOL_LENDING_REPAY: "protocol.lending.repay",
  PROTOCOL_DEX_SWAP: "protocol.dex.swap",
  PROTOCOL_STAKING_STAKE: "protocol.staking.stake",
  PROTOCOL_STAKING_UNSTAKE: "protocol.staking.unstake",

  // Data plane: off-chain effects a workflow can have
  OFFCHAIN_HTTP: "offchain.http",
  OFFCHAIN_NOTIFY: "offchain.notify",
  DATA_QUERY: "data.query",
  /** Halting or resuming an organization's own runs from inside a workflow. */
  RUNTIME_CIRCUIT_BREAKER: "runtime.circuit-breaker",
  /** Organization-scoped workflow state a run can read or write. */
  RUNTIME_STATE_READ: "runtime.state.read",
  RUNTIME_STATE_WRITE: "runtime.state.write",

  // Control plane
  WORKFLOW_CREATE: "workflow.create",
  WORKFLOW_UPDATE: "workflow.update",
  WORKFLOW_DELETE: "workflow.delete",
  WORKFLOW_PUBLISH: "workflow.publish",
  INTEGRATION_CREATE: "integration.create",
  INTEGRATION_UPDATE: "integration.update",
  INTEGRATION_DELETE: "integration.delete",
  WALLET_CREATE: "wallet.create",
  WALLET_UPDATE: "wallet.update",
  WALLET_DELETE: "wallet.delete",
  /**
   * Widening a Safe's onchain permission scope is its own capability.
   *
   * Safe-specific: the managed signer has no role modifier to widen.
   */
  WALLET_ROLE_UPDATE: "wallet.role.update",
  ADDRESSBOOK_CREATE: "addressbook.create",
  ADDRESSBOOK_UPDATE: "addressbook.update",
  ADDRESSBOOK_DELETE: "addressbook.delete",
  MEMBER_INVITE: "member.invite",
  MEMBER_UPDATE: "member.update",
  MEMBER_REMOVE: "member.remove",
  APIKEY_CREATE: "apikey.create",
  APIKEY_DELETE: "apikey.delete",
  /** Editing policy itself. The meta case, and the most sensitive. */
  POLICY_UPDATE: "policy.update",
  PROJECT_CREATE: "project.create",
  PROJECT_UPDATE: "project.update",
  PROJECT_DELETE: "project.delete",
  TAG_CREATE: "tag.create",
  TAG_UPDATE: "tag.update",
  TAG_DELETE: "tag.delete",
  ORG_SETTINGS_UPDATE: "org.settings.update",
  ORG_MFA_ENFORCEMENT_UPDATE: "org.mfa.update",
  ORG_DIGEST_UPDATE: "org.digest.update",
  ORG_ALERTS_UPDATE: "org.alerts.update",
  WALLET_APPROVAL_REQUEST: "wallet.approval.request",
  WALLET_APPROVAL_DECIDE: "wallet.approval.decide",
  AGENT_CONNECTION_REVOKE: "agent.connection.revoke",
  MEMBER_INVITE_ACCEPT: "member.invite.accept",
  EXECUTION_HISTORY_DELETE: "execution.history.delete",
} as const;

export type Capability = (typeof Capability)[keyof typeof Capability];
