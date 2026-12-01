/**
 * Strip secrets out of any URL substrings inside an arbitrary string.
 *
 * Defense-in-depth pipeline:
 *   1. Drop query strings on any http(s)/ws(s) URL.
 *   2. Mask path segments that look like API keys for known providers
 *      (Alchemy /v2/<key>, Infura /v3/<key>, QuickNode .quiknode.pro/<key>,
 *      Ankr rpc.ankr.com/<chain>/<key>).
 *   3. As a generic fallback, mask any path segment that looks opaque
 *      (32+ chars of base58/base64).
 *
 * The host and the path prefix up to the secret are preserved on purpose so
 * debug output still tells an operator which provider failed. We mask the
 * trailing secret, not the whole URL.
 *
 * Failure mode: if a vendor inlines its key in a shape none of these
 * patterns match (e.g. an opaque 8-char host prefix, or a custom header
 * echoed into a multi-line error body), this helper passes the string
 * through unchanged. The remaining mitigation is the higher-level guidance
 * to log `code` + `shortMessage` instead of full messages (ethers v6 today
 * does not inline `requestUrl` into `shortMessage`).
 *
 * Outbound Sentry events (scrub-sentry-event.ts, the only path that carries
 * a raw provider error without going through `buildErrPayload` first) use
 * `maskProviderKeys` through lib/utils/secret-text.ts.
 *
 * Every exported scrubber here also removes signed raw transactions (see
 * scrub-signed-transactions.ts): the same error text that carries a provider
 * URL can carry the signed bytes of a refused send.
 */

import { scrubSignedTransactions } from "./scrub-signed-transactions";

const URL_RE = /\bhttps?:\/\/[^\s)'"<>]+|wss?:\/\/[^\s)'"<>]+/gi;

// Patterns whose match ends at the secret segment. Each is applied to the
// query-stripped URL; the trailing secret is masked while the provider-
// identifying prefix is kept.
const PROVIDER_KEY_PATTERNS: readonly RegExp[] = [
  // Alchemy:  https://<network>.g.alchemy.com/v2/<KEY>
  // Infura:   https://mainnet.infura.io/v3/<KEY>
  /\/v[23]\/[A-Za-z0-9_-]{16,}/g,
  // QuickNode: https://<name>.<chain>.quiknode.pro/<KEY>/
  /\.quiknode\.pro\/[A-Za-z0-9_-]{16,}/g,
  // Ankr premium: https://rpc.ankr.com/<chain>/<KEY>
  /rpc\.ankr\.com\/[a-z-]+\/[A-Za-z0-9_-]{16,}/g,
  // dRPC load balancer: https://lb.drpc.live/<chain>/<KEY>
  //                     wss://lb.drpc.live/<chain>/<KEY>
  // Explicit pattern (rather than relying on the generic 32+ fallback below)
  // so a future shorter dRPC key still gets caught and the chain segment
  // stays visible in masked output.
  /lb\.drpc\.live\/[a-z0-9-]+\/[A-Za-z0-9_-]{16,}/g,
  // Generic 32+ char opaque path segment as a last-resort mask. Anchored
  // on the leading "/" so it does not eat into hostnames.
  // Kept: 0x + 40 hex (address), 0x + 64 hex within 2 segments after /tx/ or /block/.
  /\/(?!0x[0-9a-fA-F]{40}(?:\/|$))(?!0x[0-9a-fA-F]{64}(?:\/|$)(?<=\/(?:tx|txs|transaction|transactions|block|blocks)(?:\/[^/]{1,64}){0,2}\/0x[0-9a-fA-F]{64}\/?))[A-Za-z0-9_-]{32,}(?=\/|$)/g,
];

/** Provider key segments masked in a URL or path; a query is not touched. */
export function maskProviderKeys(path: string): string {
  let masked = path;
  for (const pattern of PROVIDER_KEY_PATTERNS) {
    masked = masked.replace(pattern, (match) => {
      const slash = match.lastIndexOf("/");
      return slash >= 0
        ? `${match.slice(0, slash + 1)}[REDACTED]`
        : "[REDACTED]";
    });
  }
  return masked;
}

function maskUrl(url: string): string {
  const queryIdx = url.indexOf("?");
  const base = queryIdx === -1 ? url : url.slice(0, queryIdx);
  const masked = maskProviderKeys(base);
  return queryIdx === -1 ? masked : `${masked}?[REDACTED-QUERY]`;
}

function maskRpcUrls(text: string): string {
  if (!text) {
    return text;
  }
  return text.replace(URL_RE, maskUrl);
}

const URL_PLACEHOLDER = "[REDACTED-URL]";
const REDACTED = "[REDACTED]";

// The text patterns below are one set, used by both Sentry and
// lib/utils/redact.ts. SENSITIVE_KEYS is the stored-data name list only.
const SENSITIVE_KEYS = new Set(
  [
    // API Keys
    "apiKey",
    "api_key",
    "apikey",
    "key",

    // Credentials
    "password",
    "passwd",
    "pwd",
    "secret",
    "token",
    "accessToken",
    "access_token",
    "refreshToken",
    "refresh_token",
    "privateKey",
    "private_key",

    // Database
    "databaseUrl",
    "database_url",
    "connectionString",
    "connection_string",

    // Email
    "fromEmail",
    "from_email",

    // Authentication
    "authorization",
    "auth",
    "bearer",

    // Credit Card/Payment
    "creditCard",
    "credit_card",
    "cardNumber",
    "card_number",
    "cvv",
    "ssn",

    // Personal Info
    "phoneNumber",
    "phone_number",
    "socialSecurity",
    "social_security",
  ].map((key) => key.toLowerCase())
);

