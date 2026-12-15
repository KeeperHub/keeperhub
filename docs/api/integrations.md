---
title: "Integrations API"
description: "KeeperHub Integrations API - manage notification providers and service connections."
---

# Integrations API

Manage integrations for notifications and external services.

## Supported Integration Types

| Type | Description |
|------|-------------|
| `discord` | Discord webhook notifications |
| `slack` | Slack workspace integration |
| `telegram` | Telegram bot messaging |
| `sendgrid` | Email via SendGrid |
| `resend` | Email via Resend |
| `safe` | Safe multisig API integration |
| `webhook` | Custom HTTP webhooks |
| `web3` | Web3 wallet connections |

## List Integrations

```http
GET /api/integrations
```

### Query Parameters

| Parameter | Type | Description |
|-----------|------|-------------|
| `type` | string | Filter by integration type |

### Response

```json
{
  "data": [
    {
      "id": "int_123",
      "name": "My Discord",
      "type": "discord",
      "isManaged": false,
      "address": null,
      "createdAt": "2024-01-01T00:00:00Z",
      "updatedAt": "2024-01-01T00:00:00Z"
    }
  ]
}
```

Note: Integration config is excluded from list responses for security.

`address` is the canonical EIP-55 checksummed wallet address for `web3` integrations, and `null`
for every other type. API consumers must prefer it over `name` when the value is destined for
an on-chain call such as `onBehalfOf`.

## Get Integration

```http
GET /api/integrations/{integrationId}
```

Returns the integration's details and its non-credential configuration.
Credential values, such as an API key, a bot token or a database password, are
never returned by any endpoint. Reference an integration by its id and the
platform supplies the credential when a workflow runs.

For a `web3` integration the response also carries `walletAddress`, the
organization's primary wallet, and `wallets`: every active EVM wallet of the
organization as `{ id, label, address, isPrimary }`, the primary first. Both
give checksummed addresses. With no wallet yet, `walletAddress` is left out and
`wallets` is empty. Which one a workflow signs with is its
[workflow wallet](/api/workflows#workflow-wallet).

## Create Integration

```http
POST /api/integrations
```

### Request Body

```json
{
  "name": "My Slack Integration",
  "type": "slack",
  "config": {
    "webhookUrl": "https://hooks.slack.com/..."
  }
}
```

## Update Integration

```http
PUT /api/integrations/{integrationId}
```

### Request Body

```json
{
  "name": "Updated Name",
  "config": {
    "webhookUrl": "https://new-webhook-url..."
  }
}
```

Omit a credential field, or send it empty, to keep the stored value. Send a
value to replace it.

## Delete Integration

```http
DELETE /api/integrations/{integrationId}
```

## Test Integration

```http
POST /api/integrations/{integrationId}/test
```

Tests the integration credentials and connectivity.

### Request Body (Optional)

```json
{
  "configOverrides": {
    "webhookUrl": "https://test-webhook-url..."
  }
}
```

The `configOverrides` field allows testing with temporary configuration values without modifying the saved integration.

### Response

```json
{
  "status": "success",
  "message": "Integration test successful"
}
```

### Rate Limit

Connection tests are limited to 20 requests per minute for each caller. This limit is shared with `POST /api/integrations/test`. Requests over the limit return `429` with a `Retry-After` header giving the seconds to wait.
