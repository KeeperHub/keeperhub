import type { PolicyPlane } from "../constants";
import { Capability } from "./constants";
import { CONTRACT_GUARDS, controlLeaf, dataLeaf, VALUE_GUARDS } from "./guards";
import type { CapabilityDefinition } from "./types";
import { GuardDimension } from "./types";

export const CAPABILITIES: Readonly<Record<Capability, CapabilityDefinition>> =
  {
    [Capability.ASSET_TRANSFER_NATIVE]: dataLeaf(
      Capability.ASSET_TRANSFER_NATIVE,
      "Transfer native currency",
      VALUE_GUARDS,
      true
    ),
    [Capability.ASSET_TRANSFER_TOKEN]: dataLeaf(
      Capability.ASSET_TRANSFER_TOKEN,
      "Transfer a token",
      VALUE_GUARDS,
      true
    ),
    [Capability.ASSET_APPROVE]: dataLeaf(
      Capability.ASSET_APPROVE,
      "Approve a spender",
      VALUE_GUARDS,
      true
    ),
    [Capability.ASSET_PERMIT]: dataLeaf(
      Capability.ASSET_PERMIT,
      "Sign a transfer authorization",
      VALUE_GUARDS,
      true
    ),
    [Capability.CONTRACT_READ]: dataLeaf(
      Capability.CONTRACT_READ,
      "Read from a contract",
      [GuardDimension.CHAIN, GuardDimension.CONTRACT],
      false
    ),
    [Capability.CONTRACT_WRITE]: dataLeaf(
      Capability.CONTRACT_WRITE,
      "Write to a contract",
      CONTRACT_GUARDS,
      true
    ),
    [Capability.PROTOCOL_LENDING_SUPPLY]: dataLeaf(
      Capability.PROTOCOL_LENDING_SUPPLY,
      "Supply to a lending market",
      CONTRACT_GUARDS,
      true
    ),
    [Capability.PROTOCOL_LENDING_WITHDRAW]: dataLeaf(
      Capability.PROTOCOL_LENDING_WITHDRAW,
      "Withdraw from a lending market",
      CONTRACT_GUARDS,
      true
    ),
    [Capability.PROTOCOL_LENDING_BORROW]: dataLeaf(
      Capability.PROTOCOL_LENDING_BORROW,
      "Borrow from a lending market",
      CONTRACT_GUARDS,
      true
    ),
    [Capability.PROTOCOL_LENDING_REPAY]: dataLeaf(
      Capability.PROTOCOL_LENDING_REPAY,
      "Repay a lending market",
      CONTRACT_GUARDS,
      true
    ),
    [Capability.PROTOCOL_DEX_SWAP]: dataLeaf(
      Capability.PROTOCOL_DEX_SWAP,
      "Swap on a decentralized exchange",
      CONTRACT_GUARDS,
      true
    ),
    [Capability.PROTOCOL_STAKING_STAKE]: dataLeaf(
      Capability.PROTOCOL_STAKING_STAKE,
      "Stake",
      CONTRACT_GUARDS,
      true
    ),
    [Capability.PROTOCOL_STAKING_UNSTAKE]: dataLeaf(
      Capability.PROTOCOL_STAKING_UNSTAKE,
      "Unstake",
      CONTRACT_GUARDS,
      true
    ),
    [Capability.OFFCHAIN_HTTP]: dataLeaf(
      Capability.OFFCHAIN_HTTP,
      "Call an external endpoint",
      [GuardDimension.ACTOR, GuardDimension.TIMING, GuardDimension.FREQUENCY],
      false
    ),
    [Capability.OFFCHAIN_NOTIFY]: dataLeaf(
      Capability.OFFCHAIN_NOTIFY,
      "Send a notification",
      [GuardDimension.ACTOR, GuardDimension.TIMING, GuardDimension.FREQUENCY],
      false
    ),
    [Capability.DATA_QUERY]: dataLeaf(
      Capability.DATA_QUERY,
      "Query a database",
      [GuardDimension.ACTOR, GuardDimension.TIMING, GuardDimension.FREQUENCY],
      false
    ),
    [Capability.RUNTIME_CIRCUIT_BREAKER]: dataLeaf(
      Capability.RUNTIME_CIRCUIT_BREAKER,
      "Halt or resume this organization's runs",
      [GuardDimension.ACTOR, GuardDimension.TIMING, GuardDimension.FREQUENCY],
      false
    ),
    [Capability.RUNTIME_STATE_READ]: dataLeaf(
      Capability.RUNTIME_STATE_READ,
      "Read workflow state",
      [GuardDimension.ACTOR, GuardDimension.TIMING, GuardDimension.FREQUENCY],
      false
    ),
    [Capability.RUNTIME_STATE_WRITE]: dataLeaf(
      Capability.RUNTIME_STATE_WRITE,
      "Write workflow state",
      [GuardDimension.ACTOR, GuardDimension.TIMING, GuardDimension.FREQUENCY],
      false
    ),
    [Capability.PROJECT_CREATE]: controlLeaf(
      Capability.PROJECT_CREATE,
      "Create a project"
    ),
    [Capability.PROJECT_UPDATE]: controlLeaf(
      Capability.PROJECT_UPDATE,
      "Update a project"
    ),
    [Capability.PROJECT_DELETE]: controlLeaf(
      Capability.PROJECT_DELETE,
      "Delete a project"
    ),
    [Capability.TAG_CREATE]: controlLeaf(Capability.TAG_CREATE, "Create a tag"),
    [Capability.TAG_UPDATE]: controlLeaf(Capability.TAG_UPDATE, "Update a tag"),
    [Capability.TAG_DELETE]: controlLeaf(Capability.TAG_DELETE, "Delete a tag"),
    [Capability.ORG_SETTINGS_UPDATE]: controlLeaf(
      Capability.ORG_SETTINGS_UPDATE,
      "Change organization settings"
    ),
    [Capability.ORG_MFA_ENFORCEMENT_UPDATE]: controlLeaf(
      Capability.ORG_MFA_ENFORCEMENT_UPDATE,
      "Change which factors the organization requires"
    ),
    [Capability.ORG_DIGEST_UPDATE]: controlLeaf(
      Capability.ORG_DIGEST_UPDATE,
      "Change execution digest preferences"
    ),
    [Capability.ORG_ALERTS_UPDATE]: controlLeaf(
      Capability.ORG_ALERTS_UPDATE,
      "Change failure alert settings"
    ),
    [Capability.WALLET_APPROVAL_REQUEST]: controlLeaf(
      Capability.WALLET_APPROVAL_REQUEST,
      "Raise a wallet approval request"
    ),
    [Capability.WALLET_APPROVAL_DECIDE]: controlLeaf(
      Capability.WALLET_APPROVAL_DECIDE,
      "Approve or reject a wallet request"
    ),
    [Capability.AGENT_CONNECTION_REVOKE]: controlLeaf(
      Capability.AGENT_CONNECTION_REVOKE,
      "Revoke an agent connection"
    ),
    [Capability.MEMBER_INVITE_ACCEPT]: controlLeaf(
      Capability.MEMBER_INVITE_ACCEPT,
      "Accept an organization invitation"
    ),
    [Capability.EXECUTION_HISTORY_DELETE]: controlLeaf(
      Capability.EXECUTION_HISTORY_DELETE,
      "Clear a workflow's run history"
    ),
    [Capability.WORKFLOW_CREATE]: controlLeaf(
      Capability.WORKFLOW_CREATE,
      "Create a workflow"
    ),
    [Capability.WORKFLOW_UPDATE]: controlLeaf(
      Capability.WORKFLOW_UPDATE,
      "Update a workflow"
    ),
    [Capability.WORKFLOW_DELETE]: controlLeaf(
      Capability.WORKFLOW_DELETE,
      "Delete a workflow"
    ),
    [Capability.WORKFLOW_PUBLISH]: controlLeaf(
      Capability.WORKFLOW_PUBLISH,
      "Publish a workflow"
    ),
    [Capability.INTEGRATION_CREATE]: controlLeaf(
      Capability.INTEGRATION_CREATE,
      "Add a connection"
    ),
    [Capability.INTEGRATION_UPDATE]: controlLeaf(
      Capability.INTEGRATION_UPDATE,
      "Update a connection"
    ),
    [Capability.INTEGRATION_DELETE]: controlLeaf(
      Capability.INTEGRATION_DELETE,
      "Remove a connection"
    ),
    [Capability.WALLET_CREATE]: controlLeaf(
      Capability.WALLET_CREATE,
      "Deploy a Safe"
    ),
    [Capability.WALLET_UPDATE]: controlLeaf(
      Capability.WALLET_UPDATE,
      "Update a Safe"
    ),
    [Capability.WALLET_DELETE]: controlLeaf(
      Capability.WALLET_DELETE,
      "Remove a Safe"
    ),
    [Capability.WALLET_ROLE_UPDATE]: controlLeaf(
      Capability.WALLET_ROLE_UPDATE,
      "Change a Safe permission scope"
    ),
    [Capability.ADDRESSBOOK_CREATE]: controlLeaf(
      Capability.ADDRESSBOOK_CREATE,
      "Add an address book entry"
    ),
    [Capability.ADDRESSBOOK_UPDATE]: controlLeaf(
      Capability.ADDRESSBOOK_UPDATE,
      "Update an address book entry"
    ),
    [Capability.ADDRESSBOOK_DELETE]: controlLeaf(
      Capability.ADDRESSBOOK_DELETE,
      "Delete an address book entry"
    ),
    [Capability.MEMBER_INVITE]: controlLeaf(
      Capability.MEMBER_INVITE,
      "Invite a member"
    ),
    [Capability.MEMBER_UPDATE]: controlLeaf(
      Capability.MEMBER_UPDATE,
      "Change a member role"
    ),
    [Capability.MEMBER_REMOVE]: controlLeaf(
      Capability.MEMBER_REMOVE,
      "Remove a member"
    ),
    [Capability.APIKEY_CREATE]: controlLeaf(
      Capability.APIKEY_CREATE,
      "Create an API key"
    ),
    [Capability.APIKEY_DELETE]: controlLeaf(
      Capability.APIKEY_DELETE,
      "Delete an API key"
    ),
    [Capability.POLICY_UPDATE]: controlLeaf(
      Capability.POLICY_UPDATE,
      "Change organization policy"
    ),
  } as const;

export const ALL_CAPABILITIES: readonly Capability[] = Object.keys(
  CAPABILITIES
) as Capability[];

export function getCapability(id: Capability): CapabilityDefinition {
  return CAPABILITIES[id];
}

export function isCapability(value: string): value is Capability {
  return value in CAPABILITIES;
}

export function getCapabilitiesByPlane(
  plane: PolicyPlane
): readonly Capability[] {
  return ALL_CAPABILITIES.filter((id) => CAPABILITIES[id].plane === plane);
}
