/** Every action name the security audit log records. */
export const AUDIT_ACTIONS = {
  accountDeactivated: "account.deactivated",
  accountReactivated: "account.reactivated",
  agenticWalletApprovalDenied: "agentic_wallet.approval_denied",
  agenticWalletApprovalGranted: "agentic_wallet.approval_granted",
  agenticWalletHmacRotated: "agentic_wallet.hmac_rotated",
  agenticWalletLinked: "agentic_wallet.linked",
  agenticWalletSigned: "agentic_wallet.signed",
  apiKeyCreated: "api_key.created",
  apiKeyRevoked: "api_key.revoked",
  backupCodesRegenerated: "backup_codes.regenerated",
  emailChanged: "email.changed",
  integrationCreated: "integration.created",
  integrationDeleted: "integration.deleted",
  integrationUpdated: "integration.updated",
  mcpConnectionCreated: "mcp_connection.created",
  mcpConnectionRevoked: "mcp_connection.revoked",
  mcpMemberScopeChanged: "mcp_member_scope.changed",
  mcpPolicyUpdated: "mcp_policy.updated",
  memberInvitationCancelled: "member.invitation_cancelled",
  memberInvited: "member.invited",
  memberJoinUndone: "member.join_undone",
  memberJoined: "member.joined",
  memberLeft: "member.left",
  memberRemoved: "member.removed",
  memberRoleChanged: "member.role_changed",
  orgCircuitBreakerReset: "org.circuit_breaker.reset",
  orgDeactivated: "org.deactivated",
  orgDeleted: "org.deleted",
  orgCreditClosed: "org.credit_closed",
  orgDeleteAllowed: "org.delete_allowed",
  orgDeleteBlocked: "org.delete_blocked",
  orgDeleteCancelled: "org.delete_cancelled",
  orgDeleteEnded: "org.delete_ended",
  orgDeleteGivenUp: "org.delete_given_up",
  orgDeleteHeldBack: "org.delete_held_back",
  orgDeleteRequested: "org.delete_requested",
  orgErased: "org.erased",
  orgRestored: "org.restored",
  orgDigestSettingsChanged: "org.digest_settings_changed",
  orgFailureAlertTested: "org.failure_alert_tested",
  orgFailureAlertsChanged: "org.failure_alerts_changed",
  orgRpcConfigCreated: "org.rpc_config_created",
  orgRpcConfigDeleted: "org.rpc_config_deleted",
  orgRpcConfigUpdated: "org.rpc_config_updated",
  orgRpcPolicyChanged: "org.rpc_policy_changed",
  orgFailureAlertsPaused: "org.failure_alerts_paused",
  orgFailureAlertsResumed: "org.failure_alerts_resumed",
  orgMfaEnforcementChanged: "org.mfa_enforcement_changed",
  orgOwnershipTransferCancelled: "org.ownership_transfer_cancelled",
  orgOwnershipTransferDeclined: "org.ownership_transfer_declined",
  orgOwnershipTransferRequested: "org.ownership_transfer_requested",
  orgOwnershipTransferResent: "org.ownership_transfer_resent",
  orgOwnershipTransferred: "org.ownership_transferred",
  orgReactivated: "org.reactivated",
  orgUpdated: "org.updated",
  orgApiKeyCreated: "org_api_key.created",
  orgApiKeyRevoked: "org_api_key.revoked",
  orgWalletCreated: "org_wallet.created",
  passwordChanged: "password.changed",
  passwordReset: "password.reset",
  paygCapsUpdated: "payg.caps_updated",
  projectCreated: "project.created",
  projectDeleted: "project.deleted",
  projectUpdated: "project.updated",
  publicTagCreated: "public_tag.created",
  safeRoleInstalled: "safe_role.installed",
  safeRoleUpdated: "safe_role.updated",
  safeRoleAllowanceCreated: "safe_role_allowance.created",
  safeRoleAllowanceRevoked: "safe_role_allowance.revoked",
  safeRoleAllowanceUpdated: "safe_role_allowance.updated",
  sessionCreated: "session.created",
  sessionRevoked: "session.revoked",
  stepUpEmailAdded: "step_up_email.added",
  stepUpEmailRemoved: "step_up_email.removed",
  subscriptionCancelRequested: "subscription.cancel_requested",
  subscriptionCanceled: "subscription.canceled",
  subscriptionChangeRequested: "subscription.change_requested",
  subscriptionCheckoutStarted: "subscription.checkout_started",
  subscriptionPlanChanged: "subscription.plan_changed",
  tagCreated: "tag.created",
  tagDeleted: "tag.deleted",
  tagUpdated: "tag.updated",
  tempoHeldPaymentBroadcast: "tempo_held_payment.broadcast",
  tempoHeldPaymentCanceled: "tempo_held_payment.canceled",
  tempoHeldPaymentCreated: "tempo_held_payment.created",
  totpDisabled: "totp.disabled",
  totpEnrolled: "totp.enrolled",
  userDisplayNameUpdated: "user.display_name_updated",
  walletFundsWithdrawn: "wallet.funds_withdrawn",
  walletPrivateKeyExported: "wallet.private_key_exported",
  workflowCreated: "workflow.created",
  workflowDeactivated: "workflow.deactivated",
  workflowDeleted: "workflow.deleted",
  workflowDisabledByFailureAlerts: "workflow.disabled_by_failure_alerts",
  workflowFailureAlertsChanged: "workflow.failure_alerts_changed",
  workflowFailureAlertsPaused: "workflow.failure_alerts_paused",
  workflowFailureAlertsResumed: "workflow.failure_alerts_resumed",
  workflowListed: "workflow.listed",
  workflowListingUpdated: "workflow.listing_updated",
  workflowReactivated: "workflow.reactivated",
  workflowUnlisted: "workflow.unlisted",
  workflowUpdated: "workflow.updated",
} as const;

