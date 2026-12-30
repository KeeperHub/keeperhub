// Credential names and secret text: one rule set for outbound Sentry events
// and failure alerts. Dependency-free, so the browser Sentry config can use it.

import { maskProviderKeys } from "@/lib/rpc/scrub-rpc-urls";
import { scrubSignedTransactions } from "@/lib/rpc/scrub-signed-transactions";

const REDACTED = "[REDACTED]";

/**
 * How a name marks its value: "strong" and "weak" are credentials (in text a
 * weak one counts only as `name=value` or a quoted name), "code" is kept when
 * the value looks like an error or status code, "token" (a weak name with a
 * `token` head) when it is a token address or symbol.
 */
export type CredentialKind = "none" | "weak" | "strong" | "code" | "token";

// Anywhere in a name ("dbPassword", "clientSecret", "privateKeyHex").
const STRONG_SUBSTRINGS = [
  "password",
  "passwd",
  "passphrase",
  "secret",
  "mnemonic",
  "privatekey",
  "privkey",
];
// The last name part ("seedPhrase", "apiKey"); a whole lowercase name may end with one.
const STRONG_HEADS = new Set([
  "pwd",
  "apikey",
  "cookie",
  "cookies",
  "credential",
  "credentials",
  "seed",
  "phrase",
  "pk",
  "cvv",
  "ssn",
]);
const WEAK_HEADS = new Set([
  "token",
  "auth",
  "authorization",
  "bearer",
  "session",
  "sid",
  "sessid",
  "jwt",
  "otp",
  "totp",
  "hotp",
  "csrf",
  "xsrf",
]);
// "accesstoken", "xsrftoken", "secretkey": one-part names.
const COMPOUND_ENDS = [
  "token",
  "apikey",
  "secretkey",
  "accesskey",
  "signingkey",
  "authkey",
  "sessionkey",
];
// "key" is a credential alone or after one of these ("apiKey", "x-api-key"), not "cacheKey".
const KEY_QUALIFIERS = new Set([
  "api",
  "access",
  "signing",
  "auth",
  "encryption",
  "master",
  "session",
  "client",
  "ssh",
  "hmac",
  "admin",
  "service",
]);
// "errorCode", "status_code": error and status codes; any other "*Code" is a credential.
const ERROR_CODE_QUALIFIERS = new Set([
  "error",
  "err",
  "status",
  "exit",
  "reason",
  "http",
  "response",
  "panic",
  "rpc",
  "jsonrpc",
  "result",
  "return",
  "sql",
  "db",
]);
// Connection strings and personal data, by whole name.
const WHOLE_NAMES = new Set([
  "databaseurl",
  "connectionstring",
  "fromemail",
  "creditcard",
  "cardnumber",
  "phonenumber",
  "socialsecurity",
]);
// In a URL query an id or a signature is an access handle (MCP "?sessionId=", S3 "X-Amz-Signature").
const QUERY_HEADS = new Set(["code", "sig", "signature"]);
// In a header ("x-payment", "PAYMENT-SIGNATURE", "x-hub-signature-256") a signature or payment proof.
const HEADER_HEADS = new Set(["sig", "signature", "payment"]);
const ID_PARTS = new Set(["id", "ids"]);

const NAME_PART_SPLIT_RE =
  /(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])|[^A-Za-z0-9]+/;
const TRAILING_DIGITS_RE = /\d+$/;
// "apiKeys", "refreshTokens": a plural part, but not "status" or "access".
const PLURAL_RE = /(?<=[a-z]{2}[^su])s$/;
// SQLSTATE "23505", Prisma "P2002", "GS013", "OK", "ECONNRESET", "invalid_api_key",
// HTTP and JSON-RPC numbers; a six-digit OTP is not a code.
const CODE_SHAPE_RE =
  /^(?:-?\d{1,5}|[0-9A-Z]{5}|[A-Z][A-Z0-9_]{0,63}|[a-z]+(?:[_./-][a-z]+){0,7})$/;

function nameParts(name: string): string[] {
  const segment = name.slice(name.lastIndexOf(".") + 1);
  return segment
    .split(NAME_PART_SPLIT_RE)
    .map((part) =>
      part.toLowerCase().replace(TRAILING_DIGITS_RE, "").replace(PLURAL_RE, "")
    )
    .filter(Boolean);
}

