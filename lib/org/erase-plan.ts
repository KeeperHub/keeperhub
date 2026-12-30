/**
 * What happens to every table when a deleted organization's data is erased.
 * A test fails for a table that is in none of the lists.
 */

/** Erased by their organization. The order matters where one refers to another. */
export const ERASED_BY_ORGANIZATION = [
  "address_book_entry",
  "alert_deliveries",
  "alert_email_usage",
  "alert_incidents",
  "alert_methods",
  "alert_overrides",
  "alert_settings",
  "execution_quota_notifications",
  "execution_retention_progress",
  "idempotency_records",
  "integrations",
  "invitation",
  "key_export_codes",
  "mcp_oauth_auth_codes",
  "mcp_oauth_clients",
  "mcp_oauth_refresh_tokens",
  "mcp_scope_epochs",
  "member",
  "org_value_reservations",
  "organization_api_keys",
  "organization_delete_request",
  "organization_rpc_chain_policy",
  "organization_rpc_configs",
  "organization_rpc_usage_hourly",
  "organization_spend_caps",
  "organization_tokens",
  "ownership_transfer_request",
  "payg_config",
  "projects",
  "tags",
  "tempo_held_payments",
  "workflow_execution_digest_settings",
] as const;

/** Erased by their workflow, also for a workflow whose row must stay. */
export const ERASED_BY_WORKFLOW = [
  "alert_queue",
  "feedback",
  "pyth_trigger_checkpoints",
  "workflow_history",
  "workflow_public_tags",
  "workflow_ratings",
  "workflow_schedules",
  "workflow_state",
] as const;

/** Erased with their run, also for a run whose row must stay. */
export const ERASED_BY_RUN = [
  "workflow_execution_logs",
  "workflow_step_claims",
] as const;

/** Rows a payment refers to stay, emptied; the others are erased. */
export const ERASED_UNLESS_PAID = [
  "direct_executions",
  "workflow_executions",
  "workflows",
] as const;

/** Erased by the address of the organization's wallets. */
export const ERASED_BY_WALLET = [
  "pending_transactions",
  "wallet_locks",
] as const;

/** Erased together with the row they belong to. */
export const ERASED_WITH_PARENT = ["integration_grants"] as const;

/** Stays, and why. */
export const KEPT = {
  organization: "its ID, name and dates",
  security_audit_log: "kept 730 days",
  organization_wallets: "money can still arrive",
  safe_wallets: "money can still arrive",
  safe_roles: "the rights set in a Safe that stays",
  safe_role_allowances: "the rights set in a Safe that stays",
  safe_role_direct_rules: "the rights set in a Safe that stays",
  safe_role_protocols: "the rights set in a Safe that stays",
  gas_sponsorship_delegations: "the state of a wallet that stays",
  organization_subscriptions: "billing",
  execution_usage_periods: "billing",
  overage_billing_records: "billing",
  execution_debt: "billing",
  payg_payments: "billing",
  workflow_payments: "billing",
  gas_credit_allocations: "billing",
  gas_credit_usage: "billing",
  gas_sponsorship_monthly: "billing",
  billing_events: "billing",
} as const;

/** Belongs to a person, to KeeperHub or to nobody, never to an organization. */
export const NOT_OF_AN_ORGANIZATION = [
  "accounts",
  "agent_registrations",
  "agentic_wallet_credits",
  "agentic_wallet_daily_spend",
  "agentic_wallet_hmac_secrets",
  "agentic_wallet_rate_limits",
  "agentic_wallets",
  "alert_heartbeat",
  "api_keys",
  "beta_access_requests",
  // Has no organization and is deleted after days, long before an erase.
  "builder_bundle_traces",
  "builder_coverage",
  "chains",
  "device_code",
  "explorer_configs",
  "internal_service_hmac_secrets",
  "organization_rpc_usage_reports",
  "platform_switches",
  "public_tags",
  "scan_results",
  "sessions",
  "supported_tokens",
  "two_factor",
  "user_rpc_preferences",
  "user_trusted_countries",
  "user_trusted_devices",
  "user_trusted_ips",
  "users",
  "verifications",
  "wallet_address",
  "wallet_approval_requests",
] as const;