export type AuditAction = (typeof AUDIT_ACTIONS)[keyof typeof AUDIT_ACTIONS];

/** Every kind of resource an audit event can point at. */
export const AUDIT_RESOURCE_TYPES = {
  agenticWallet: "agentic_wallet",
  apiKey: "api_key",
  integration: "integration",
  invitation: "invitation",
  mcpConnection: "mcp_connection",
  mcpMemberScope: "mcp_member_scope",
  mcpPolicy: "mcp_policy",
  member: "member",
  orgApiKey: "org_api_key",
  orgWallet: "org_wallet",
  organization: "organization",
  organizationRpcChainPolicy: "organization_rpc_chain_policy",
  organizationRpcConfig: "organization_rpc_config",
  project: "project",
  publicTag: "public_tag",
  safe: "safe",
  session: "session",
  subscription: "subscription",
  tag: "tag",
  tempoHeldPayment: "tempo_held_payment",
  user: "user",
  wallet: "wallet",
  workflow: "workflow",
} as const;

export type AuditResourceType =
  (typeof AUDIT_RESOURCE_TYPES)[keyof typeof AUDIT_RESOURCE_TYPES];

export type AuditActionKind = "add" | "remove" | "change";

export type AuditActionDescription = {
  phrase: string;
  kind: AuditActionKind;
};

/**
 * Human-readable descriptions for security audit-log `action` values, used by
 * the activity feed. `phrase` completes "{actor} ___" (e.g. "created an API
 * key"); `kind` drives the row icon/color (add = green, remove = red, change =
 * amber). Any action not listed falls back to a humanized dotted name.
 */
