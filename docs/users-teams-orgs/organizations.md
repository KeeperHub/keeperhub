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

Only the Owner can delete an organization, with two-factor authentication turned on under Settings > Account security (wallet accounts sign with their wallet instead). It is deleted 72 hours after you ask. Until then it works as usual, and you can cancel.

An organization that was never used and has no other members does not wait: it is deleted right away, and that cannot be undone.

### Before you start

- Cancel the paid plan under Billing. You do not have to wait until the paid period ends, but there is no refund for the rest of it
- Pay open invoices and unpaid extra usage. Extra usage of the current period is charged when the period ends, also after the delete
- Wallet accounts need a confirmed email address under Account security, because we tell you by email
- If you became the Owner less than 7 days ago, wait until the 7 days are over

Money and open payments do not stop you from starting. You have the 72 hours for them:

1. Take the money out of other protocols, for example deposits and staking. Your workflows can still do this
2. The wallet page withdraws on EVM networks only, and only the tokens it shows. Send anything else, such as funds on Solana, with a workflow, or export the key and move them with another wallet
3. If a network was switched off in KeeperHub, neither the wallet page nor a workflow can send there. Export the key and use another wallet; for a Safe, use the key as its signer in another Safe app. Held payments there can only be cancelled
4. Withdraw from the Safes first, then the tokens, then the coin that pays the network fees (such as ETH). A small rest of it can stay

A network that we cannot read holds the deletion back if you used it. If it no longer exists, or a Safe on a switched-off network is not deployed, write to human@keeperhub.com.

### Ask for the deletion

1. Go to Settings > Organization > General
2. Under Leave or delete, click **Delete**. The window lists the money, payments and invoices that are still in it
3. Confirm that you checked what KeeperHub cannot see: other tokens and NFTs, money in other protocols, switched-off networks that are not listed there, and contracts that only this wallet or Safe controls
4. Type the organization's name and click **Continue**
5. Enter the emailed code and your authenticator code. Wallet accounts sign with their wallet, plus any codes they turned on. Backup codes do not work here

### While it waits

Every member sees a banner with the date. The Owner gets an email at the start and again a day before the end; if that email is late, the end moves so that a day is left. To cancel, click **Cancel deletion** in the banner, or the link in the email, which works without signing in. A plan you cancelled before stays cancelled.

Until the deletion is done or cancelled, the organization cannot be transferred, and its Owner cannot change their email address or deactivate their account.

When the time is over, everything in the organization is stopped and it is deleted, usually within minutes. If something is still in the way, or a try fails, the organization keeps working. A try can stop it for some minutes, and runs due in that time are skipped. We email you what is in the way and try again for up to 7 days. The deletion continues by itself once it is solved. After the 7 days it is given up and the organization stays.

### After the deletion

Its workflows stop, queued runs are cancelled, its API keys and agent connections stop working, and all members lose access. They get an email. Runs that were cancelled do not come back, also after a restore. What was paid for them from the wallet becomes credit for later runs: it is not paid back, and it is lost when the data is erased. A deletion that is stopped before it is done cancels no run.

If it was a mistake, write to human@keeperhub.com within 30 days: we can restore the organization with its members and their roles. Everything in it stays stopped until its Owner clicks **Start again** in the banner and turns its workflows on. API keys and agent connections have to be made again.

After the 30 days its data is erased, or once the last bill is settled if that is later. Records we must keep, such as bills and the audit trail, stay, and copies in our backups and logs go when those expire.

If you lost your authenticator or your inbox, write to human@keeperhub.com.

## Roles

Organizations have four roles: owner, admin, member, and viewer. See [Access Control](/users-teams-orgs/permissions) for the full breakdown.

- **Viewers** can see workflows, run history, and settings, and change nothing. They cannot run workflows or move funds.
- **Members** collaborate on the organization's workflows: create, edit, delete, enable, disable, and view run history.
- **Admins** can additionally create and revoke organization API keys and view the security audit trail.
- **Owners** control the most sensitive actions: withdrawing funds from the organization wallet, exporting the wallet key, held payments, billing and plans, requiring two-factor for all members, exporting the audit trail, and deleting the organization.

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
