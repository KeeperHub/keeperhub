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

## Organization Wallets

Every organization has one managed EVM wallet, its primary. Enterprise organizations can add more EVM wallets, up to a limit set for the installation (the primary included), each with its own key and its own recovery email. The recovery email is the address Turnkey, which holds the wallet's key, keeps on file for that wallet; KeeperHub does not use it to sign in or to approve key exports. Only an owner can add or rename wallets. Adding a wallet takes two checks: a code sent to the new wallet's email, and the owner's authenticator code (plus a wallet signature for wallet accounts). Every owner of the organization is emailed when a wallet is added, on a best-effort basis.

A workflow signs with the primary wallet unless an owner or admin gives it another wallet, and optionally a fallback wallet (see [Workflow Wallet](/api/workflows#workflow-wallet)). Steps that send from a Safe, Solana steps and direct execution always use the primary. Added wallets are not put in the address book.

The endpoints that add or rename a wallet take a signed-in session only (API keys are not accepted).

### List Wallets

```http
GET /api/organizations/{organizationId}/wallets
```

Any member, with a session, an API key or an MCP OAuth token of the organization. Returns every active EVM wallet, primary first, and whether the organization can add one. Owners signed in with a session also get each wallet's full recovery `email`; for everyone else, keys and tokens included, it is `null` in this list.

```json
{
  "wallets": [
    {
      "id": "wallet_...",
      "label": "Primary",
      "address": "0x...",
      "isPrimary": true,
      "emailMasked": "wa***@example.com",
      "email": "wallet@example.com",
      "canSend": true,
      "createdAt": "2026-01-01T00:00:00.000Z"
    }
  ],
  "addWallet": { "state": "available", "cap": 5, "count": 1, "reason": null }
}
```

`canSend` is `true` only for the primary: the app's withdraw dialog sends from the primary only for now. Through the API, a withdrawal (`POST /api/user/wallet/withdraw`), gas estimate (`POST /api/user/wallet/estimate-gas`) or key export (`POST /api/user/wallet/export-key/verify`) takes a `walletId` in the body, and a balance read (`GET /api/user/wallet/balances`) takes `?walletId=`, to use an added wallet. A `walletId` cannot be sent with a `safeId`. A `walletId` that is not an active wallet of the organization answers `404 wallet_not_found` before any authenticator code or signature is checked, so a retry can use the same code.

`addWallet.state` is one of:

| State | Meaning |
|-------|---------|
| `hidden` | Adding wallets is not offered on this installation (the same case as the `feature_off` error) |
| `available` | An owner can add a wallet |
| `not_enterprise` | Adding wallets needs the Enterprise plan |
| `at_cap` | The organization has the most wallets allowed (`cap`, the primary included) |
| `unavailable` | Adding is blocked for now (for example, the organization is halted) |

For every state but `hidden` and `available`, `reason` is a message to show.

Without a session, key or token the call returns `401` with `code: "unauthorized"`; a caller who is not a member, or a key or token of another organization, gets `403` with `code: "forbidden"`.

### Wallets of Each Workflow

```http
GET /api/organizations/{organizationId}/wallets/assignments
```

Who can call it is the same as for List Wallets. Lists every workflow of the organization with the wallet it signs with, its fallback, and what its latest signing run did.

```json
{
  "assignments": [
    {
      "workflowId": "wf_...",
      "name": "Payroll",
      "projectId": null,
      "enabled": true,
      "deactivatedAt": null,
      "triggerType": "Schedule",
      "walletId": "wallet_...",
      "fallbackWalletId": "wallet_...",
      "lastRunWalletId": "wallet_...",
      "lastRunUsedFallback": true,
      "lastRunFallbackChainIds": [8453]
    }
  ],
  "wallets": [
    {
      "id": "wallet_...",
      "label": "Primary",
      "address": "0x...",
      "isPrimary": true
    }
  ],
  "canChange": true,
  "choicesOpen": true,
  "planState": "open",
  "safeSender": false
}
```

`fallbackWalletId` is `null` when the workflow has none. `deactivatedAt` is when the workflow was deactivated through the admin API, or `null`. `triggerType` is the type of the workflow's trigger, or `null` when it has none. `lastRunWalletId` is the wallet its latest signing run started with (among its last 20 runs), or `null` when none of those signed. `lastRunUsedFallback` is `true` when that run moved to its fallback on any chain, and `lastRunFallbackChainIds` lists those chains.

`wallets` lists the organization's active EVM wallets with checksummed addresses, the primary first. `canChange` is `true` for owners and admins signed in with a session whose active organization is this one; they change a workflow's wallets with [Set the Workflow's Wallet](/api/workflows#set-the-workflows-wallet). `choicesOpen` is `false` when a workflow can only keep its wallets or move to the primary, and `planState` says why: `locked` off the Enterprise plan or where this installation allows only one wallet, `unknown` while the plan cannot be checked. `safeSender` is `true` when the organization sends default writes from a Safe on some chain. An organization with no wallet yet gets empty lists.

### Start Adding a Wallet

```http
POST /api/organizations/{organizationId}/wallets/requests
```

**Owner only.** The owner must have an authenticator app set up. Checks the label and email, then emails a 6-digit code to the new address. An organization has one open request at a time: a new request, from any owner, replaces the open one. Only the owner who started a request can resend its code or confirm it. While any request in the organization is still being finished (`create_pending`), a new one is refused with that code for about 3 minutes; a new request after that cancels the one being finished.

#### Request Body

```json
{
  "label": "Treasury",
  "email": "treasury@example.com"
}
```

- `label`: 1 to 40 characters, no hidden or control characters, not `Primary` (kept for the primary wallet), and different from the other wallets' labels without regard to case (`Treasury` and `treasury` clash).
- `email`: a real inbox. Disposable addresses are refused, and so are the placeholder addresses that wallet sign-in accounts get, and an inbox another wallet of the organization uses (`name+tag@example.com` counts as `name@example.com`).

An organization can start at most five requests in any 24 hours. A request stays open for 24 hours; each code in it works for 10 minutes, and you can ask for a new one.

#### Response

```json
{
  "requestId": "req_...",
  "codeExpiresAt": "2026-01-01T00:10:00.000Z",
  "resendsLeft": 2,
  "ownerFactors": ["totp"]
}
```

`ownerFactors` is `["totp"]` for email and social sign-in accounts, and `["wallet", "totp"]` for wallet accounts.

If the code email cannot be sent, the request is still saved: the `503` `email_send_failed` answer carries its `requestId` and `ownerFactors`, so you can ask for a new code with the next endpoint instead of starting again. Keep the `requestId`: there is no call that lists open requests, and starting again counts toward the five a day.

### Send a New Code

```http
POST /api/organizations/{organizationId}/wallets/requests/{requestId}/resend
```

**Owner only.** Refused, like the other calls, once the organization can no longer add wallets (for example after leaving Enterprise). Emails a new code; once it is sent, the earlier one stops working and the five tries start again. At most two per request. If this email cannot be sent, nothing changes: the earlier code, if it arrived and has not expired, still works, and the resend is not counted.

```json
{
  "codeExpiresAt": "2026-01-01T00:20:00.000Z",
  "resendsLeft": 1
}
```

### Confirm and Create the Wallet

```http
POST /api/organizations/{organizationId}/wallets/requests/{requestId}/confirm
```

**Owner only.** Creates the wallet once both checks pass. The request, its email code and the plan are checked first: a request or code that has expired, a code with no tries left, an organization that can no longer add wallets, or a wallet still being made (`create_pending`) is refused before your authenticator code is used. When the body carries every factor you need (a 6-digit `code`, and `signature` on wallet accounts), the email code is checked next, so a wrong one uses neither your authenticator code nor your signature: fix it and send the same body again. Then the owner check runs.

#### Request Body

```json
{
  "walletEmailCode": "123456",
  "code": "654321",
  "signature": "0x..."
}
```

- `walletEmailCode`: the code sent to the new wallet's email. Each code works for 10 minutes and allows five wrong tries. The right code costs no try, so a retry after a wrong authenticator code or `create_failed` can send it again.
- `code`: the owner's authenticator code. Each authenticator code is accepted once, including one you just used to sign in, set up your authenticator, make new backup codes or confirm another action. Once the owner check has run, the code is used up even if creation then fails: the next attempt needs the next code from your app.
- `signature`: wallet accounts only. Send the request first without it: the answer is `401` with `code: "signature_required"` and a `challenge`, the message to sign. Sign the `challenge` exactly as returned with `personal_sign` (EIP-191), from the wallet you sign in with, then send the same body with `signature` added. Only the latest challenge is accepted, for 5 minutes, and it is used up once the owner check passes: a retry after that (for example after `create_failed`) starts again without `signature` to get a new challenge. Refusals that come before the owner check (an email-code error with every factor sent, or a closed request) leave the challenge usable.

```json
{
  "error": "Confirm this action to continue.",
  "code": "signature_required",
  "challenge": "KeeperHub action confirmation\n\nAction: wallet_create\nConfirms: adding an EVM wallet\nOrganization: Acme\nOrganization ID: org_...\nNew wallet: Treasury\nRecovery email: treasury@example.com\nNonce: ...",
  "required": ["wallet", "totp"]
}
```

#### Response

```json
{
  "wallet": {
    "id": "wallet_...",
    "label": "Treasury",
    "address": "0x...",
    "isPrimary": false,
    "emailMasked": "tr***@example.com",
    "email": "treasury@example.com",
    "canSend": false,
    "createdAt": "2026-01-01T00:05:00.000Z"
  }
}
```

If creation fails part way (`503` `create_failed`, or `500`), retry while the email code is valid, with the same `walletEmailCode`, a new authenticator code and, on wallet accounts, a new signature. A right email code costs no try, and the retry reuses what the first attempt set up, so it never creates a second wallet. If the wallet was in fact created (for example, the answer was lost), the retry gets `409` `request_used` with the new wallet's `walletId`: list the wallets to see it. If the key service gave no clear answer (it timed out, the connection dropped, or the wallet was still being made when the answer came), the answer is `409` `create_pending`: the wallet may still be finishing. For about 3 minutes, confirm and new requests are refused with that code, before any factor is used; then confirm again with a new authenticator code (the same email code, while it is valid) so the late result is found instead of a second one made.

### Rename a Wallet

```http
PATCH /api/organizations/{organizationId}/wallets/{walletId}
```

**Owner only.** Body: `{ "label": "Payouts" }`. Returns `{ "id": "wallet_...", "label": "Payouts" }`. Any wallet can be renamed, the primary included, on any plan. The same label rules apply as when adding; only the primary may be labelled `Primary`.

### Wallet Errors

Refusals carry `error` (a message to show) and `code`. An unexpected `500` carries `error` only.

Calls made with a session pass the app's own checks first. A `POST` or `PATCH` without the app's `Origin` (or `Referer`) header, or with another site's, gets `403` `{"error":"Invalid origin"}`, with no `code`. A session from a country the account has not verified gets `403` `ip_verification_required`: verify the sign-in in a browser, then try again.

| Status | `code` | When |
|--------|--------|------|
| 400 | `label_invalid` | The label is empty, too long, has hidden characters, or is `Primary` on an added wallet |
| 400 | `email_invalid` | Not a valid or accepted email address |
| 400 | `wallet_email_code_invalid` | Wrong email code |
| 401 | `session_required` | Add, resend, confirm, rename: not signed in |
| 401 | `unauthorized` | List: no session, or no valid API key or MCP OAuth token. Other sign-in refusals keep their own code, such as `403` `mfa_pending` |
| 401 | `signature_required` | Confirm, wallet accounts: sign the returned `challenge` |
| 401 | `factors_required` | Confirm: the authenticator `code` is missing or not 6 digits |
| 401 | `mfa_code_invalid` | Confirm: wrong authenticator code, or one already used; wait for the next code |
| 401 | `wallet_signature_invalid` | Confirm: the signature does not match the latest challenge or the wallet you sign in with |
| 401 | `wallet_not_linked` | Confirm: your wallet account has no wallet linked to sign with |
| 403 | `not_owner` | You are not an owner of the organization (a viewer gets `viewer_read_only`) |
| 403 | `forbidden` | List: you are not a member, or the key or token belongs to another organization |
| 403 | `mfa_not_enrolled` | Set up an authenticator app first |
| 403 | `mfa_pending`, `mfa_enrollment_required`, `org_mfa_enrollment_required` | Any call from a session that has not finished two-factor sign-in, or whose account or organization requires two-factor authentication it does not have |
| 403 | `feature_off` | Adding wallets is not offered on this installation |
| 403 | `not_enterprise` | The organization is not on the Enterprise plan |
| 404 | `not_found` | List, from a session: the `X-Organization-Id` header or your active organization names one you cannot use |
| 404 | `request_not_found` | The request does not exist or is not yours, or was replaced by a newer request; start again |
| 404 | `wallet_not_found` | Rename: no such wallet in this organization |
| 409 | `org_halted` | The organization is halted |
| 409 | `at_cap` | The organization has the most wallets allowed |
| 409 | `no_primary` | The organization has no wallet yet |
| 409 | `label_taken` | Another wallet has that label (case is ignored) |
| 409 | `email_taken` | Another wallet uses that inbox (`name+tag@` counts as `name@`) |
| 409 | `request_used` | The request already added its wallet; the answer carries `walletId` |
| 409 | `create_pending` | Confirm: still being finished; wait about 3 minutes, then confirm with a new authenticator code. Start: a request is still being finished; try again in about 3 minutes (that cancels it) |
| 409 | `request_conflict` | Rare: another request was started at the same moment; try again |
| 410 | `request_expired` | The request is older than 24 hours; start again |
| 410 | `wallet_email_code_expired` | The email code expired; send a new one, or start again when no resends are left |
| 429 | `request_limit` | Five requests in the last 24 hours; try again later |
| 429 | `wallet_email_code_tries_used` | Five wrong email codes; send a new one, or start again when no resends are left |
| 429 | `resend_limit` | No more codes for this request; start again |
| 429 | `rate_limited` | Confirm: too many attempts; wait the number of seconds in the `Retry-After` header |
| 500 | `server_misconfigured` | Confirm: the owner check could not run; nothing changed |
| 503 | `plan_unknown` | The plan could not be checked; try again |
| 503 | `email_send_failed` | The code email could not be sent (see above) |
| 503 | `create_failed` | The wallet could not be created; retry as described above |