function headKind(
  parts: string[],
  inQuery: boolean,
  inHeader: boolean
): CredentialKind {
  const head = parts.at(-1) ?? "";
  const before = parts.at(-2);
  if (STRONG_HEADS.has(head)) {
    return "strong";
  }
  if (head === "token") {
    return "token";
  }
  if (WEAK_HEADS.has(head) || (inHeader && HEADER_HEADS.has(head))) {
    return "weak";
  }
  if (head === "key") {
    if (before === "api" || before === "private" || before === "priv") {
      return "strong";
    }
    return before === undefined || KEY_QUALIFIERS.has(before) ? "weak" : "none";
  }
  if (inQuery && QUERY_HEADS.has(head)) {
    return "weak";
  }
  if (head === "code") {
    return before === undefined || ERROR_CODE_QUALIFIERS.has(before)
      ? "code"
      : "weak";
  }
  if (parts.length === 1) {
    const end = COMPOUND_ENDS.find((word) => head.endsWith(word));
    if (end !== undefined) {
      if (end === "apikey") {
        return "strong";
      }
      return end === "token" ? "token" : "weak";
    }
  }
  return "none";
}

function newCredentialKind(name: string, inQuery: boolean): CredentialKind {
  const parts = nameParts(name);
  if (parts.length === 0) {
    return "none";
  }
  // "apiKeyId", "sessionId", "credential_id": a row id, readable outside a
  // URL; in a query it is judged by the name before it.
  if (ID_PARTS.has(parts.at(-1) ?? "")) {
    if (!inQuery || parts.length === 1) {
      return "none";
    }
    parts.pop();
  }
  const joined = parts.join("");
  if (
    WHOLE_NAMES.has(joined) ||
    STRONG_SUBSTRINGS.some((word) => joined.includes(word))
  ) {
    return "strong";
  }
  // A dashed name ("x-payment") is a header name.
  const inHeader = name.slice(name.lastIndexOf(".") + 1).includes("-");
  return headKind(parts, inQuery, inHeader);
}

const KIND_CACHE = new Map<string, CredentialKind>();
const KIND_CACHE_MAX = 2048;

/** The one field-name rule: whole name parts, a precise list, `*Id` kept. */
export function credentialKind(name: string, inQuery = false): CredentialKind {
  const cacheKey = inQuery ? `?${name}` : name;
  const cached = KIND_CACHE.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }
  const kind = newCredentialKind(name, inQuery);
  if (KIND_CACHE.size >= KIND_CACHE_MAX) {
    KIND_CACHE.clear();
  }
  KIND_CACHE.set(cacheKey, kind);
  return kind;
}

// Weak names whose object value is scanned key by key ("session: { userId }").
const CONTAINER_HEADS = new Set(["session"]);

/**
 * False when an object or array under this name is a credential as a whole.
 * An array under a `token` name ("tokens: [USDC, WETH]") is scanned item by item.
 */
export function opensObjects(name: string, value?: object): boolean {
  const kind = credentialKind(name);
  return (
    kind === "none" ||
    kind === "code" ||
    (kind === "token" && Array.isArray(value)) ||
    (kind === "weak" && CONTAINER_HEADS.has(nameParts(name).at(-1) ?? ""))
  );
}

// "0x" + 40 hex, or a short symbol ("USDC", "wstETH", "USDC.e").
const TOKEN_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const TOKEN_SYMBOL_RE =
  /^(?=[^A-Z]*[A-Z])(?!(?:\D*\d){5})[A-Za-z0-9.+-]{1,11}$/;

/** True when a value under a name of this kind is kept as it is. */
export function keepsValue(kind: CredentialKind, value: string): boolean {
  if (kind === "none" || value === "" || value.startsWith(REDACTED)) {
    return true;
  }
  if (kind === "token") {
    return TOKEN_ADDRESS_RE.test(value) || TOKEN_SYMBOL_RE.test(value);
  }
  return kind === "code" && CODE_SHAPE_RE.test(value);
}

// Query or fragment pairs: a credential name's value is redacted, the rest kept.
function redactQuery(query: string): string {
  return query
    .split("&")
    .map((pair) => {
      const eq = pair.indexOf("=");
      if (eq === -1) {
        return pair;
      }
      let name = pair.slice(0, eq);
      try {
        name = decodeURIComponent(name);
      } catch {
        // Keep the raw name.
      }
      const value = pair.slice(eq + 1);
      return keepsValue(credentialKind(name, true), value)
        ? pair
        : `${pair.slice(0, eq)}=${REDACTED}`;
    })
    .join("&");
}

