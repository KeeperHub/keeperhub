---
title: "Organizations API"
description: "KeeperHub Organizations API - manage organization membership and ownership."
---

# Organizations API

Manage organization membership programmatically.

## Leave Organization

```http
POST /api/organizations/{organizationId}/leave
```

Remove yourself from an organization. No request body is needed. The OAuth refresh tokens your MCP clients hold for the organization are revoked, and if it was your active organization, your session no longer has an active organization.

The owner cannot leave. Transfer ownership to an admin first (see [Transfer Ownership](#transfer-ownership)); once they accept, you are an admin and can leave. A `newOwnerMemberId` in the body is ignored: the owner can no longer name a successor when leaving.

### Response

```json
{
  "success": true
}
```

### Errors

| Status | `code` | When |
|--------|--------|------|
| 401 | | Not signed in |
| 403 | `not_member` | You are not a member of this organization |
| 409 | `owner_must_transfer` | You are the owner; transfer ownership to an admin first |
| 500 | | Unexpected error |

## Transfer Ownership

Ownership moves in two steps, so a wrong pick cannot hand the organization to the wrong person: the owner asks one of its admins, and nothing changes until that admin accepts from the emailed link with their own confirmation. Then the owner becomes an admin and the admin becomes the owner, and the new owner takes over the owner-only actions: withdrawing funds, exporting the organization wallet's key, held payments, billing and plans, requiring two-factor for all members, and exporting the audit trail. Every step is recorded in the audit log.

All of these endpoints take a signed-in session only (API keys are not accepted).

### Ask an Admin to Become the Owner

```http
POST /api/organizations/{organizationId}/transfer-ownership
```

**Owner and step-up confirmation required.** The caller's role and the chosen admin are checked first, so a request that cannot go through is refused before any code is sent. The owner then passes the same confirmation as other sensitive actions (`org_ownership_transfer`):

- Email accounts: the first request returns `401` with `code: "factors_required"` and emails a code. Retry with `code` (authenticator) and `emailOtp` (the emailed code).
- Wallet accounts: the first request returns `401` with `code: "signature_required"`, a `challenge`, and a `required` list of factors. If `required` names `totp` or `email` (the emailed code is sent with this answer), send `code` and/or `emailOtp` first: the answer carries a fresh `challenge`. Sign that challenge and send it as `signature` together with the same codes.

See [Headless Onboarding](/api/headless-onboarding#2-manage-keys-over-the-api) for the retry protocol.

#### Request Body

```json
{
  "newOwnerMemberId": "member_456",
  "code": "123456",
  "emailOtp": "654321"
}
```

`newOwnerMemberId` is the member `id` (not the user id) of an admin in this organization whose account is active, as returned by `GET /api/auth/organization/list-members?organizationId={organizationId}` (each entry in `members` has `id` and `role`). To hand ownership to a member or viewer, make them an admin first.

#### Response

```json
{
  "status": "pending",
  "newOwnerMemberId": "member_456",
  "expiresAt": "2026-12-10T12:00:00.000Z"
}
```

The admin is emailed a link and has 7 days to accept. An organization has at most one open request: a new one replaces it, and the old link stops working. The request is also dropped if, before it is accepted, the owner stops being the owner or the admin stops being an active admin.

#### Errors

Every refusal leaves the roles as they were.

| Status | `code` | When |
|--------|--------|------|
| 400 | | `newOwnerMemberId` is missing |
| 400 | `target_is_self` | `newOwnerMemberId` is your own membership |
| 401 | `factors_required`, `signature_required` | The step-up codes or signature are missing; a code has been emailed if your account uses one, and a wallet account gets a `challenge` to sign (see above) |
| 401 | `mfa_code_invalid`, `email_code_invalid`, `wallet_signature_invalid` | A code or the signature is wrong |
| 401 | `wallet_not_linked` | A wallet account has no wallet linked to sign with |
| 401 | `session_required` | Not signed in, or called with an API key |
| 403 | `not_member`, `not_owner` | You are not in this organization, or not its owner |
| 403 | `mfa_not_enrolled`, `mfa_pending` | Your account has no two-factor authentication set up, or this session has not finished it |
| 403 | `org_mfa_enrollment_required` | You sign in with a wallet, the organization requires two-factor authentication, and your account has none |
| 404 | `target_not_found` | No such member in this organization (they may have just been removed) |
| 409 | `target_not_admin` | That member is not an admin (their role may have just changed) |
| 409 | `target_deactivated` | That member's account is deactivated |
| 409 | `target_unreachable` | That member has no verified email address to send the link to (wallet accounts need a step-up email) |
| 409 | `request_replaced` | Another request replaced this one, or it was cancelled, while it was being sent; the email may have gone out with a link that no longer works |
| 429 | `rate_limited` | Too many attempts; wait the number of seconds in the `Retry-After` header, then try again |
| 503 | `email_send_failed` | The confirmation code, or the request email, could not be sent; no request is open (an earlier one it replaced is gone too), try again |
| 500 | `server_misconfigured` | The step-up could not run; nothing was sent, try again later |
| 500 | | Unexpected error. The request may or may not have been sent: check the open request (below) before trying again |

### See the Open Request

```http
GET /api/organizations/{organizationId}/transfer-ownership
```

Owner only (`403` with `code: "not_owner"` otherwise). `pending` is `null` when there is no open request.

```json
{
  "pending": {
    "memberId": "member_456",
    "name": "Sam Lee",
    "expiresAt": "2026-12-10T12:00:00.000Z"
  }
}
```

### Cancel the Request

```http
DELETE /api/organizations/{organizationId}/transfer-ownership
```

Owner only (`403` with `code: "not_owner"` otherwise). The link stops working. Returns `{ "cancelled": true }`, or `{ "cancelled": false }` when there was no open request.

### Resend the Email

```http
POST /api/organizations/{organizationId}/transfer-ownership/resend
```

Owner only. Emails the admin a new link; the previous link stops working and the expiry date stays the same. Recorded in the audit log. Returns `{ "sent": true }`.

| Status | `code` | When |
|--------|--------|------|
| 403 | `not_owner` | You are not the owner |
| 404 | `no_request` | There is no open request |
| 429 | `too_soon` | The email was sent less than a minute ago |
| 503 | `email_send_failed` | The email could not be sent; the previous link still works unless the request changed meanwhile, try again in a minute |

### Accept or Decline as the Admin

The emailed link opens `/ownership-transfer/{token}` in the app. The token in that link is what these endpoints take; only the admin the request was sent to, signed in, can use it.

```http
GET /api/ownership-transfers/{token}
```

What the request asks. `fromEmail` is `null` for wallet accounts:

```json
{
  "organizationId": "org_123",
  "organizationName": "Acme Ops",
  "fromName": "Alex Rivera",
  "fromEmail": "alex@example.com",
  "expiresAt": "2026-12-10T12:00:00.000Z"
}
```

```http
POST /api/ownership-transfers/{token}/accept
```

The admin confirms it is them with the same step-up as above, for their own account (`org_ownership_accept`): send `code` and `emailOtp`, or `signature` (and any codes their wallet account turned on). On success the roles swap at once, the organization wallet moves to the new owner (key export and the wallet's email), the billing email moves to the new owner, both people are emailed, and the answer is `{ "success": true, "organizationId": "org_123" }`. If the wallet or billing email cannot be updated, the accept fails with `500` and nothing changes, so it can be retried. From then on only the new owner can make the previous owner the owner again.

```http
POST /api/ownership-transfers/{token}/decline
```

Nothing changes and the owner is emailed. Returns `{ "declined": true }`.

| Status | `code` | When |
|--------|--------|------|
| 401 | `session_required` | Not signed in |
| 401 | `factors_required`, `signature_required`, `mfa_code_invalid`, `email_code_invalid`, `wallet_signature_invalid` | Accept only: the step-up codes or signature are missing or wrong |
| 401 | `wallet_not_linked` | Accept only: a wallet account has no wallet linked to sign with |
| 403 | `not_recipient` | The request was sent to another account; `signedInAs` names the account you are signed in with |
| 403 | `mfa_not_enrolled`, `mfa_pending` | Accept only: your account has no two-factor authentication set up, or this session has not finished it |
| 403 | `org_mfa_enrollment_required` | Accept only: you sign in with a wallet, the organization requires two-factor authentication, and your account has none |
| 403 | `not_admin_or_owner` | Accept only: you are no longer an admin of the organization |
| 404 | `request_closed` | The link is unknown, was replaced by a newer one, or the request was cancelled, expired, accepted, declined, or can no longer go through |
| 429 | `rate_limited` | Accept only: too many attempts; wait the number of seconds in the `Retry-After` header, then try again |
| 503 | `email_send_failed` | Accept only: the emailed code could not be sent; try again |
| 500 | `server_misconfigured` | Accept only: the step-up could not run; nothing changed, try again later |
| 500 | | Unexpected error. On accept, the transfer may or may not have happened: list the members and check who has `role` `owner` |

### What Moves and What Stays

The organization wallet moves to the new owner: they become the one who can export its key, and its email changes to their verified email. The billing email moves to the new owner's verified email. Cards saved for billing stay with the organization, so the new owner can charge them for plan changes, renewals and overage; replace them, or cancel the plan, before asking an admin to become the owner. KeeperHub does not use the wallet's email to sign in or to approve key exports. A wallet key exported before the transfer keeps working. The previous owner, now an admin, can still run workflows and use API keys that send from the wallet, and can change its spending limits and Safe policies. Failure alerts go to the owner unless people are picked under Settings > Organization > Alerts > Who gets alerts, so they go to the new owner from then on.

API keys keep working after the transfer, and each acts with its creator's current role: keys the previous owner created now have admin access, so owner-only calls such as held payments fail with them, and keys the new owner created gain those calls. A key stops working when its creator leaves the organization, is removed from it or is deactivated, so create the keys your integrations need under another account before that happens.

## Delete an Organization

An organization that was never used and has no other members is deleted at once. Every other one is deleted 72 hours after its owner asks, and can be [restored by support](/users-teams-orgs/organizations#deleting-an-organization) for 30 days. The endpoints take the owner's signed-in session only (API keys are not accepted), except where noted.

### Check Whether It Can Be Deleted

```http
GET /api/organizations/{organizationId}/deletion
```

Changes nothing and sends no code. Returns `{ "atOnce": true }` when it is deleted at once and `{ "atOnce": false, "deleteAfter": "..." }` when it waits, with the time it would be deleted at if you started now, or the refusal the delete would answer.

### List What Is Still in It

```http
GET /api/organizations/{organizationId}/deletion/contents
```

**Owner only**, signed-in session. Changes nothing. Reads every wallet and Safe on every enabled main network, and on a switched-off one that the organization used (a token it added, a Safe or an open payment there), so it can take some seconds. It does not decide whether the organization can be deleted; `GET .../deletion` does.

| Field | What it holds |
|-------|---------------|
| `money` | Amounts worth moving, in the order to withdraw them. `verdict` is `blocks`, `confirm` (a token without a known price) or `unreadable` (the price could not be read). `switchedOff` is true when KeeperHub cannot withdraw there because the network is switched off: use the exported key |
| `leftovers` | Small rests that can stay behind, in the same form |
| `unreadableNetworks` | Names of networks where something could not be read |
| `switchedOffNetworks` | Names of main networks that are switched off in KeeperHub and that the organization shows no use of, so nothing was read there. Check them yourself if you used one. They do not stop the delete |
| `tooManyTokens` | Names of networks where the organization added more than 100 tokens, so not all were read |
| `feesNeeded` | Coin the main wallet lacks to pay for these withdrawals, by network. `amount` is null when the fee could not be read |
| `payments` | Payments on their way: `transaction`, `held`, or `payg` (a run paid from the wallet) |
| `plan` | `state` is `none`, `live`, `unpaid` (a subscription nobody paid for is open) or `ending`, with `periodEnd`. `unreadable` is true when the payment provider did not answer |
| `invoices` | Open invoices, with `amountDue` in the smallest unit of `currency` and the `url` to pay at |
| `debtForSupport` | True when extra usage is unpaid and its invoice cannot be paid any more |
| `owedUsdc` | What KeeperHub owes the organization for runs that were not billed, or null. It only pays for later runs and is lost when the data is erased |

Answers 401 `session_required`, 403 `not_owner`, 403 for a missing second factor, 429 `rate_limited` after 10 calls in 15 minutes, and 500 when the check failed.

### Delete It

```http
POST /api/organizations/{organizationId}/deletion
```

**Owner and step-up confirmation required** (`org_delete`), with the same retry protocol as [Transfer Ownership](#ask-an-admin-to-become-the-owner).

```json
{
  "name": "Acme",
  "confirmed": true,
  "code": "123456",
  "emailOtp": "654321"
}
```

`name` is the organization's name. `confirmed` is needed unless `GET .../deletion` says `atOnce`: it means that you checked what KeeperHub cannot see (other tokens and NFTs, money in other protocols, switched-off networks that are not listed, contracts that only this wallet or Safe controls), and that `leftovers` and tokens without a known price can stay behind. The codes and the signature are valid for this organization only. Name, confirmation, plan and invoices are checked before any code is sent.

Deleted at once, it returns `{ "deleted": true }`. Otherwise the wait starts, and the owner is emailed a link that cancels it:

```json
{
  "deleted": false,
  "deleteAfter": "2026-12-10T12:00:00.000Z"
}
```

Money, open payments and balances that cannot be read do not refuse the start. If something is still in the way after 72 hours, the delete is tried again for up to 7 days and then given up. While the request is open, ownership cannot be transferred, and the owner cannot change their email address or deactivate their account: those endpoints answer 409 `organization_delete_open`.

#### Errors

Every refusal leaves the organization as it was.

| Status | `code` | When |
|--------|--------|------|
| 401 | `session_required` | Not signed in, or called with an API key |
| 401 | `factors_required`, `signature_required` | Delete only: the step-up codes or signature are missing; a code has been emailed if your account uses one, and a wallet account gets a `challenge` to sign |
| 401 | `mfa_code_invalid`, `email_code_invalid`, `wallet_signature_invalid` | Delete only: a code or the signature is wrong |
| 401 | `wallet_not_linked` | A wallet account has no wallet linked to sign with |
| 403 | `not_owner` | You are not the owner of this organization, or it no longer exists |
| 403 | `mfa_not_enrolled`, `mfa_enrollment_required`, `mfa_pending` | Your account has no two-factor authentication set up, or this session has not finished it |
| 403 | `org_mfa_enrollment_required` | You sign in with a wallet, the organization requires two-factor authentication, and your account has none |
| 400 | `wrong_name`, `not_confirmed` | `name` is not the organization's name, or `confirmed` is missing |
| 409 | `organization_has_records`, `organization_has_wallet`, `organization_has_members` | It was used, or somebody joined, between the check and the delete, so it is not deleted at once any more; start again |
| 409 | `organization_has_plan` | It has a paid plan; cancel it first. You do not have to wait until the paid period ends |
| 409 | `organization_has_unpaid` | It has an open invoice or unpaid extra usage |
| 409 | `organization_delete_open` | The delete was already asked for; the answer has its `deleteAfter`, `isRunning` and `triesUntil` |
| 409 | `organization_delete_blocked` | Support has blocked deletes of this organization |
| 409 | `organization_just_transferred` | It got a new owner less than 7 days ago |
| 409 | `no_email_address` | Your account has no confirmed email address to tell you at |
| 409 | `organization_plan_changed` | The plan changed while deleting; check Billing, then try again |
| 409 | `organization_busy` | Something else in the organization changed at the same moment; try again |
| 429 | `rate_limited` | Too many attempts; wait the number of seconds in the `Retry-After` header, then try again |
| 503 | `organization_plan_unreadable` | The plan could not be checked; try again later |
| 503 | `email_send_failed` | The confirmation code could not be sent; try again |
| 503 | `delete_email_failed` | The email about the delete could not be sent, so the wait did not start |
| 500 | `server_misconfigured` | The step-up could not run; nothing changed, try again later |
| 500 | | Unexpected error. Check your list of organizations and the open request before trying again |

### See the Open Request

```http
GET /api/organizations/{organizationId}/deletion/request
```

Every member of the organization, signed-in session.

```json
{
  "deletion": {
    "deleteAfter": "2026-12-10T12:00:00.000Z",
    "requesterName": "Sam Lee",
    "isRunning": false,
    "triesUntil": null,
    "canCancel": true
  },
  "stopped": false,
  "canReset": true
}
```

`deletion` is `null` when there is no open request. `isRunning` is true in the last minutes, while everything is stopped for the delete. `triesUntil` is set once a try at the end has failed: the delete is tried until then. `stopped` is true while everything in the organization is stopped, and `canReset` when you may start it again.

### Cancel It

```http
DELETE /api/organizations/{organizationId}/deletion
```

Owner only, no code needed. Returns `{ "cancelled": true, "planUntil": null }`, or 404 `no_request`. `planUntil` is the end of a plan you cancelled before, which stays cancelled.

The link in the emails cancels it too. Its page uses these two endpoints, which need no sign-in and are limited to 30 calls in 15 minutes:

```http
GET /api/organization-deletions/{token}
POST /api/organization-deletions/{token}
```

`GET` changes nothing; `POST` cancels. Both return the `organizationName` and a `state`: `open`, `cancelled`, `deleted`, `restored`, `newer` (another request is open now) or `over` (it ended without a delete). An unknown token answers 404 `not_valid`.

`/api/auth/organization/delete` is not available and answers 404.

## Every Organization Keeps an Owner

An organization with other members always keeps an owner, and nobody can join while that owner's account is deactivated. The member endpoints under `/api/auth/organization/` (signed-in session only; API keys are not accepted) answer the errors below. They carry the text in `message`, not `error`, next to an uppercase `code`. Other refusals from these endpoints carry better-auth's own `code` too (for example 403 `YOU_ARE_NOT_ALLOWED_TO_UPDATE_THIS_MEMBER` when an admin changes the owner's role), except KeeperHub's role checks, such as making someone the owner outside a transfer, which carry only a `message`.

To leave an organization, use `POST /api/organizations/{organizationId}/leave` above; it answers the owner with 409 `owner_must_transfer`. `/api/auth/organization/leave` is not available and answers 404.

| Endpoint | Status | `code` | When | What to do |
|----------|--------|--------|------|------------|
| `/api/auth/organization/remove-member` | 400 | `YOU_CANNOT_LEAVE_THE_ORGANIZATION_AS_THE_ONLY_OWNER` | The member removed is the owner | Transfer ownership to an admin first (see [Transfer Ownership](#transfer-ownership)) |
| `/api/auth/organization/update-member-role` | 400 | `YOU_CANNOT_LEAVE_THE_ORGANIZATION_WITHOUT_AN_OWNER` | The owner changes their own role | Transfer ownership to an admin instead |
| `/api/auth/organization/update-member-role`, `/api/auth/organization/remove-member` | 409 | `ORGANIZATION_MUST_KEEP_OWNER` | The change raced an ownership transfer; nothing changed | List the members, check who is the owner, then try again |
| `/api/auth/organization/accept-invitation` | 409 | `NO_ACTIVE_OWNER` | The organization's owner is deactivated. If this is found only after joining, the join is undone and the invitation cancelled | Contact the organization; nobody can join until it has an active owner. If accepting again answers `INVITATION_NOT_FOUND`, ask for a new one |
| `/api/auth/organization/accept-invitation` | 400 | `INVALID_INVITATION_ROLE` | The invitation's role can no longer be given (for example, an old invitation to be the owner) | Ask the organization for a new invitation |
| `/api/auth/organization/accept-invitation` | 400 | `INVITATION_NOT_FOUND` | The invitation was cancelled, replaced, declined, expired or already used | Ask the organization for a new invitation |

When an owner's account is deactivated, the open invitations of the organizations they own are cancelled, unless another active owner remains.
