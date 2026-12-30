---
title: "Organizations"
description: "Create and manage organizations to collaborate on workflows with team members in KeeperHub."
---

# Organizations

Organizations allow multiple users to collaborate on workflows. All members of an organization share access to workflows created within that organization.

## Accessing Organizations

The organization switcher in the top bar lists every organization you belong
to. Selecting one switches to it. Each row also carries a settings icon that
opens that organization's settings without switching to it.

Organization settings live under Settings > Organization:

- **General**: name, slug, and creating another organization
- **Users**: members and the invitations you have sent
- **Organization security**, **Notifications**, **Billing**, **Plans**,
  **Wallets**, **Spending limits**, **Connections**, and **Projects and tags**

Invitations addressed to *you* are personal rather than organizational, so
they sit under Settings > Account > Profile.

## Creating an Organization

To create a new organization:

1. Go to Settings > Organization > General
2. Choose to create an organization
3. Enter the required information:
   - **Organization Name**: Display name for the organization (e.g., "Acme Inc.")
   - **Slug**: URL identifier for the organization (e.g., "acme-inc")
4. Submit to create the organization

The slug is used in URLs and must be unique. It should contain only lowercase letters, numbers, and hyphens.

## Inviting Members

Organization members can invite others to join:

1. Go to Settings > Organization > Users
2. Enter the email address of the person to invite and pick a role (choose **Viewer** for read-only access)
3. Send the invitation

The invited user will see it under Settings > Account > Profile and can accept
or decline. Invitations you have sent stay listed on the Users page until they
are answered.

**Note**: Invitations are created successfully even if the invitation email fails to deliver. The invitation remains valid and can be accessed through the invitation link or under Settings > Account > Profile.

## Managing Invitations

Under Settings > Account > Profile you can:

- View all pending invitations addressed to you
- Accept invitations to join organizations
- Decline invitations you do not wish to accept

## Shared Workflows

Workflows created within an organization are automatically shared with everyone in it:

- Everyone in the organization can view its workflows and run history
- Members, admins, and owners can edit, run, enable, and disable workflows
- Viewers see workflows in a read-only editor

## Execution Digest

On paid plans, owners and admins can have an email summary of the organization's workflow runs, failures and gas spend sent on a schedule:

1. Go to Settings > Organization > Notifications
2. Turn on **Email an execution summary on a schedule**
3. Pick one or more frequencies: daily, weekly (Tuesdays) or monthly (on the 1st), all at 14:00 UTC
4. Tick at least one subscriber and click **Save changes**

Nothing is sent for a period without runs. Skipped runs count as runs here.

Only an owner or admin with an active account and a verified email can get it. Wallet accounts add an email under Account security. Someone who stops being an owner or admin, is deactivated or has no verified email stops getting it, and the other subscribers still do. If they become an owner or admin again, are reactivated or verify an email, they get it again, unless the digest was turned off or its settings were saved in between.

If nobody chosen can get it when it is next due, the digest is turned off, and the owner gets an email saying so (the admins do if the owner has no verified email). Your workflows keep running as before. To send it again, turn it on and tick at least one subscriber.

## Leaving an Organization

Admins, members, and viewers can leave an organization at any time:

1. Go to Settings > Organization > General
2. Under Leave, click **Leave**
3. Confirm