/**
 * A URL, path or query with a provider key in the path masked and credential
 * query or fragment values redacted. The host, the rest of the path and the
 * other parameters stay readable.
 */
export function redactUrl(url: string): string {
  const hashAt = url.indexOf("#");
  const beforeHash = hashAt === -1 ? url : url.slice(0, hashAt);
  const queryAt = beforeHash.indexOf("?");
  const path = queryAt === -1 ? beforeHash : beforeHash.slice(0, queryAt);
  let out = maskProviderKeys(path);
  if (queryAt !== -1) {
    out += `?${redactQuery(beforeHash.slice(queryAt + 1))}`;
  }
  if (hashAt !== -1) {
    out += `#${redactQuery(url.slice(hashAt + 1))}`;
  }
  return out;
}

/** A bare query string ("a=1&key=x", with or without a leading "?"). */
export function redactQueryString(query: string): string {
  const mark = query.startsWith("?") || query.startsWith("#") ? query[0] : "";
  return `${mark}${redactQuery(query.slice(mark.length))}`;
}

// The links in ownership and deletion emails carry their token in the path,
// also in relative paths (breadcrumbs, transaction names).
const OWNERSHIP_LINK_RE =
  /(\/(?:ownership-transfers?|organization-deletions?)\/)[A-Za-z0-9_-]{16,}/g;
const URL_RE = /\bhttps?:\/\/[^\s)'"<>]+|wss?:\/\/[^\s)'"<>]+/gi;
// Chat webhook URLs carry their secret in the path.
const CHAT_WEBHOOK_URL =
  /\bhttps?:\/\/(?:hooks\.slack\.com|(?:[\w-]+\.)?discord(?:app)?\.com\/api\/webhooks|api\.telegram\.org)[^\s)'"<>]*/gi;
const AUTH_SCHEME_TOKEN = /\b(Bearer|Basic)\s+[\w.~+/=-]+/gi;
// "Authorization: <known scheme> <token>"; Digest or any "k=v" list (AWS SigV4) to end of line, else the value.
const AUTHORIZATION_VALUE =
  /\b(authorization["']?\s*[=:]\s*(?:\[\s*(?=["']))?["']?)(?:(digest)\s+[^\r\n]*|(bearer|basic|token|bot|negotiate|apikey)\s+[^\s"'&,;]+|(?:([a-z][\w-]*)\s+)?[^\r\n"'&,;]*=[^\r\n]*|[^\r\n"'&,;]+)/gi;
const TELEGRAM_BOT_TOKEN = /\b\d{6,}:[\w-]{30,}/g;
// "name=value", "name: value", "\"name\":\"value\"": the value is one token
// (up to the next "=" or ":"), the quoted text or a bracketed dump
// ("<Buffer 4c ...>", "[1, 2]"). A kept value is scanned again for pairs.
const PAIR_RE =
  /(?<![\w$.-])(\\?["']?)([A-Za-z_][\w.-]{0,63})\1[ \t]{0,8}([=:])[ \t]{0,8}(?:"((?:[^"\\\r\n]|\\.)*)"|'((?:[^'\\\r\n]|\\.)*)'|\\"([^"\\\r\n]*)\\"|(<[^<>\r\n]*>?|\[[^[\]\r\n]*\]?)|([^\s"'&,;()[\]{}<>=:]+))/g;
