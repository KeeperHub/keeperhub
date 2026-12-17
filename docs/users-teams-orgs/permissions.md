---
title: "Access Control"
description: "Roles and permissions in KeeperHub organizations."
---

# Access Control

KeeperHub organizations use four roles: **owner**, **admin**, **member**, and **viewer**. The role controls who can change the organization and who can perform sensitive account, wallet, and security actions. Day-to-day workflow collaboration is shared across members, admins, and owners, and viewers get read-only access.

## Personal Workspace

In your personal workspace you have full control:

- Full control over all workflows you create
- Complete access to run history
- Management of notification connections
- API key generation and management

## Organization Roles

### Viewer

Viewers can see the organization's work and change nothing. They cannot create, edit, delete, or run workflows, and cannot move funds. The role suits auditors, stakeholders, and anyone who needs visibility without edit rights:

- View all organization workflows, including their steps, run history, and version history
- View projects, tags, connections, the address book, wallets and balances, and organization settings

Held payments are visible to owners, and the security audit trail to admins and owners.

Viewers can connect an MCP agent, which gets read-only access: it can read the organization's workflows, runs, and settings and cannot change anything. Creating API keys requires the admin role, and CLI login the member role or higher. Viewers keep control of their own account (profile, password, two-factor authentication, and sessions), can revoke their own agent connections, and can leave the organization at any time.

When a member is changed to viewer, their agent connections are disconnected right away; they can connect again, and the new connection is read-only. The API keys they created become read-only, and their webhook keys stop working. Changing them back to member restores full access for their API keys; agent connections need to be connected again to get write access. Scheduled and event-triggered workflows keep running, using the platform's default RPC endpoints instead of the viewer's custom ones.

### Member

Members collaborate on the organization's workflows:

- View all organization workflows
- Create, edit, and delete workflows
- Enable and disable workflows
- View run history for all workflows

### Admin

Admins have every member permission plus organization key management:

- Create and revoke organization (`kh_`) API keys
- View the organization's security audit trail

### Owner

The owner has full control, including the most sensitive wallet and security actions:

- Withdraw funds from the organization wallet
- Export the wallet private key
- Export the security audit trail
- Everything admins and members can do

The user who creates an organization becomes its owner. The owner can ask an admin to become the owner from Settings > Organization > Users and stays on as an admin once they accept. The owner cannot leave until then; see [Organization Ownership](/users-teams-orgs/organizations#organization-ownership).

## Audit Trail

Owners and admins can view the organization's security audit trail. It records sensitive actions (member changes, API key creation and revocation, wallet approvals, and settings changes) with the acting user and a timestamp.

## Step-Up Verification

Sensitive owner actions such as withdrawing funds, exporting the wallet key, and exporting the audit trail require step-up verification (a second factor) in addition to the role check.

## Policies

Roles answer whether a role may do something. Policies answer whether it may be
done at all, under these conditions, by anyone. They compose in that order, and
a policy can only subtract: it never grants a member something their role
refuses, and a policy refusal overrides even an owner's role.

See [Policies](/api/policies) for how to write one.

## Security Considerations

- Organization members share access to workflows, which can execute transactions from the organization wallet. Be cautious about who you invite to organizations with funded wallets.
- Fund withdrawal, key export, and audit export are restricted to the owner.
- Keep critical wallet operations in organizations with a small, trusted membership.
- Invite people who only need to follow along as viewers, so they can see workflows and runs without being able to run or change them.

## Providing Feedback

If you have specific access control requirements, please contact support to share your needs.