The owner cannot leave. An organization has exactly one owner, so hand it to
an admin first (see [Organization Ownership](#organization-ownership)): once
they accept, you are an admin and can leave like anyone else. On the owner's
General page, **Transfer ownership** under Leave or delete opens Settings >
Organization > Users, where the transfer starts.

## Deleting an Organization

For now, only an organization that was never used can be deleted. It cannot be
deleted yet if it has:

- a wallet or a Safe, also an empty one
- a paid plan. Cancel it under Billing; when the paid period ends, the plan no longer stands in the way
- records that must be kept, such as runs, payments, a plan purchase that was started, spending limits or entries in its audit trail. Many changes in an organization add one, and so does signing in while it is your active organization

To delete an organization that was never used, you must be its Owner and have two-factor authentication turned on under Settings > Account security (wallet accounts sign with their wallet instead). Turning it on may already count as using the organization.

To delete it:

1. Go to Settings > Organization > General
2. Under Leave or delete, click **Delete**. If something stands in the way, you see it here, with the money, open payments and invoices that are still in it
3. Confirm it is you with the emailed code and your authenticator code. Wallet accounts sign with their wallet, plus any codes they turned on. Backup codes do not work here

The organization is removed for everyone, with its workflows, connections,
members and invitations. This cannot be undone. If you lost your authenticator
or your inbox, write to human@keeperhub.com.

To stop using an organization that cannot be deleted yet:

1. Take its money out of other protocols, for example deposits and staking. Your workflows can still do this now
2. The wallet page withdraws on EVM networks only, and only the tokens it shows. Send anything else, such as funds on Solana, with a workflow, or export the key and move them with another wallet
3. Turn off its workflows, cancel its held payments, and revoke its API keys and agent connections, so nothing is sent on its own any more
4. Withdraw the funds from its Safes, then from its wallet, on every network. Withdraw the coin that pays the network fees (such as ETH) last; a small rest of it can stay
5. Cancel its plan

Do this before you deactivate your account: you cannot withdraw the funds
after that. For questions, write to human@keeperhub.com.

## Roles

Organizations have four roles: owner, admin, member, and viewer. See [Access Control](/users-teams-orgs/permissions) for the full breakdown.

- **Viewers** can see workflows, run history, and settings, and change nothing. They cannot run workflows or move funds.
- **Members** collaborate on the organization's workflows: create, edit, delete, enable, disable, and view run history.
- **Admins** can additionally create and revoke organization API keys and view the security audit trail.
- **Owners** control the most sensitive actions: withdrawing funds from the organization wallet, exporting the wallet key, held payments, billing and plans, requiring two-factor for all members, exporting the audit trail, and deleting an organization that was never used.

### Organization Ownership

The user who creates an organization becomes its owner. The owner can hand the organization to one of its admins and stay in it as an admin. It takes two steps: you send the request, and the admin accepts it, so nothing changes if you pick the wrong person. You need two-factor authentication turned on under Settings > Account security first (wallet accounts sign with their wallet instead).

1. Go to Settings > Organization > Users
2. In an admin's role picker, choose **Owner**
3. Type the organization's name to confirm and click **Continue**
4. Enter the code we email you and your authenticator code, then click **Send request**. Wallet accounts enter any codes they turned on, then sign with their wallet.

We email the admin a link, so they need a verified email address (wallet accounts add one under Account security). Until they accept, nothing changes: the Users page shows the request as pending, and you can resend the email or cancel the request. The admin has 7 days to accept, counted to the minute from when you sent it (the time shown is in UTC); resending sends a new link (the old one stops working) and keeps that time. An expired request just disappears from the Users page and nothing changes; send a new one to try again. The request is dropped if, before then, you are no longer the owner or they are no longer an admin.

The admin opens the link, signs in with their own account, and clicks **Accept**. They confirm it is them with an emailed code and their authenticator code (wallet accounts enter the emailed code, and their authenticator code if turned on, then sign with their wallet). They can also decline, and you get an email saying so.

When they accept, they become the owner and you become an admin. Only the new owner can make you the owner again; if the owner can no longer be reached, contact human@keeperhub.com. Withdrawing funds, exporting the wallet key, held payments, billing and plans, requiring two-factor for all members, and exporting the audit trail move to the new owner; you can still manage workflows, members and every other setting. As an admin you can also still run workflows and use API keys that send from the organization wallet, and change its spending limits and Safe policies. Only an admin can become the owner, so make a member or viewer an admin first. Both of you get an email about the change, and every step is recorded in the audit trail.

To leave the organization, transfer ownership first and wait for the admin to accept: you are then an admin and can leave it (see [Leaving an Organization](#leaving-an-organization)).

The organization wallet, if there is one, moves to the new owner with the transfer: they become the one who can export its key, and its email changes to their verified email. KeeperHub does not use the wallet's email to sign in or to approve key exports; those use the owner's own codes. If the wallet's private key was exported before the transfer, whoever has that copy can still use it. The billing email moves to the new owner's verified email, so billing receipts go to them. Cards saved for billing belong to the organization and stay with it, so the new owner can charge them for plan changes, renewals and overage. Once they accept, you can no longer change them; if you do not want that, replace your card under Settings > Organization > Billing > Manage Billing, or cancel the plan, before you send the request. Failure alerts go to the owner unless people are picked under Settings > Organization > Alerts > Who gets alerts, so they go to the new owner from then on.

API keys keep working after the transfer, and each acts with its creator's current role: keys the previous owner created now have admin access, so owner-only calls such as held payments fail with them, and keys the new owner created gain those calls. A key stops working when its creator leaves the organization, is removed from it or is deactivated, so create the keys your integrations need under another account before that happens.

## Best Practices

### Naming Conventions

- Use clear, descriptive organization names
- Choose slugs that are easy to remember and type
- Consider using company or project names

### Member Management

- Only invite users who need workflow access
- Communicate with members before making significant changes
- Establish internal guidelines for workflow management

### Workflow Organization

- Use descriptive workflow names
- Include context in workflow descriptions
- Consider naming conventions for different workflow types