const ACTION_MAP: Partial<Record<AuditAction, AuditActionDescription>> = {
  [AUDIT_ACTIONS.apiKeyCreated]: { phrase: "created an API key", kind: "add" },
  [AUDIT_ACTIONS.apiKeyRevoked]: {
    phrase: "revoked an API key",
    kind: "remove",
  },
  [AUDIT_ACTIONS.orgApiKeyCreated]: {
    phrase: "created an org API key",
    kind: "add",
  },
  [AUDIT_ACTIONS.orgApiKeyRevoked]: {
    phrase: "revoked an org API key",
    kind: "remove",
  },
  [AUDIT_ACTIONS.passwordChanged]: {
    phrase: "changed their password",
    kind: "change",
  },
  [AUDIT_ACTIONS.passwordReset]: {
    phrase: "reset their password",
    kind: "change",
  },
  [AUDIT_ACTIONS.emailChanged]: {
    phrase: "changed their email",
    kind: "change",
  },
  [AUDIT_ACTIONS.accountDeactivated]: {
    phrase: "deactivated the account",
    kind: "remove",
  },
  [AUDIT_ACTIONS.sessionRevoked]: {
    phrase: "revoked a session",
    kind: "remove",
  },
  [AUDIT_ACTIONS.totpEnrolled]: {
    phrase: "enabled two-factor auth",
    kind: "add",
  },
  [AUDIT_ACTIONS.totpDisabled]: {
    phrase: "disabled two-factor auth",
    kind: "remove",
  },
  [AUDIT_ACTIONS.backupCodesRegenerated]: {
    phrase: "regenerated backup codes",
    kind: "change",
  },
  [AUDIT_ACTIONS.integrationCreated]: {
    phrase: "added an integration",
    kind: "add",
  },
  [AUDIT_ACTIONS.integrationUpdated]: {
    phrase: "updated an integration",
    kind: "change",
  },
  [AUDIT_ACTIONS.integrationDeleted]: {
    phrase: "removed an integration",
    kind: "remove",
  },
  [AUDIT_ACTIONS.workflowCreated]: {
    phrase: "created a workflow",
    kind: "add",
  },
  [AUDIT_ACTIONS.workflowUpdated]: {
    phrase: "updated a workflow",
    kind: "change",
  },
  [AUDIT_ACTIONS.workflowDeleted]: {
    phrase: "deleted a workflow",
    kind: "remove",
  },
  [AUDIT_ACTIONS.workflowListed]: { phrase: "listed a workflow", kind: "add" },
  [AUDIT_ACTIONS.workflowUnlisted]: {
    phrase: "unlisted a workflow",
    kind: "remove",
  },
  [AUDIT_ACTIONS.workflowListingUpdated]: {
    phrase: "updated a workflow listing",
    kind: "change",
  },
  [AUDIT_ACTIONS.subscriptionPlanChanged]: {
    phrase: "changed the plan",
    kind: "change",
  },
  [AUDIT_ACTIONS.subscriptionCanceled]: {
    phrase: "canceled the subscription",
    kind: "remove",
  },
  [AUDIT_ACTIONS.subscriptionChangeRequested]: {
    phrase: "requested a plan change",
    kind: "change",
  },
  [AUDIT_ACTIONS.subscriptionCancelRequested]: {
    phrase: "requested cancellation",
    kind: "change",
  },
  [AUDIT_ACTIONS.subscriptionCheckoutStarted]: {
    phrase: "started checkout",
    kind: "change",
  },
  [AUDIT_ACTIONS.sessionCreated]: { phrase: "signed in", kind: "add" },
  [AUDIT_ACTIONS.workflowDeactivated]: {
    phrase: "deactivated a workflow",
    kind: "remove",
  },
  [AUDIT_ACTIONS.workflowReactivated]: {
    phrase: "reactivated a workflow",
    kind: "add",
  },
  [AUDIT_ACTIONS.agenticWalletSigned]: {
    phrase: "signed a wallet operation",
    kind: "change",
  },
  [AUDIT_ACTIONS.agenticWalletLinked]: {
    phrase: "linked a wallet",
    kind: "add",
  },
  [AUDIT_ACTIONS.walletFundsWithdrawn]: {
    phrase: "withdrew funds",
    kind: "change",
  },
  [AUDIT_ACTIONS.safeRoleInstalled]: {
    phrase: "installed Safe roles",
    kind: "add",
  },
  [AUDIT_ACTIONS.safeRoleUpdated]: {
    phrase: "updated Safe roles",
    kind: "change",
  },
  [AUDIT_ACTIONS.safeRoleAllowanceCreated]: {
    phrase: "set a spending allowance",
    kind: "add",
  },
  [AUDIT_ACTIONS.safeRoleAllowanceUpdated]: {
    phrase: "updated a spending allowance",
    kind: "change",
  },
  [AUDIT_ACTIONS.safeRoleAllowanceRevoked]: {
    phrase: "revoked a spending allowance",
    kind: "remove",
  },
  [AUDIT_ACTIONS.orgWalletCreated]: {
    phrase: "created an org wallet",
    kind: "add",
  },
  [AUDIT_ACTIONS.agenticWalletHmacRotated]: {
    phrase: "rotated a wallet signing key",
    kind: "change",
  },
  [AUDIT_ACTIONS.agenticWalletApprovalGranted]: {
    phrase: "approved a wallet action",
    kind: "add",
  },
  [AUDIT_ACTIONS.agenticWalletApprovalDenied]: {
    phrase: "rejected a wallet action",
    kind: "remove",
  },
  [AUDIT_ACTIONS.walletPrivateKeyExported]: {
    phrase: "exported a wallet private key",
    kind: "change",
  },
  [AUDIT_ACTIONS.orgUpdated]: {
    phrase: "updated the organization",
    kind: "change",
  },
  [AUDIT_ACTIONS.orgDeactivated]: {
    phrase: "deactivated the organization",
    kind: "remove",
  },
  [AUDIT_ACTIONS.orgDeleted]: {
    phrase: "deleted the organization",
    kind: "remove",
  },
  [AUDIT_ACTIONS.orgCreditClosed]: {
    phrase: "closed the pay-as-you-go credit of the organization",
    kind: "remove",
  },
  [AUDIT_ACTIONS.orgDeleteAllowed]: {
    phrase: "allowed deletes of the organization again",
    kind: "change",
  },
  [AUDIT_ACTIONS.orgDeleteBlocked]: {
    phrase: "blocked deletes of the organization",
    kind: "change",
  },
  [AUDIT_ACTIONS.orgDeleteCancelled]: {
    phrase: "cancelled the delete of the organization",
    kind: "change",
  },
  [AUDIT_ACTIONS.orgDeleteEnded]: {
    phrase: "ended the delete of the organization",
    kind: "change",
  },
  [AUDIT_ACTIONS.orgDeleteGivenUp]: {
    phrase: "gave up the delete of the organization",
    kind: "change",
  },
  [AUDIT_ACTIONS.orgDeleteHeldBack]: {
    phrase: "held back the delete of the organization",
    kind: "change",
  },
  [AUDIT_ACTIONS.orgDeleteRequested]: {
    phrase: "asked to delete the organization",
    kind: "remove",
  },
  [AUDIT_ACTIONS.orgErased]: {
    phrase: "erased the data of the organization",
    kind: "remove",
  },
  [AUDIT_ACTIONS.orgRestored]: {
    phrase: "restored the organization",
    kind: "add",
  },
  [AUDIT_ACTIONS.orgReactivated]: {
    phrase: "reactivated the organization",
    kind: "add",
  },
  [AUDIT_ACTIONS.orgDigestSettingsChanged]: {
    phrase: "changed execution-digest settings",
    kind: "change",
  },
  [AUDIT_ACTIONS.orgFailureAlertsChanged]: {
    phrase: "changed workflow failure notifications",
    kind: "change",
  },
  [AUDIT_ACTIONS.orgFailureAlertsPaused]: {
    phrase: "paused failure alerts for the organization",
    kind: "change",
  },
  [AUDIT_ACTIONS.orgFailureAlertsResumed]: {
    phrase: "resumed failure alerts for the organization",
    kind: "change",
  },
  [AUDIT_ACTIONS.orgFailureAlertTested]: {
    phrase: "tested a failure notification channel",
    kind: "change",
  },
  [AUDIT_ACTIONS.workflowFailureAlertsChanged]: {
    phrase: "changed a workflow's failure notifications",
    kind: "change",
  },
  [AUDIT_ACTIONS.workflowFailureAlertsPaused]: {
    phrase: "paused a workflow's failure alerts",
    kind: "change",
  },
  [AUDIT_ACTIONS.workflowFailureAlertsResumed]: {
    phrase: "resumed a workflow's failure alerts",
    kind: "change",
  },
  [AUDIT_ACTIONS.workflowDisabledByFailureAlerts]: {
    phrase:
      "turned a workflow off after repeated failures or running out of funds",
    kind: "change",
  },
  [AUDIT_ACTIONS.accountReactivated]: {
    phrase: "reactivated the account",
    kind: "add",
  },
  [AUDIT_ACTIONS.memberInvited]: { phrase: "invited a member", kind: "add" },
  [AUDIT_ACTIONS.memberInvitationCancelled]: {
    phrase: "cancelled an invitation",
    kind: "remove",
  },
  [AUDIT_ACTIONS.memberJoined]: {
    phrase: "joined the organization",
    kind: "add",
  },
  [AUDIT_ACTIONS.memberJoinUndone]: {
    phrase: "could not join because the owner was deactivated",
    kind: "remove",
  },
  [AUDIT_ACTIONS.memberLeft]: {
    phrase: "left the organization",
    kind: "remove",
  },
  [AUDIT_ACTIONS.memberRemoved]: { phrase: "removed a member", kind: "remove" },
  [AUDIT_ACTIONS.orgOwnershipTransferRequested]: {
    phrase: "asked an admin to become the owner",
    kind: "change",
  },
  [AUDIT_ACTIONS.orgOwnershipTransferResent]: {
    phrase: "resent an ownership request",
    kind: "change",
  },
  [AUDIT_ACTIONS.orgOwnershipTransferCancelled]: {
    phrase: "cancelled an ownership transfer",
    kind: "change",
  },
  [AUDIT_ACTIONS.orgOwnershipTransferDeclined]: {
    phrase: "declined to become the owner",
    kind: "change",
  },
  [AUDIT_ACTIONS.orgOwnershipTransferred]: {
    phrase: "accepted ownership of the organization",
    kind: "change",
  },
  [AUDIT_ACTIONS.memberRoleChanged]: {
    phrase: "changed a member's role",
    kind: "change",
  },
  [AUDIT_ACTIONS.projectCreated]: { phrase: "created a project", kind: "add" },
  [AUDIT_ACTIONS.projectUpdated]: {
    phrase: "updated a project",
    kind: "change",
  },
  [AUDIT_ACTIONS.projectDeleted]: {
    phrase: "deleted a project",
    kind: "remove",
  },
  [AUDIT_ACTIONS.tagCreated]: { phrase: "created a tag", kind: "add" },
  [AUDIT_ACTIONS.tagUpdated]: { phrase: "updated a tag", kind: "change" },
  [AUDIT_ACTIONS.tagDeleted]: { phrase: "deleted a tag", kind: "remove" },
  [AUDIT_ACTIONS.publicTagCreated]: {
    phrase: "created a public tag",
    kind: "add",
  },
  [AUDIT_ACTIONS.mcpConnectionCreated]: {
    phrase: "connected an AI agent",
    kind: "add",
  },
  [AUDIT_ACTIONS.mcpConnectionRevoked]: {
    phrase: "disconnected an AI agent",
    kind: "remove",
  },
  [AUDIT_ACTIONS.mcpMemberScopeChanged]: {
    phrase: "changed what a member's AI agents may do",
    kind: "change",
  },
  [AUDIT_ACTIONS.mcpPolicyUpdated]: {
    phrase: "changed the organization's AI agent limit",
    kind: "change",
  },
};

const DELIMITERS = /[._]/g;

function humanizeFallback(action: string): string {
  // "some.unknown_action" -> "some unknown action"
  return action.replace(DELIMITERS, " ").trim();
}

export function describeAuditAction(action: string): AuditActionDescription {
  return (
    ACTION_MAP[action as AuditAction] ?? {
      phrase: humanizeFallback(action),
      kind: "change",
    }
  );
}
