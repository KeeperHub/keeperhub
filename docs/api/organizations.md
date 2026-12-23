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

The owner cannot leave. Transfer ownership to an admin first (see [Transfer Ownership](#transfer-ownership)); once they accept, you are an admin and can leave. Or delete the organization instead (withdraw its funds first). A `newOwnerMemberId` in the body is ignored: the owner can no longer name a successor when leaving.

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
| 409 | `owner_must_transfer` | You are the owner; transfer ownership to an admin first, or delete the organization (withdraw its funds first) |
| 500 | | Unexpected error |

## Transfer Ownership

Ownership moves in two steps, so a wrong pick cannot hand the organization to the wrong person: the owner asks one of its admins, and nothing changes until that admin accepts from the emailed link with their own confirmation. Then the owner becomes an admin and the admin becomes the owner, and the new owner takes over the owner-only actions: withdrawing funds, exporting the organization wallet's key, held payments, billing and plans, requiring two-factor for all members, exporting the audit trail, and deleting the organization. Every step is recorded in the audit log.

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
  "expiresAt": "2026-12-10T12:00:00.000Z",
  "offerDigest": true
}
```

`offerDigest` is `true` when the owner gets the execution digest and the admin can take their place in it.

```http
POST /api/ownership-transfers/{token}/accept
```

The admin confirms it is them with the same step-up as above, for their own account (`org_ownership_accept`): send `code` and `emailOtp`, or `signature` (and any codes their wallet account turned on). On success the roles swap at once, the organization wallet moves to the new owner (key export and the wallet's email), the billing email moves to the new owner, both people are emailed, and the answer is `{ "success": true, "organizationId": "org_123" }`. If the wallet or billing email cannot be updated, the accept fails with `500` and nothing changes, so it can be retried. From then on only the new owner can make the previous owner the owner again.

When `offerDigest` is `true`, you can also send `takeOverDigest`: `true` gives the new owner the previous owner's place in the execution digest. `false` only takes the previous owner out of it, and turns the digest off when nobody else can get it. Leave it out to change nothing. If the digest changed in the meantime and the choice no longer applies, it is ignored and the transfer still goes through; the email to the new owner says so.

```http
POST /api/ownership-transfers/{token}/decline
```

Nothing changes and the owner is emailed. Returns `{ "declined": true }`.

| Status | `code` | When |
|--------|--------|------|
| 400 | `invalid_take_over_digest` | Accept only: `takeOverDigest` is not `true` or `false` |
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

The organization wallet moves to the new owner: they become the one who can export its key, and its email changes to their verified email. The billing email moves to the new owner's verified email. Cards saved for billing stay with the organization, so the new owner can charge them for plan changes, renewals and overage; replace them, or cancel the plan, before asking an admin to become the owner. KeeperHub does not use the wallet's email to sign in or to approve key exports. A wallet key exported before the transfer keeps working. The previous owner, now an admin, can still run workflows and use API keys that send from the wallet, and can change its spending limits and Safe policies. Failure alerts go to the owner unless people are picked under Settings > Organization > Alerts > Who gets alerts, so they go to the new owner from then on. The execution digest stays as it is, so a previous owner who gets it keeps getting it as an admin, unless `takeOverDigest` is sent with the accept.

API keys keep working after the transfer, and each acts with its creator's current role: keys the previous owner created now have admin access, so owner-only calls such as held payments fail with them, and keys the new owner created gain those calls. A key stops working when its creator leaves the organization, is removed from it or is deactivated, so create the keys your integrations need under another account before that happens.

## Every Organization Keeps an Owner

An organization with other members always keeps an owner, and nobody can join while that owner's account is deactivated. The member endpoints under `/api/auth/organization/` (signed-in session only; API keys are not accepted) answer the errors below. They carry the text in `message`, not `error`, next to an uppercase `code`. Other refusals from these endpoints carry better-auth's own `code` too (for example 403 `YOU_ARE_NOT_ALLOWED_TO_UPDATE_THIS_MEMBER` when an admin changes the owner's role), except KeeperHub's role checks, such as making someone the owner outside a transfer, which carry only a `message`.

These differ from `POST /api/organizations/{organizationId}/leave` above, which answers the owner with 409 `owner_must_transfer`.

| Endpoint | Status | `code` | When | What to do |
|----------|--------|--------|------|------------|
| `/api/auth/organization/remove-member`, `/api/auth/organization/leave` | 400 | `YOU_CANNOT_LEAVE_THE_ORGANIZATION_AS_THE_ONLY_OWNER` | The member removed, or leaving, is the owner | Transfer ownership to an admin first (see [Transfer Ownership](#transfer-ownership)) |
| `/api/auth/organization/update-member-role` | 400 | `YOU_CANNOT_LEAVE_THE_ORGANIZATION_WITHOUT_AN_OWNER` | The owner changes their own role | Transfer ownership to an admin instead |
| `/api/auth/organization/update-member-role`, `/api/auth/organization/remove-member`, `/api/auth/organization/leave` | 409 | `ORGANIZATION_MUST_KEEP_OWNER` | The change raced an ownership transfer; nothing changed | List the members, check who is the owner, then try again |
| `/api/auth/organization/accept-invitation` | 409 | `NO_ACTIVE_OWNER` | The organization's owner is deactivated. If this is found only after joining, the join is undone and the invitation cancelled | Contact the organization; nobody can join until it has an active owner. If accepting again answers `INVITATION_NOT_FOUND`, ask for a new one |
| `/api/auth/organization/accept-invitation` | 400 | `INVALID_INVITATION_ROLE` | The invitation's role can no longer be given (for example, an old invitation to be the owner) | Ask the organization for a new invitation |
| `/api/auth/organization/accept-invitation` | 400 | `INVITATION_NOT_FOUND` | The invitation was cancelled, replaced, declined, expired or already used | Ask the organization for a new invitation |

When an owner's account is deactivated, the open invitations of the organizations they own are cancelled, unless another active owner remains.
