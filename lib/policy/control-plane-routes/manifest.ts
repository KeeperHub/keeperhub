import { ArnSegment } from "../arn";
import { Capability } from "../capabilities";
import {
  all,
  creates,
  governed,
  ungoverned,
  unmapped,
  unroutable,
  workflowRef,
} from "./classify";
import {
  AT_NODE,
  AT_SIGNER,
  NO_ORGANIZATION_YET,
  PERSONAL,
  PLATFORM,
  POLICY_ESCAPE_HATCH,
  READ_ONLY,
} from "./reasons";
import type { HttpMutation, RouteGovernance } from "./types";

export const CONTROL_PLANE_ROUTES: Readonly<
  Record<string, Partial<Record<HttpMutation, RouteGovernance>>>
> = {
  "/api/[...slug]": all(unroutable("the 404 handler for unclaimed paths")),

  "/api/address-book": {
    // The address is the resource, so a rule can name which counterparties may
    // be added rather than only whether anyone may add one.
    POST: governed(Capability.ADDRESSBOOK_CREATE, {
      type: ArnSegment.ADDRESSBOOK,
      bodyField: "address",
    }),
  },
  "/api/address-book/[entryId]": {
    PATCH: governed(Capability.ADDRESSBOOK_UPDATE, {
      type: ArnSegment.ADDRESSBOOK,
      param: "entryId",
    }),
    DELETE: governed(Capability.ADDRESSBOOK_DELETE, {
      type: ArnSegment.ADDRESSBOOK,
      param: "entryId",
    }),
  },

  // Written by the platform's own collector, not by anybody's organization.
  "/api/internal/rpc-usage": { POST: ungoverned(PLATFORM) },
  "/api/admin/orgs/[orgId]/activate": { POST: ungoverned(PLATFORM) },
  "/api/admin/orgs/[orgId]/deactivate": { POST: ungoverned(PLATFORM) },
  "/api/admin/users/[userId]/activate": { POST: ungoverned(PLATFORM) },
  "/api/admin/users/[userId]/deactivate": { POST: ungoverned(PLATFORM) },
  "/api/admin/workflows/[workflowId]/activate": { POST: ungoverned(PLATFORM) },
  "/api/admin/workflows/[workflowId]/deactivate": {
    POST: ungoverned(PLATFORM),
  },

  "/api/agentic-wallet/[id]/approve": {
    POST: unmapped(
      "approving a wallet request resolves its principal through authorizeAction rather than a gated resolver, so the gate never runs on it"
    ),
  },
  "/api/agentic-wallet/[id]/reject": {
    POST: unmapped(
      "approving a wallet request resolves its principal through authorizeAction rather than a gated resolver, so the gate never runs on it"
    ),
  },
  "/api/agentic-wallet/approval-request": {
    POST: unmapped(
      "raising a wallet request resolves its principal through authorizeAction rather than a gated resolver, so the gate never runs on it"
    ),
  },
  // Signs a transaction to the reputation registry, so it is governed where
  // it signs rather than here.
  "/api/agentic-wallet/feedback": { POST: ungoverned(AT_SIGNER) },
  "/api/agentic-wallet/link": { POST: ungoverned(NO_ORGANIZATION_YET) },
  "/api/agentic-wallet/provision": {
    POST: ungoverned(NO_ORGANIZATION_YET),
  },
  "/api/agentic-wallet/rotate-hmac": {
    POST: ungoverned(NO_ORGANIZATION_YET),
  },
  "/api/agentic-wallet/sign": { POST: ungoverned(AT_SIGNER) },

  "/api/ai/generate": { POST: ungoverned("drafts a document, saves nothing") },

  // A `wfb_` key belongs to a person and is used to fire their own webhook
  // triggers. The organization credential is /api/keys, which is governed.
  "/api/api-keys": { POST: ungoverned(PERSONAL) },
  "/api/api-keys/[keyId]": { DELETE: ungoverned(PERSONAL) },
  "/api/keys": { POST: creates(Capability.APIKEY_CREATE, ArnSegment.APIKEY) },
  "/api/keys/[keyId]": {
    DELETE: governed(Capability.APIKEY_DELETE, {
      type: ArnSegment.APIKEY,
      param: "keyId",
    }),
  },

  "/api/auth/[...all]": all(ungoverned("authentication itself")),
  "/api/auth/finish-credential-signup": {
    POST: ungoverned("authentication itself"),
  },
  "/api/auth/oauth-mfa-finalize": { POST: ungoverned("authentication itself") },
  "/api/auth/scan-intent": { POST: ungoverned("authentication itself") },
  "/api/auth/signup-conflict": { POST: ungoverned("authentication itself") },
  "/api/auth/strict-signin": { POST: ungoverned("authentication itself") },
  "/api/auth/strict-signin/start": {
    POST: ungoverned("authentication itself"),
  },
  "/api/auth/template-intent": { POST: ungoverned("authentication itself") },

  "/api/billing/cancel": { POST: ungoverned("billing, not an org resource") },
  "/api/billing/checkout": { POST: ungoverned("billing, not an org resource") },
  "/api/billing/debt-scan": {
    POST: ungoverned("billing, not an org resource"),
  },
  "/api/billing/overage": { POST: ungoverned("billing, not an org resource") },
  "/api/billing/payg": { POST: ungoverned("billing, not an org resource") },
  "/api/billing/portal": { POST: ungoverned("billing, not an org resource") },
  "/api/billing/preview-proration": { POST: ungoverned(READ_ONLY) },
  "/api/billing/webhooks/stripe": {
    POST: ungoverned("inbound provider webhook"),
  },

  "/api/execute/[...slug]": { POST: ungoverned(AT_SIGNER) },
  "/api/execute/check-and-execute": { POST: ungoverned(AT_SIGNER) },
  "/api/execute/contract-call": { POST: ungoverned(AT_SIGNER) },
  // Approves and swaps to refill gas. It moves value, and like its siblings it
  // reaches a signer, which is where that value is actually judged.
  "/api/execute/gas-top-up": { POST: ungoverned(AT_SIGNER) },
  "/api/execute/node": { POST: ungoverned(AT_SIGNER) },
  "/api/execute/swap": { POST: ungoverned(AT_SIGNER) },
  "/api/execute/transfer": { POST: ungoverned(AT_SIGNER) },

  "/api/executions/[executionId]/cancel": {
    POST: ungoverned("stops work already authorized"),
  },
  "/api/feedback": { POST: ungoverned(READ_ONLY) },
  "/api/gas/estimate": { POST: ungoverned(READ_ONLY) },
  "/api/hub/featured": { POST: ungoverned(PLATFORM) },
  "/api/hub/view": { POST: ungoverned(READ_ONLY) },

  "/api/integrations": {
    POST: creates(Capability.INTEGRATION_CREATE, ArnSegment.INTEGRATION),
  },
  "/api/integrations/[integrationId]": {
    PUT: governed(Capability.INTEGRATION_UPDATE, {
      type: ArnSegment.INTEGRATION,
      param: "integrationId",
    }),
    DELETE: governed(Capability.INTEGRATION_DELETE, {
      type: ArnSegment.INTEGRATION,
      param: "integrationId",
    }),
  },
  "/api/integrations/[integrationId]/test": { POST: ungoverned(READ_ONLY) },
  // Not read-only like the credential check beside it: this one sends a real
  // alert through a real service on the organization's own credential, so an
  // organization that refuses outbound notifications refuses this too.
  "/api/integrations/[integrationId]/pagerduty/test-node": {
    POST: governed(Capability.OFFCHAIN_NOTIFY, {
      type: ArnSegment.INTEGRATION,
      param: "integrationId",
    }),
  },
  // Not read-only: it runs the real sender against caller-supplied config, so
  // it reaches outside on the organization's behalf the same way the two other
  // test routes do.
  "/api/integrations/test": {
    POST: governed(Capability.OFFCHAIN_NOTIFY),
  },

  "/api/internal/executions": { POST: ungoverned("internal service call") },
  "/api/internal/executions/[executionId]": {
    PATCH: ungoverned("internal service call"),
  },
  // The observer calls this to report a price and start the run it triggers.
  // The run itself is still checked node by node, so governing the trigger
  // would decide the same question twice from worse facts.
  "/api/internal/pyth-triggers": {
    POST: ungoverned("internal service call"),
  },
  "/api/internal/schedules/[scheduleId]": {
    PATCH: ungoverned("internal service call"),
  },
  "/api/internal/wallet-unlock": { POST: ungoverned("internal service call") },

  "/api/mcp/connections/[connectionId]": {
    DELETE: governed(Capability.AGENT_CONNECTION_REVOKE, {
      type: ArnSegment.AGENT_CONNECTION,
      param: "connectionId",
    }),
  },
  "/api/mcp/members/[userId]": {
    PATCH: governed(Capability.MEMBER_UPDATE, {
      type: ArnSegment.MEMBER,
      param: "userId",
    }),
  },
  "/api/mcp/policy": {
    PUT: unmapped("the agent scope ceiling is not the policy vocabulary"),
  },
  "/api/mcp/workflows/[slug]/call": { POST: ungoverned(AT_NODE) },
  "/api/mcp/workflows/[slug]/listing": {
    POST: governed(Capability.WORKFLOW_PUBLISH),
    PATCH: governed(Capability.WORKFLOW_PUBLISH),
    DELETE: governed(Capability.WORKFLOW_PUBLISH),
  },

  "/api/oauth/register": { POST: ungoverned("authentication itself") },
  "/api/oauth/token": { POST: ungoverned("authentication itself") },

  "/api/organizations/[organizationId]": {
    PATCH: governed(Capability.ORG_SETTINGS_UPDATE, {
      type: ArnSegment.ORGANIZATION,
      param: "organizationId",
    }),
  },
  "/api/organizations/[organizationId]/failure-alerts": {
    PUT: governed(Capability.ORG_ALERTS_UPDATE, {
      type: ArnSegment.ORGANIZATION,
      param: "organizationId",
    }),
  },
  "/api/organizations/[organizationId]/failure-alerts/pause": {
    PUT: governed(Capability.ORG_ALERTS_UPDATE, {
      type: ArnSegment.ORGANIZATION,
      param: "organizationId",
    }),
    DELETE: governed(Capability.ORG_ALERTS_UPDATE, {
      type: ArnSegment.ORGANIZATION,
      param: "organizationId",
    }),
  },
  // Sends a real alert through the organization's own channel, so it is the
  // notification capability rather than a settings change.
  "/api/organizations/[organizationId]/failure-alerts/test": {
    POST: governed(Capability.OFFCHAIN_NOTIFY, {
      type: ArnSegment.ORGANIZATION,
      param: "organizationId",
    }),
  },
  "/api/organizations/[organizationId]/execution-digest": {
    PUT: governed(Capability.ORG_DIGEST_UPDATE, {
      type: ArnSegment.ORGANIZATION,
      param: "organizationId",
    }),
  },
  "/api/organizations/[organizationId]/leave": {
    POST: governed(Capability.MEMBER_REMOVE),
  },
  "/api/organizations/[organizationId]/mfa-enforcement": {
    PUT: governed(Capability.ORG_MFA_ENFORCEMENT_UPDATE, {
      type: ArnSegment.ORGANIZATION,
      param: "organizationId",
    }),
  },
  "/api/organizations/[organizationId]/policies": {
    POST: ungoverned(POLICY_ESCAPE_HATCH),
  },
  "/api/organizations/[organizationId]/policies/[policyId]": {
    PATCH: ungoverned(POLICY_ESCAPE_HATCH),
    DELETE: ungoverned(POLICY_ESCAPE_HATCH),
  },
  // Proving who you are in order to edit policy sits inside the same hatch as
  // the edit. A rule able to refuse the challenge could lock an organization
  // out of its own rules just as surely as one refusing the write.
  "/api/organizations/[organizationId]/policies/step-up": {
    POST: ungoverned(POLICY_ESCAPE_HATCH),
  },
  "/api/organizations/[organizationId]/policies/simulate": {
    POST: ungoverned(READ_ONLY),
  },
  "/api/organizations/invitations/[invitationId]/wallet-accept": {
    POST: unmapped(
      "accepting an invitation resolves its principal through authorizeAction rather than a gated resolver, so the gate never runs on it"
    ),
  },

  "/api/projects": {
    POST: creates(Capability.PROJECT_CREATE, ArnSegment.PROJECT),
  },
  "/api/projects/[projectId]": {
    PATCH: governed(Capability.PROJECT_UPDATE, {
      type: ArnSegment.PROJECT,
      param: "projectId",
    }),
    DELETE: governed(Capability.PROJECT_DELETE, {
      type: ArnSegment.PROJECT,
      param: "projectId",
    }),
  },
  "/api/public-tags": { POST: ungoverned(PLATFORM) },
  "/api/security/audit/export": { POST: ungoverned(READ_ONLY) },
  "/api/tags": {
    POST: creates(Capability.TAG_CREATE, ArnSegment.TAG),
  },
  "/api/tags/[tagId]": {
    PATCH: governed(Capability.TAG_UPDATE, {
      type: ArnSegment.TAG,
      param: "tagId",
    }),
    DELETE: governed(Capability.TAG_DELETE, {
      type: ArnSegment.TAG,
      param: "tagId",
    }),
  },

  "/api/tempo/held-payments": { POST: ungoverned(AT_SIGNER) },
  "/api/tempo/held-payments/[id]/broadcast": { POST: ungoverned(AT_SIGNER) },
  "/api/tempo/held-payments/[id]/cancel": { POST: ungoverned(AT_SIGNER) },

  "/api/user": { PATCH: ungoverned(PERSONAL) },
  "/api/user/delete": { POST: ungoverned(PERSONAL) },
  "/api/user/display-name": { POST: ungoverned(PERSONAL) },
  "/api/user/forgot-password": { POST: ungoverned(PERSONAL) },
  "/api/user/onboarding/complete": { POST: ungoverned(PERSONAL) },
  "/api/user/password": { POST: ungoverned(PERSONAL) },
  "/api/user/sessions/[sessionId]/revoke": { POST: ungoverned(PERSONAL) },
  "/api/user/step-up/email": {
    POST: ungoverned(PERSONAL),
    DELETE: ungoverned(PERSONAL),
  },
  "/api/user/totp/backup-codes": { POST: ungoverned(PERSONAL) },
  "/api/user/totp/disable": { POST: ungoverned(PERSONAL) },
  "/api/user/totp/enroll": { POST: ungoverned(PERSONAL) },
  "/api/user/totp/setup": { POST: ungoverned(PERSONAL) },
  "/api/user/totp/verify-stepup": { POST: ungoverned(PERSONAL) },
  "/api/user/verify-ip": { POST: ungoverned(PERSONAL) },

  "/api/user/safe": {
    POST: creates(Capability.WALLET_CREATE, ArnSegment.WALLET),
  },
  "/api/user/safe/[safeId]": {
    PATCH: governed(Capability.WALLET_UPDATE, {
      type: ArnSegment.WALLET,
      param: "safeId",
    }),
  },
  "/api/user/safe/[safeId]/role": {
    POST: governed(Capability.WALLET_ROLE_UPDATE, {
      type: ArnSegment.WALLET,
      param: "safeId",
    }),
  },
  "/api/user/safe/[safeId]/role/allowances": {
    POST: governed(Capability.WALLET_ROLE_UPDATE, {
      type: ArnSegment.WALLET,
      param: "safeId",
    }),
  },
  "/api/user/safe/[safeId]/role/allowances/[tokenAddress]": {
    DELETE: governed(Capability.WALLET_ROLE_UPDATE, {
      type: ArnSegment.WALLET,
      param: "safeId",
    }),
  },
  "/api/user/safe/[safeId]/role/reconcile": {
    POST: governed(Capability.WALLET_ROLE_UPDATE, {
      type: ArnSegment.WALLET,
      param: "safeId",
    }),
  },
  "/api/user/safe/[safeId]/role/simulate": { POST: ungoverned(READ_ONLY) },
  "/api/user/safe/[safeId]/role/update": {
    POST: governed(Capability.WALLET_ROLE_UPDATE, {
      type: ArnSegment.WALLET,
      param: "safeId",
    }),
  },
  "/api/user/safe/reconcile-all": { POST: governed(Capability.WALLET_UPDATE) },
  "/api/user/safe/simulate-deploy": { POST: ungoverned(READ_ONLY) },

  "/api/user/wallet": {
    POST: creates(Capability.WALLET_CREATE, ArnSegment.WALLET),
    // The handler is a static 410: there is nothing left for policy to govern.
    DELETE: ungoverned(READ_ONLY),
  },
  "/api/user/wallet/active": { POST: ungoverned(PERSONAL) },
  "/api/user/wallet/estimate-gas": { POST: ungoverned(READ_ONLY) },
  "/api/user/wallet/export-key/verify": { POST: ungoverned(PERSONAL) },
  "/api/user/wallet/prices": { POST: ungoverned(READ_ONLY) },
  "/api/user/wallet/tokens": {
    POST: ungoverned(PERSONAL),
    DELETE: ungoverned(PERSONAL),
  },
  "/api/user/wallet/withdraw": { POST: ungoverned(AT_SIGNER) },

  "/api/web3/fetch-abi": { POST: ungoverned(READ_ONLY) },

  "/api/workflow/[workflowId]/execute": { POST: ungoverned(AT_NODE) },
  "/api/workflows/create": {
    POST: creates(Capability.WORKFLOW_CREATE, ArnSegment.WORKFLOW),
  },
  "/api/workflows/current": {
    POST: creates(Capability.WORKFLOW_CREATE, ArnSegment.WORKFLOW),
  },
  "/api/workflows/import": {
    POST: creates(Capability.WORKFLOW_CREATE, ArnSegment.WORKFLOW),
  },
  // An organization's own RPC endpoints are an organization setting, and which
  // endpoints its workflows send through is as consequential as any other.
  "/api/organizations/[organizationId]/rpc-configs": {
    POST: governed(Capability.ORG_SETTINGS_UPDATE),
  },
  "/api/organizations/[organizationId]/rpc-configs/[configId]": {
    PATCH: governed(Capability.ORG_SETTINGS_UPDATE),
    DELETE: governed(Capability.ORG_SETTINGS_UPDATE),
  },
  // Probes an endpoint to report whether it answers. Stores nothing.
  "/api/organizations/[organizationId]/rpc-configs/[configId]/test": {
    POST: ungoverned(READ_ONLY),
  },
  "/api/organizations/[organizationId]/rpc-configs/verify": {
    POST: ungoverned(READ_ONLY),
  },
  "/api/organizations/[organizationId]/rpc-policy": {
    PUT: governed(Capability.ORG_SETTINGS_UPDATE),
  },
  // Handing the organization to somebody else is a membership change, and the
  // largest one there is.
  "/api/organizations/[organizationId]/transfer-ownership": {
    POST: governed(Capability.MEMBER_UPDATE),
    DELETE: governed(Capability.MEMBER_UPDATE),
  },
  "/api/organizations/[organizationId]/transfer-ownership/resend": {
    POST: governed(Capability.MEMBER_UPDATE),
  },
  // Answered by whoever holds the token, who is not yet a member of the
  // organization the transfer concerns, so there is no policy set of theirs to
  // consult. The offer was already governed when it was made.
  "/api/ownership-transfers/[token]/accept": {
    POST: ungoverned(NO_ORGANIZATION_YET),
  },
  "/api/ownership-transfers/[token]/decline": {
    POST: ungoverned(NO_ORGANIZATION_YET),
  },
  // The same workflow as the route below, addressed by its key.
  "/api/workflows/by-key/[...key]": {
    PUT: governed(Capability.WORKFLOW_UPDATE),
    DELETE: governed(Capability.WORKFLOW_DELETE),
  },
  // Rewrites a definition it is handed and gives it back. Stores nothing.
  "/api/workflows/canonicalize": { POST: ungoverned(READ_ONLY) },
  "/api/workflows/[workflowId]": {
    PATCH: governed(Capability.WORKFLOW_UPDATE, workflowRef),
    DELETE: governed(Capability.WORKFLOW_DELETE, workflowRef),
  },
  // Retired. The handler takes no request and answers 410, so there is nothing
  // to govern.
  "/api/workflows/[workflowId]/claim": {
    POST: ungoverned("claiming is retired and the route only answers 410"),
  },
  "/api/workflows/[workflowId]/duplicate": {
    POST: creates(Capability.WORKFLOW_CREATE, ArnSegment.WORKFLOW),
  },
  "/api/workflows/[workflowId]/failure-alerts": {
    PUT: governed(Capability.ORG_ALERTS_UPDATE, {
      type: ArnSegment.WORKFLOW,
      param: "workflowId",
    }),
  },
  "/api/workflows/[workflowId]/executions": {
    DELETE: governed(Capability.EXECUTION_HISTORY_DELETE, {
      type: ArnSegment.WORKFLOW,
      param: "workflowId",
    }),
  },
  "/api/workflows/[workflowId]/go-live": {
    PUT: governed(Capability.WORKFLOW_PUBLISH, workflowRef),
  },
  "/api/workflows/[workflowId]/rate": { POST: ungoverned(READ_ONLY) },
  "/api/workflows/[workflowId]/simulate": { POST: ungoverned(READ_ONLY) },
  "/api/workflows/[workflowId]/webhook": { POST: ungoverned(AT_NODE) },
};