const SENSITIVE_PATTERNS = [
  /api[_-]?key/i,
  /secret/i,
  /password/i,
  /credential/i,
  /^auth/i,
  /access[_-]?token/i,
  /refresh[_-]?token/i,
  /bearer[_-]?token/i,
  /api[_-]?token/i,
  /session[_-]?token/i,
];

/** A field name whose value is a credential or personal data (any case). */
export function isSensitiveKey(key: string): boolean {
  return (
    SENSITIVE_KEYS.has(key.toLowerCase()) ||
    SENSITIVE_PATTERNS.some((pattern) => pattern.test(key))
  );
}

// Chat webhook URLs carry their secret in the path.
const CHAT_WEBHOOK_URL =
  /\bhttps?:\/\/(?:hooks\.slack\.com|(?:[\w-]+\.)?discord(?:app)?\.com\/api\/webhooks|api\.telegram\.org)[^\s)'"<>]*/gi;
const AUTH_SCHEME_TOKEN = /\b(Bearer|Basic)\s+[\w.~+/=-]+/gi;
// "Authorization: <known scheme> <token>"; Digest or any "k=v" list (AWS SigV4) to end of line, else the value.
const AUTHORIZATION_VALUE =
  /\b(authorization["']?\s*[=:]\s*(?:\[\s*(?=["']))?["']?)(?:(digest)\s+[^\r\n]*|(bearer|basic|token|bot|negotiate|apikey)\s+[^\s"'&,;]+|(?:([a-z][\w-]*)\s+)?[^\r\n"'&,;]*=[^\r\n]*|[^\r\n"'&,;]+)/gi;
const TELEGRAM_BOT_TOKEN = /\b\d{6,}:[\w-]{30,}/g;

/** Slack, Discord and Telegram webhook URLs replaced with a placeholder. */
export function redactChatWebhookUrls(text: string): string {
  return text.replace(CHAT_WEBHOOK_URL, URL_PLACEHOLDER);
}

/**
 * Authorization values (scheme kept; Digest and "k=v" lists such as AWS SigV4
 * to the line end), Bearer and Basic tokens, and Telegram bot tokens masked.
 */
export function redactAuthCredentials(text: string): string {
  return text
    .replace(
      AUTHORIZATION_VALUE,
      (
        _match,
        name: string,
        digest?: string,
        scheme?: string,
        listScheme?: string
      ) => {
        const kept = digest ?? scheme ?? listScheme;
        return `${name}${kept ? `${kept} ` : ""}${REDACTED}`;
      }
    )
    .replace(AUTH_SCHEME_TOKEN, `$1 ${REDACTED}`)
    .replace(TELEGRAM_BOT_TOKEN, REDACTED);
}

/**
 * Hosts we operate or configure as RPC providers (CHAIN_RPC_CONFIG and the
 * public fallbacks). Used by `redactSecretUrls` to drop provider URLs whose
 * path carries no detectable secret - the host itself is what must not reach
 * users.
 */
const KNOWN_PROVIDER_HOSTS =
  /\/\/[^/\s]*(g\.alchemy\.com|infura\.io|quiknode\.pro|rpc\.ankr\.com|drpc\.(live|org)|chain\.techops\.services|publicnode\.com|flashbots\.net|arbitrum\.io|binance\.org|polygon\.technology|solana\.com|tempo\.xyz)/i;

/**
 * Replace EVERY URL with a placeholder. For contexts where any URL is a
 * provider endpoint by construction (RPC failover errors, web3 step errors)
 * and provider identity - including the host - must not reach users.
 * Idempotent: the placeholder contains no URL.
 */
function replaceAllUrls(text: string): string {
  if (!text) {
    return text;
  }
  return text.replace(URL_RE, URL_PLACEHOLDER);
}

/**
 * Replace a URL with a placeholder only when it looks provider- or
 * secret-related: known provider host, a key-shaped path segment, a query
 * string, or a previously masked `[REDACTED]` segment. Plain URLs (e.g. a
 * user's own webhook endpoint in a webhook step error) pass through, so this
 * is safe on error text from arbitrary steps.
 */
function replaceSecretUrls(text: string): string {
  if (!text) {
    return text;
  }
  return text.replace(URL_RE, (url) => {
    if (url.includes("?") || url.includes("[REDACTED]")) {
      return URL_PLACEHOLDER;
    }
    if (KNOWN_PROVIDER_HOSTS.test(url)) {
      return URL_PLACEHOLDER;
    }
    for (const pattern of PROVIDER_KEY_PATTERNS) {
      // Reset lastIndex: these are /g/ regexes shared with maskUrl.
      pattern.lastIndex = 0;
      if (pattern.test(url)) {
        return URL_PLACEHOLDER;
      }
    }
    return url;
  });
}

/**
 * Mask provider secrets in URLs (host kept) and remove signed raw
 * transactions. For error text prefer the clearer `scrubErrorText`.
 */
export function scrubRpcUrls(text: string): string {
  if (!text) {
    return text;
  }
  return scrubSignedTransactions(maskRpcUrls(text));
}

/**
 * Error text safe to log, store or return: provider secrets in URLs masked
 * and signed raw transactions removed. That is all it does: no query, JSON
 * or Authorization redaction here.
 */
export function scrubErrorText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return scrubRpcUrls(text);
}

/** `replaceAllUrls` (every URL to a placeholder), and signed raw txs removed. */
export function redactAllUrls(text: string): string {
  if (!text) {
    return text;
  }
  return scrubSignedTransactions(replaceAllUrls(text));
}

/** `replaceSecretUrls` (secret-looking URLs only), and signed raw txs removed. */
export function redactSecretUrls(text: string): string {
  if (!text) {
    return text;
  }
  return scrubSignedTransactions(replaceSecretUrls(text));
}
