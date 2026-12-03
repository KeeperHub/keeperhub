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

Remove yourself from an organization. If you are the sole owner, you must transfer ownership by providing `newOwnerMemberId` in the request body. The new owner must be an accepted member of the organization.

### Request Body

```json
{
  "newOwnerMemberId": "member_456"
}
```

The `newOwnerMemberId` field is only required when you are the last remaining owner.

## Transfer Ownership

```http
POST /api/organizations/{organizationId}/transfer-ownership
```

Hand the organization to one of its admins without leaving it. The caller must be the owner and must be signed in (API keys are not accepted). In one step the owner becomes an admin and the admin becomes the owner, and the new owner takes over the owner-only actions: withdrawing funds, exporting the organization wallet's key, held payments, billing and plans, exporting the audit trail, and deleting the organization. The change is recorded in the audit log and both people are emailed.

**Owner and step-up confirmation required.** The caller's role and the chosen admin are checked first, so a transfer that cannot happen is refused before any code is sent. The owner then passes the same confirmation as other sensitive actions (`org_ownership_transfer`):

- Email accounts: the first request returns `401` with `code: "factors_required"` and emails a code. Retry with `code` (authenticator) and `emailOtp` (the emailed code).
- Wallet accounts: the first request returns `401` with `code: "signature_required"`, a `challenge`, and a `required` list of factors. If `required` names `totp` or `email` (the emailed code is sent with this answer), send `code` and/or `emailOtp` first: the answer carries a fresh `challenge`. Sign that challenge and send it as `signature` together with the same codes.

See [Headless Onboarding](/api/headless-onboarding#2-manage-keys-over-the-api) for the retry protocol.

### Request Body

```json
{
  "newOwnerMemberId": "member_456",
  "code": "123456",
  "emailOtp": "654321"
}
```

`newOwnerMemberId` is the member `id` (not the user id) of an admin in this organization whose account is active, as returned by `GET /api/auth/organization/list-members?organizationId={organizationId}` (each entry in `members` has `id` and `role`). To hand ownership to a member or viewer, make them an admin first.

### Response

```json
{
  "success": true,
  "newOwnerMemberId": "member_456"
}
```

### Errors

Every refusal leaves the roles as they were.

| Status | `code` | When |
|--------|--------|------|
| 400 | | `newOwnerMemberId` is missing |
| 400 | `target_is_self` | `newOwnerMemberId` is your own membership |
| 401 | `factors_required`, `signature_required` | The step-up codes or signature are missing; a code has been emailed |
| 401 | `mfa_code_invalid`, `email_code_invalid`, `wallet_signature_invalid` | A code or the signature is wrong |
| 401 | | Not signed in, or called with an API key (this endpoint takes a signed-in session only) |
| 403 | `not_member`, `not_owner` | You are not in this organization, or not its owner |
| 403 | `mfa_not_enrolled`, `mfa_pending` | Your account has no two-factor authentication set up, or this session has not finished it |
| 404 | `target_not_found` | No such member in this organization (they may have just been removed) |
| 409 | `target_not_admin` | That member is not an admin (their role may have just changed) |
| 409 | `target_deactivated` | That member's account is deactivated |
| 429 | `rate_limited` | Too many attempts; wait and try again |
| 503 | `email_send_failed` | The confirmation code could not be emailed; try again |
| 500 | | Unexpected error. The transfer may or may not have happened: list the members (see above) and check who has `role` `owner` before trying again |

Transferring ownership does not change the email the organization wallet is linked to, or the billing email: billing receipts keep going to the billing email already on file. Failure alerts go to the owner unless people are picked under Settings > Organization > Alerts > Who gets alerts, so they go to the new owner from then on.

API keys keep working after the transfer, and each acts with its creator's current role: keys the previous owner created now have admin access, so owner-only calls such as held payments fail with them, and keys the new owner created gain those calls. A key stops working when its creator leaves the organization, is removed from it or is deactivated, so create the keys your integrations need under another account before that happens.
