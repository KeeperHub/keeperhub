---
title: "User API"
description: "KeeperHub User API - manage user profile, wallet, and RPC preferences."
---

# User API

Manage user profile and preferences.

> **Authentication.** Profile and wallet read operations in this section accept either a session cookie or an organization API key (`kh_`). Mutating operations require **session authentication** and reject API keys with `401`: profile mutation, password change, forgot-password, account deactivation, RPC preferences, and every wallet write operation (withdraw, share, refresh-share, export-key, active wallet switch, fee estimation). Address book entries are organization-scoped and accept either method. See [Authentication](/api/authentication#endpoint-scope) for the full scope rules.

## Get User Profile

```http
GET /api/user
```

### Response

```json
{
  "id": "user_123",
  "name": "John Doe",
  "email": "john@example.com",
  "image": "https://...",
  "isAnonymous": false,
  "providerId": "google",
  "walletAddress": "0x...",
  "organizationId": "org_123"
}
```

`organizationId` is the organization the caller is acting in: the organization an
API key belongs to, or the active organization of a session. It is `null` when
there is none. Use it to call organization-scoped routes such as
`/api/organizations/{organizationId}/failure-alerts`.

`walletAddress` is the **active organization's** wallet, the address that signs
and funds executions. It is not the address a wallet (`providerId: "siwe"`) user
signed in with, and the two differ. It is the address to fund before a first
write.

## Update User Profile

```http
PATCH /api/user
```

Note: OAuth users cannot update email or name.

### Request Body

```json
{
  "name": "New Name"
}
```

### Changing the Email Address

A new email address takes effect only after its owner confirms it. The change takes two requests:

1. Send `{ "email": "new@example.com" }`. KeeperHub emails a 6-digit code to the new address and a second code to the current address, then responds with `401` and `code: "factors_required"`. Responses use `400` for an invalid or reserved address, `429` when too many codes were requested (up to 5 per hour per user and 3 per hour per address), and `503` when an email cannot be sent.
2. Send the same request again with `code` (authenticator code), `emailOtp` (code sent to the current address) and `newEmailOtp` (code sent to the new address).

```json
{
  "email": "new@example.com",
  "code": "123456",
  "emailOtp": "654321",
  "newEmailOtp": "112233"
}
```

A wrong or expired `newEmailOtp` returns `401` with `code: "new_email_code_invalid"`. If the address already belongs to another account, the second request returns `409` after all codes are verified. Codes expire after 10 minutes for the new address and 5 minutes for the current address. After the change succeeds, the new address is marked verified.

## Get Wallet

```http
GET /api/user/wallet
```

Returns the Turnkey wallet for the authenticated user's active organization. The wallet is organization-scoped, not per-user.

### Response

```json
{
  "hasWallet": true,
  "id": "wallet_...",
  "canExportKey": true,
  "isOwner": true,
  "walletAddress": "0x...",
  "solanaAddress": null,
  "walletId": "turnkey_wallet_...",
  "email": "wallet@example.com",
  "createdAt": "2026-01-01T00:00:00.000Z",
  "organizationId": "org_...",
  "isActive": true,
  "wallets": [
    {
      "id": "wallet_...",
      "label": "Primary",
      "address": "0x...",
      "isPrimary": true,
      "emailMasked": "wa***@example.com",
      "email": null,
      "canSend": true,
      "createdAt": "2026-01-01T00:00:00.000Z"
    }
  ]
}
```

The top-level fields describe the organization's primary wallet; its `email` is shown to every member and API key, as before. `wallets` lists every active EVM wallet, primary first, with `email` always `null` (owners get full emails from the organization wallets list) and `canSend` `true` only for the primary, since the app's withdraw dialog sends from the primary only for now (the API can withdraw from any wallet). `wallets` is left out when `hasWallet` is `false`; Enterprise organizations can add more (see [Organization Wallets](/api/organizations#organization-wallets)).

`walletAddress` is the EVM address; `solanaAddress` is present when the wallet has a Solana
address and `null` otherwise.

When the organization has no wallet yet, the response is `{ "hasWallet": false, "message": "No wallet found for this organization" }`.

Balances are not included here. Fetch them from `GET /api/user/wallet/balances`.

## RPC Preferences

Manage custom RPC endpoints per chain.

Redirects are not followed; use the final https:// URL. On an EVM chain, every call to a URL that answers with a redirect (for example an http:// URL that redirects to https://) fails; when every URL in your RPC preference redirects, the step fails with an error that names it.

### List RPC Preferences

```http
GET /api/user/rpc-preferences
```

### Response

Returns two arrays. `preferences` lists the user's saved overrides; `resolved` lists the effective RPC config for every chain after merging overrides with platform defaults. `source` is `"user"` when a preference is in effect, `"default"` otherwise.

```json
{
  "preferences": [
    {
      "id": "pref_abc123",
      "chainId": 1,
      "primaryRpcUrl": "https://custom-rpc.example.com",
      "fallbackRpcUrl": "https://fallback.example.com",
      "createdAt": "2026-05-01T12:00:00.000Z",
      "updatedAt": "2026-05-01T12:00:00.000Z"
    }
  ],
  "resolved": [
    {
      "chainId": 1,
      "chainName": "Ethereum Mainnet",
      "primaryRpcUrl": "https://custom-rpc.example.com",
      "fallbackRpcUrl": "https://fallback.example.com",
      "primaryWssUrl": null,
      "fallbackWssUrl": null,
      "source": "user"
    }
  ]
}
```

### Get Chain RPC Preference

```http
GET /api/user/rpc-preferences/{chainId}
```

### Set or Update Chain RPC Preference

```http
PUT /api/user/rpc-preferences/{chainId}
```

#### Request Body

```json
{
  "primaryRpcUrl": "https://custom-rpc.example.com",
  "fallbackRpcUrl": "https://fallback.example.com"
}
```

`fallbackRpcUrl` is optional. To clear an existing preference, use the DELETE endpoint below instead of sending an empty body.

### Delete Chain RPC Preference

```http
DELETE /api/user/rpc-preferences/{chainId}
```

Reverts to default RPC endpoints for the chain.

## Change Password

```http
POST /api/user/password
```

Change the password for a credential-based account. Requires the current password and a new password (minimum 8 characters). Not available for OAuth-only accounts.

### Request Body

```json
{
  "currentPassword": "old-password",
  "newPassword": "new-password"
}
```

## Forgot Password

```http
POST /api/user/forgot-password
```

Handles password reset via OTP. Supports two actions controlled by the `action` field in the request body.

**Request OTP** (default when `action` is omitted or set to `"request"`):

```json
{
  "email": "user@example.com"
}
```

**Reset password** (`action: "reset"`):

```json
{
  "action": "reset",
  "email": "user@example.com",
  "otp": "123456",
  "newPassword": "new-password"
}
```

The OTP expires after 5 minutes. OAuth-only accounts receive a notification email instead of a reset code.

## Deactivate Account

```http
POST /api/user/delete
```

Soft-deletes the authenticated user account. Requires a confirmation string in the request body. Invalidates all active sessions on success. Not available for anonymous users.

### Request Body

```json
{
  "confirmation": "DEACTIVATE",
  "code": "123456",
  "emailOtp": "654321"
}
```

A wallet account sends `signature` instead, plus any codes its `required` list names:

```json
{
  "confirmation": "DEACTIVATE",
  "signature": "0x..."
}
```

After the owner check below, you confirm it is you with the same step-up as other sensitive actions (`account_deactivate`). An email account needs two-factor authentication set up, and sends `code` (authenticator) and `emailOtp` (the emailed code). A wallet account signs a `challenge` as `signature`, plus any codes its `required` list names. The first request without them returns `401` with the challenge; see [Transfer Ownership](/api/organizations#ask-an-admin-to-become-the-owner) for the order of steps, which a wallet account follows too.

### Errors

| Status | `code` | When |
|--------|--------|------|
| 401 | `factors_required`, `signature_required` | The step-up codes or signature are missing; a code has been emailed if your account uses one, and a wallet account gets a `challenge` to sign |
| 401 | `mfa_code_invalid`, `email_code_invalid`, `wallet_signature_invalid` | A code or the signature is wrong |
| 401 | `wallet_not_linked` | A wallet account has no wallet linked to sign with |
| 403 | `mfa_not_enrolled`, `mfa_pending` | Your account has no two-factor authentication set up, or this session has not finished it |
| 403 | `org_mfa_enrollment_required` | You sign in with a wallet, your active organization requires two-factor authentication, and your account has none |
| 409 | `owner_must_transfer` | You are the owner of an organization that has other active members; transfer ownership to an admin, or delete the organization (withdraw its funds first). The body lists those organizations in `organizations` (`id`, `name`, `hasAdmin`). When `hasAdmin` is false there is no active admin to transfer to yet: make someone an admin first |
| 429 | `rate_limited` | Too many attempts; wait the number of seconds in the `Retry-After` header, then try again |
| 503 | `email_send_failed` | The confirmation code could not be sent; try again |
| 500 | `server_misconfigured` | The step-up could not run; nothing changed, try again later |

Deactivating cancels the open invitations of organizations you own alone, so nobody joins them afterwards. Each cancelled invitation is recorded in that organization's audit log.

The owner check runs again after the step-up, so `409` `owner_must_transfer` can still come back if you became an owner in between (an accepted transfer); the codes are spent and nothing changed.

## Address Book

Manage saved Ethereum addresses scoped to the active organization. All address book endpoints require an active organization context.

### List Address Book Entries

```http
GET /api/address-book
```

Returns all address book entries for the active organization, ordered by creation date (newest first).

### Create Address Book Entry

```http
POST /api/address-book
```

#### Request Body

```json
{
  "label": "Treasury Wallet",
  "address": "0x..."
}
```

The address must be a valid Ethereum address.

### Update Address Book Entry

```http
PATCH /api/address-book/{entryId}
```

Update the label or address of an existing entry. Both fields are optional.

### Delete Address Book Entry

```http
DELETE /api/address-book/{entryId}
```

Removes the entry from the organization address book.