// A redacted unquoted value runs on over "=" and ":" ("password=ab:cd").
const BARE_RUN_RE = /[^\s"'&,;()[\]{}<>]*/y;
const KEPT_WORDS = new Set(["true", "false", "null", "undefined"]);
// A word list under one of these whole names runs to the line end, unless it is a number.
const WORD_LIST_PAIR_RE =
  /((?<![\w$.-])(\\?["']?)(?:mnemonic|passphrase|seed[_-]?phrase|seed|phrase)\2[ \t]{0,8}[=:][ \t]{0,8}(?![ \t]))(?!-?\d+(?:\.\d+)?(?![^\s,;]))(?!\[REDACTED)[^"'\r\n]+/gi;
// Prefixed keys anywhere; a bare 64-hex run is left alone (it is also a tx hash).
const PREFIXED_KEYS = [
  "(?:sk|rk)_(?:live_|test_)?[A-Za-z0-9]{16,}",
  "pk_(?:live|test)_[A-Za-z0-9]{16,}",
  String.raw`sk-(?:proj-|ant-)?[\w-]{16,}`,
  String.raw`kh_[A-Za-z0-9][\w-]{11,}`,
  String.raw`wfb_[A-Za-z0-9][\w-]{11,}`,
  "gh[pousr]_[A-Za-z0-9]{20,}",
  String.raw`github_pat_\w{20,}`,
  String.raw`xox[abpr]-[\w-]{8,}`,
  String.raw`glpat-[\w-]{16,}`,
  String.raw`AIza[\w-]{30,}`,
  String.raw`ya29\.[\w.-]{8,}`,
  String.raw`whsec_\w{8,}`,
  String.raw`eyJ[\w-]{8,}\.[\w-]{8,}(?:\.[\w-]*)?`,
  "A(?:KIA|SIA)[A-Z0-9]{16}(?![A-Za-z0-9])",
  // A Stripe client secret ("pi_123_secret_abc").
  String.raw`\w+_secret_\w+`,
];
const PREFIXED_KEY_RE = new RegExp(
  String.raw`(?<![\w-])(?:${PREFIXED_KEYS.join("|")})|-----BEGIN[A-Z ]{0,40}PRIVATE KEY-----[\s\S]*?(?:-----END[A-Z ]{0,40}PRIVATE KEY-----|$)`,
  "g"
);

function redactAuthorization(text: string): string {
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

function redactWordLists(text: string): string {
  return text.replace(WORD_LIST_PAIR_RE, `$1${REDACTED}`);
}

// The redacted pair, or undefined when the pair is kept.
function redactedPair(match: RegExpExecArray): string | undefined {
  const [whole, nameQuote, name, separator, double, single, escaped] = match;
  const value = double ?? single ?? escaped ?? match[7] ?? match[8] ?? "";
  const kind = credentialKind(name);
  // Prose ("Unsupported token: 0x...") names a weak word with ":".
  const counts = kind === "strong" || separator === "=" || nameQuote !== "";
  if (
    !counts ||
    name.toLowerCase() === "authorization" ||
    KEPT_WORDS.has(value) ||
    keepsValue(kind, value)
  ) {
    return;
  }
  let close = "";
  if (double !== undefined) {
    close = '"';
  } else if (single !== undefined) {
    close = "'";
  } else if (escaped !== undefined) {
    close = '\\"';
  }
  const head = whole.slice(0, whole.length - value.length - close.length);
  return `${head}${REDACTED}${close}`;
}

// Where the value starts, inside its quotes.
function valueStart(match: RegExpExecArray, end: number): number {
  const quoted = match[4] ?? match[5];
  if (quoted !== undefined) {
    return end - quoted.length - 1;
  }
  if (match[6] !== undefined) {
    return end - match[6].length - 2;
  }
  return end - (match[7] ?? match[8] ?? "").length;
}

function redactPairs(text: string): string {
  let out = "";
  let copied = 0;
  PAIR_RE.lastIndex = 0;
  let match = PAIR_RE.exec(text);
  while (match !== null) {
    const end = match.index + match[0].length;
    const redacted = redactedPair(match);
    if (redacted === undefined) {
      // Scan a kept value again ("Error: password=x", "\"message\":\"apiKey: x\"").
      PAIR_RE.lastIndex = valueStart(match, end);
    } else {
      let next = end;
      if (match[8] !== undefined) {
        BARE_RUN_RE.lastIndex = end;
        next = end + (BARE_RUN_RE.exec(text)?.[0].length ?? 0);
      }
      out += `${text.slice(copied, match.index)}${redacted}`;
      copied = next;
      PAIR_RE.lastIndex = next;
    }
    match = PAIR_RE.exec(text);
  }
  return out + text.slice(copied);
}

/**
 * Secrets in free text: chat webhook URLs, provider keys in URL paths,
 * credential query values, Authorization values, credential-named pairs,
 * prefixed keys (sk-, kh_, AKIA, JWTs, PEM blocks), signed transactions and
 * ownership-transfer link tokens. The one text redactor for Sentry and failure alerts.
 */
export function redactSecretText(text: string): string {
  if (!text) {
    return text;
  }
  const urls = text
    .replace(CHAT_WEBHOOK_URL, "[REDACTED-URL]")
    .replace(URL_RE, redactUrl)
    .replace(OWNERSHIP_LINK_RE, "$1[REDACTED]");
  return scrubSignedTransactions(
    redactPairs(redactWordLists(redactAuthorization(urls))).replace(
      PREFIXED_KEY_RE,
      REDACTED
    )
  );
}
