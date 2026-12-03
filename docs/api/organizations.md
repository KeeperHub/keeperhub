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

Hand the organization to one of its admins without leaving it. The caller must be the owner and must be signed in (API keys are not accepted). In one step the owner becomes an admin and the admin becomes the owner; both changes are recorded in the audit log, and both people are emailed.

**Owner and step-up confirmation required.** The role is checked first, so anyone else gets `403` with `code: "not_owner"` and is never sent a code. The owner then passes the same confirmation as other sensitive actions (`org_ownership_transfer`): the first request returns `401` with `code: "factors_required"` and emails a code (or `signature_required` with a `challenge` for a wallet account). Retry with `code` (authenticator), `emailOtp` (the emailed code) and, for a wallet account, `signature`. See [Headless Onboarding](/api/headless-onboarding#2-manage-keys-over-the-api) for the retry protocol.

### Request Body

```json
{
  "newOwnerMemberId": "member_456",
  "code": "123456",
  "emailOtp": "654321"
}
```

`newOwnerMemberId` is the member id of an admin in this organization whose account is active. To hand ownership to a member or viewer, make them an admin first.

### Response

```json
{
  "success": true,
  "newOwnerMemberId": "member_456"
}
```

### Errors

| Status | When |
|--------|------|
| 400 | `newOwnerMemberId` is missing, is your own membership, or belongs to someone who is not an admin or whose account is deactivated |
| 401 | Not signed in, or the step-up codes or signature are missing or wrong (see `code`) |
| 403 | You are not the owner of this organization, or your account has no two-factor authentication set up |
| 404 | No such member in this organization (they may have just been removed) |

Transferring ownership does not change the email the organization wallet is linked to, or the billing email.
