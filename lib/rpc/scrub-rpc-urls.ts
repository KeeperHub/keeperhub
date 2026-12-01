/**
 * Strip secrets out of any URL substrings inside an arbitrary string.
 *
 * Defense-in-depth pipeline:
 *   0. Mask userinfo (`user:password@`) after any `scheme://`.
 *   1. Drop query strings and fragments on any http(s)/ws(s) URL.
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
 * `scrubSentryEvent` below applies this to outbound Sentry events, which is
 * the only path that carries a raw provider error without going through
 * `buildErrPayload` first.
 *
 * Every exported scrubber here also removes signed raw transactions (see
 * scrub-signed-transactions.ts): the same error text that carries a provider
 * URL can carry the signed bytes of a refused send.
 */

import {
  scrubSignedTransactions,
  scrubSignedTransactionsInPlace,
} from "./scrub-signed-transactions";

const URL_RE = /\bhttps?:\/\/[^\s)'"<>]+|wss?:\/\/[^\s)'"<>]+/gi;
// Userinfo after any "scheme://", masked up to its "@" (the last one before
// the first "/", "?" or "#"); unclear cases mask the whole token (host lost).
// One pass.
const USERINFO_MAX = 4096;
const USERINFO_STOP_RE = /[\s"'<>]/;
const WHITESPACE_RE = /\s/;
const SCHEME_CHAR_RE = /[a-z0-9+.-]/i;
const QUERY_MARK_RE = /[?#]/;
const AUTHORITY_END_RE = /[/?#]/;
// host:port, or a bare "[...]" IPv6 host.
const HOST_PORT_RE =
  /^(?:(?:[a-z0-9.-]+|\[[0-9a-f:.]+\]):\d{1,5}|\[[0-9a-f:.]+\])(?:[/?#]|$)/i;
// After a quote stop, any of these before the "@" ends the token.
const PAST_STOP_BREAK_RE = /[/",{}<>]/g;

// A ":" in the authority that is not a port or IPv6: a password may follow.
function hasPassword(authority: string): boolean {
  return authority.includes(":") && !HOST_PORT_RE.test(authority);
}

function maskedSpan(span: string, truncated: boolean): string {
  const cut = span.search(AUTHORITY_END_RE);
  const authority = cut === -1 ? span : span.slice(0, cut);
  // An "@" past the authority is in the path or query ("/@user", "?to=a@b"),
  // unless a password with a raw "/" came first ("redis://:p/w@cache").
  const at =
    authority.includes("@") || !hasPassword(authority)
      ? authority.lastIndexOf("@")
      : span.lastIndexOf("@");
  if (at === -1) {
    // Cut off with a ":" in it: likely a long password, so fail closed.
    return truncated && span.includes(":") ? "[REDACTED]" : span;
  }
  // A "?" or "#" before that "@" (an email in a query, a "#" in a password):
  // the userinfo end is unclear, so mask it all.
  const mark = span.search(QUERY_MARK_RE);
  if (mark !== -1 && mark < at) {
    return "[REDACTED]";
  }
  return `[REDACTED]${span.slice(at)}`;
}

// Index of the first stop character (or "://") from `from`, before `limit`.
function tokenEnd(text: string, from: number, limit = text.length): number {
  let end = from;
  while (
    end < limit &&
    !USERINFO_STOP_RE.test(text.charAt(end)) &&
    !text.startsWith("://", end)
  ) {
    end += 1;
  }
  return end;
}

// Forward-only lookups, cached so the whole pass stays linear.
type Lookahead = { at: number; space: number; brk: number };

function nextAt(text: string, from: number, cache: Lookahead): number {
  if (cache.at !== -1 && cache.at < from) {
    cache.at = text.indexOf("@", from);
  }
  return cache.at;
}

function nextBreak(text: string, from: number, cache: Lookahead): number {
  if (cache.brk !== -1 && cache.brk < from) {
    PAST_STOP_BREAK_RE.lastIndex = from;
    cache.brk = PAST_STOP_BREAK_RE.exec(text)?.index ?? -1;
  }
  return cache.brk;
}

function nextSpace(text: string, from: number, cache: Lookahead): number {
  if (cache.space < from) {
    let i = from;
    while (i < text.length && !WHITESPACE_RE.test(text.charAt(i))) {
      i += 1;
    }
    cache.space = i;
  }
  return cache.space;
}

// A password stopped by a quote, "<", ">" or "://" that holds that character:
// the last "@" before the next space or break, or -1.
function userinfoPastStop(
  text: string,
  start: number,
  end: number,
  cache: Lookahead
): number {
  const stoppedEarly =
    end < text.length && !WHITESPACE_RE.test(text.charAt(end));
  if (!(stoppedEarly && hasPassword(text.slice(start, end)))) {
    return -1;
  }
  const afterStop = end + (text.startsWith("://", end) ? 3 : 1);
  const at = nextAt(text, afterStop, cache);
  const space = nextSpace(text, afterStop, cache);
  const brk = nextBreak(text, afterStop, cache);
  const stop = Math.min(
    space,
    brk === -1 ? text.length : brk,
    start + USERINFO_MAX
  );
  if (at === -1 || at >= stop) {
    return -1;
  }
  return text.lastIndexOf("@", stop - 1);
}

function maskUserinfo(text: string): string {
  let out = "";
  let copied = 0;
  const cache: Lookahead = { at: text.indexOf("@"), space: -1, brk: 0 };
  let sep = text.indexOf("://");
  while (sep !== -1) {
    const start = sep + 3;
    const limit = Math.min(text.length, start + USERINFO_MAX);
    let end = tokenEnd(text, start, limit);
    if (sep > 0 && SCHEME_CHAR_RE.test(text.charAt(sep - 1))) {
      const span = text.slice(start, end);
      // Stopped inside the authority: the password may run past the stop.
      const past = AUTHORITY_END_RE.test(span)
        ? -1
        : userinfoPastStop(text, start, end, cache);
      if (past === -1) {
        const truncated = end === limit && limit < text.length;
        const masked = maskedSpan(span, truncated);
        if (masked !== span) {
          out += `${text.slice(copied, start)}${masked}`;
          // A span masked whole past the cap also hides the rest of its token.
          end = masked === "[REDACTED]" ? tokenEnd(text, end) : end;
          copied = end;
        }
      } else {
        out += `${text.slice(copied, start)}[REDACTED]`;
        copied = past;
        end = past;
      }
    }
    sep = text.indexOf("://", Math.max(end, start));
  }
  return out + text.slice(copied);
}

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

// A query or a fragment ("#access_token=...") can carry a secret: both are
// masked from the first "?" or "#".
const QUERY_OR_FRAGMENT_RE = /[?#]/;

function maskUrl(url: string): string {
  const queryIdx = url.search(QUERY_OR_FRAGMENT_RE);
  const base = queryIdx === -1 ? url : url.slice(0, queryIdx);

  let masked = base;
  for (const pattern of PROVIDER_KEY_PATTERNS) {
    masked = masked.replace(pattern, (match) => {
      const slash = match.lastIndexOf("/");
      return slash >= 0
        ? `${match.slice(0, slash + 1)}[REDACTED]`
        : "[REDACTED]";
    });
  }

  return queryIdx === -1 ? masked : `${masked}${url[queryIdx]}[REDACTED-QUERY]`;
}

function maskRpcUrls(text: string): string {
  if (!text) {
    return text;
  }
  return maskUserinfo(text).replace(URL_RE, maskUrl);
}

/**
 * The parts of a Sentry event that carry free text an SDK error can have
 * inlined a provider URL into. Structural rather than imported from
 * `@sentry/*` so this module stays dependency-free; the real `ErrorEvent` is
 * assignable to it at the `beforeSend` call site.
 */
type ScrubbableSentryEvent = {
  message?: string;
  logentry?: { message?: string };
  exception?: { values?: { value?: string }[] };
  breadcrumbs?: { message?: string }[];
  extra?: unknown;
  contexts?: unknown;
};

/**
 * Scrub provider secrets out of an outbound Sentry event, in place.
 *
 * `logSystemError`/`logSystemWarn` scrub the Loki payload via `buildErrPayload`
 * but hand `captureException` the original Error, so a viem/ethers error whose
 * message inlines a keyed RPC URL reaches Sentry verbatim. The `exception`
 * sweep covers the `cause` chain too: the LinkedErrors integration flattens it
 * into additional `exception.values` entries, each of which is scrubbed here.
 */
export function scrubSentryEvent(event: ScrubbableSentryEvent): void {
  if (event.message !== undefined) {
    event.message = scrubRpcUrls(event.message);
  }
  if (event.logentry?.message !== undefined) {
    event.logentry.message = scrubRpcUrls(event.logentry.message);
  }
  for (const value of event.exception?.values ?? []) {
    if (value.value !== undefined) {
      value.value = scrubRpcUrls(value.value);
    }
  }
  for (const breadcrumb of event.breadcrumbs ?? []) {
    if (breadcrumb.message !== undefined) {
      breadcrumb.message = scrubRpcUrls(breadcrumb.message);
    }
  }
  // Signed transactions can also sit in structured parts (breadcrumb data,
  // extra, contexts), so sweep the event. sdkProcessingMetadata is never
  // sent and can hold SDK internals.
  try {
    for (const [key, value] of Object.entries(event)) {
      if (key !== "sdkProcessingMetadata") {
        scrubSignedTransactionsInPlace(value);
      }
    }
  } catch {
    // Never drop the event over the sweep.
  }
}

const URL_PLACEHOLDER = "[REDACTED-URL]";
// A fragment with a parameter ("#access_token=..."); "#rate-limit" is kept.
const SECRET_FRAGMENT_RE = /#[^#]*=/;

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
  return maskUserinfo(text).replace(URL_RE, URL_PLACEHOLDER);
}

/**
 * Replace a URL with a placeholder only when it looks provider- or
 * secret-related: known provider host, a key-shaped path segment, a query
 * string, a fragment with a parameter, or a previously masked `[REDACTED]`
 * segment. Plain URLs (e.g. a user's own webhook endpoint in a webhook step
 * error) pass through, so this is safe on error text from arbitrary steps.
 */
function replaceSecretUrls(text: string): string {
  if (!text) {
    return text;
  }
  return maskUserinfo(text).replace(URL_RE, (url) => {
    if (
      url.includes("?") ||
      SECRET_FRAGMENT_RE.test(url) ||
      url.includes("[REDACTED]")
    ) {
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
