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
  scrubStringsInPlace,
} from "./scrub-signed-transactions";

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

function maskUrl(url: string): string {
  const queryIdx = url.indexOf("?");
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

  return queryIdx === -1 ? masked : `${masked}?[REDACTED-QUERY]`;
}

function maskRpcUrls(text: string): string {
  if (!text) {
    return text;
  }
  return text.replace(URL_RE, maskUrl);
}

/**
 * The parts of a Sentry event that carry free text an SDK error can have
 * inlined a provider URL into. Structural rather than imported from
 * `@sentry/*` so this module stays dependency-free; the real `ErrorEvent` and
 * `TransactionEvent` are assignable to it at the hook call sites.
 */
type ScrubbableSentryEvent = {
  message?: string;
  logentry?: { message?: string };
  exception?: {
    values?: { value?: string; stacktrace?: { frames?: unknown } }[];
  };
  threads?: { values?: { stacktrace?: { frames?: unknown } }[] };
  breadcrumbs?: { message?: string; data?: Record<string, unknown> }[];
  extra?: unknown;
  contexts?: unknown;
  request?: {
    url?: string;
    query_string?: unknown;
    headers?: Record<string, string>;
    cookies?: unknown;
    data?: unknown;
  };
  transaction?: string;
  spans?: { description?: string; data?: Record<string, unknown> }[];
};

// The Sentry name check, stricter than the stored-data SENSITIVE_KEYS below:
// weak words match as a whole name part (camelCase, "_", "-", ".", spaces,
// brackets; a plural "s" or digits ignored), strong words anywhere.
const CREDENTIAL_WORDS = new Set([
  "token",
  "key",
  "apikey",
  "secret",
  "password",
  "passwd",
  "passphrase",
  "pwd",
  "pass",
  "phrase",
  "auth",
  "authorization",
  "credential",
  "session",
  "sid",
  "sessid",
  "jwt",
  "bearer",
  "otp",
  "totp",
  "hotp",
  "csrf",
  "xsrf",
  "payment",
  "verifier",
  "mnemonic",
  "seed",
  "entropy",
  "private",
  "priv",
  "privkey",
  "pk",
  "sig",
  "signature",
  "cookie",
  "hmac",
  "code",
  "cvv",
  "ssn",
]);
// One-part names that join words ("accesstoken", "x-csrftoken", "apikey").
const COMPOUND_SUFFIXES: readonly [string, string][] = [
  ["token", "token"],
  ["secret", "secret"],
  ["password", "password"],
  ["passwd", "passwd"],
  ["passphrase", "passphrase"],
  ["signature", "signature"],
  ["cookie", "cookie"],
  ["mnemonic", "mnemonic"],
  ["apikey", "apikey"],
  ["privkey", "privkey"],
  ["privatekey", "privkey"],
  ["authkey", "auth"],
  ["secretkey", "secret"],
  ["accesskey", "key"],
  ["signingkey", "key"],
  ["sessionkey", "session"],
  ["sessionid", "session"],
  ["authcode", "auth"],
];
const COMPOUND_PREFIXES = [
  "password",
  "passwd",
  "secret",
  "privkey",
  "privatekey",
  "apikey",
  "mnemonic",
];
// Personal data and connection strings, by whole name (lowercase, no "_"/"-").
const PERSONAL_NAMES = new Set([
  "databaseurl",
  "connectionstring",
  "fromemail",
  "creditcard",
  "cardnumber",
  "phonenumber",
  "socialsecurity",
]);
// Headers add single sign-on words.
const SIGN_ON_WORDS = new Set(["sso", "saml", "identity", "xsrf"]);
const NAME_PART_SPLIT_RE =
  /(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])|[\s_[\]-]+/;
const NAME_JOINERS_RE = /[_-]/g;
const TRAILING_DIGITS_RE = /\d+$/;
// Error and status code names: a known code, a word code or a 1-4 digit one
// is kept; "?code=" in a query only as a known code. Not verificationCode etc.
const ERROR_CODE_NAMES = new Set([
  "code",
  "errorcode",
  "statuscode",
  "httpcode",
  "reasoncode",
  "jsonrpccode",
  "exitcode",
  "paniccode",
]);
// The only names kept readable although they hold a credential word
// (lowercase, no "_" or "-"); a key value under them is still redacted.
const KEPT_NAMES = new Set([
  ...ERROR_CODE_NAMES,
  // Web3 fields that hold public data.
  "tokenaddress",
  "tokenid",
  "tokenids",
  "tokensymbol",
  "tokendecimals",
  "tokenname",
  "tokenamount",
  "tokenin",
  "tokenout",
  "keyid",
  "keyhash",
  "publickey",
  "poolkey",
  "codehash",
  "bytecode",
  "authority",
  // Request correlation (the idempotency-key header too).
  "idempotencykey",
  // Sentry labels the app sends that hold no secret (sources: commit message).
  "apikeyid",
  "credentialid",
  "credentialtype",
  "paymentid",
  "setcookiecount",
  "hasgetsetcookie",
  "keyversion",
  "contractkey",
  "authresult",
  "paymentstatus",
  "sessioncount",
]);
// An address stays readable under a "token"-only name (sellToken); a 0x + 64
// hex value (could be a private key) never does.
const ADDRESS_RE = /^0x[0-9a-f]{40}$/i;
// Known codes; recheck the ethers list on upgrade. A word code: "expired",
// "invalid_api_key", "RATE_LIMITED", "1020" (not an OTP such as "123456").
const WORD_CODE_RE =
  /^(?:[a-z]{1,32}(?:_[a-z]{1,32}){0,7}|[A-Z]{1,32}(?:_[A-Z]{1,32}){1,7}|\d{1,4})$/;
const ETHERS_CODES = new Set([
  "UNKNOWN_ERROR",
  "NOT_IMPLEMENTED",
  "UNSUPPORTED_OPERATION",
  "NETWORK_ERROR",
  "SERVER_ERROR",
  "TIMEOUT",
  "BAD_DATA",
  "CANCELLED",
  "BUFFER_OVERRUN",
  "NUMERIC_FAULT",
  "INVALID_ARGUMENT",
  "MISSING_ARGUMENT",
  "UNEXPECTED_ARGUMENT",
  "VALUE_MISMATCH",
  "CALL_EXCEPTION",
  "INSUFFICIENT_FUNDS",
  "NONCE_EXPIRED",
  "REPLACEMENT_UNDERPRICED",
  "TRANSACTION_REPLACED",
  "UNCONFIGURED_NAME",
  "OFFCHAIN_FAULT",
  "ACTION_REJECTED",
  "UNPREDICTABLE_GAS_LIMIT",
]);
// HTTP status, JSON-RPC (3, -32xxx), EIP-1193 provider codes.
const NUMERIC_CODE_RE =
  /^(?:[1-5]\d{2}|-32\d{3}|3|4001|4100|4200|4900|4901|4902)$/;
// Node errno codes (a fixed list), Node ERR_* and undici UND_ERR_* by shape.
const NODE_ERRNO_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ECONNABORTED",
  "ETIMEDOUT",
  "ESOCKETTIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EADDRINUSE",
  "EADDRNOTAVAIL",
  "EPROTO",
  "EACCES",
  "EPERM",
  "ENOENT",
  "EEXIST",
  "EMFILE",
  "ENFILE",
  "ENOTDIR",
  "EISDIR",
  "ENOTEMPTY",
  "EBUSY",
  "EINVAL",
  "ENOMEM",
  "ENOSPC",
  "EROFS",
  "ECANCELED",
]);
const NODE_CODE_RE = /^(?:ERR_[A-Z_]{3,60}|UND_ERR_[A-Z_]{1,40})$/;
// Solidity type names in a signature; tuples nest up to 4 levels.
const SOLIDITY_TYPE_RE =
  /^(?:address|bool|string|function|bytes\d{0,2}|u?int\d{0,3}|u?fixed(?:\d{1,3}x\d{1,2})?)$/;
const ARRAY_SUFFIX_RE = /(?:\[\d*\])*$/;
const SIGNATURE_HEAD_RE = /^[A-Za-z_$][\w$]{0,63}\(/;
const MAX_TUPLE_DEPTH = 4;
const MAX_SIGNATURE_LENGTH = 512;
const SIGNATURE_PART = "signature";
// Support detail: counts under token-count names, small decimals, symbols.
const TOKEN_COUNT_NAMES = new Set([
  "maxtokens",
  "inputtokens",
  "outputtokens",
  "totaltokens",
  "tokencount",
  "tokens",
  "prompttokens",
  "completiontokens",
]);
const NUMBER_RE = /^\d{1,7}$/;
const SMALL_INT_RE = /^(?:\d|[1-9]\d|1\d\d|2[0-4]\d|25[0-5])$/;
const SYMBOL_RE = /^[A-Za-z0-9.$_-]{1,16}$/;
// An EVM opcode name under "opcode" (REVERT, PUSH1).
const OPCODE_RE = /^[A-Z]{1,14}\d{0,2}$/;
// Weak names whose object value is checked key by key ("payment: {...}").
const CONTAINER_WORDS = new Set(["payment", "session", "auth", "code"]);
// A value that is a key even under a kept name: 64 hex (0x or not), a known
// secret prefix, or a JWT.
const HEX_KEY_RE = /^(?:0x)?[0-9a-fA-F]{64}$/;
const JWT_RE = /^[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}$/;

// Split a type list at top-level commas.
function topLevelParts(list: string): string[] | null {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < list.length; i += 1) {
    const char = list.charAt(i);
    if (char === "(") {
      depth += 1;
    } else if (char === ")") {
      depth -= 1;
      if (depth < 0) {
        return null;
      }
    } else if (char === "," && depth === 0) {
      parts.push(list.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(list.slice(start));
  return depth === 0 ? parts : null;
}

// A comma list of Solidity types (a tuple is a parenthesized list).
function isTypeList(list: string, depth: number): boolean {
  if (list.trim() === "") {
    return true;
  }
  const parts = topLevelParts(list);
  if (parts === null) {
    return false;
  }
  return parts.every((part) => {
    const type = part.trim().replace(ARRAY_SUFFIX_RE, "");
    if (type.startsWith("(") && type.endsWith(")")) {
      return (
        depth < MAX_TUPLE_DEPTH && isTypeList(type.slice(1, -1), depth + 1)
      );
    }
    return SOLIDITY_TYPE_RE.test(type);
  });
}

// "Error(string)", "swap((address,uint256)[],bytes)": types only, no values.
function isSoliditySignature(text: string): boolean {
  if (text.length > MAX_SIGNATURE_LENGTH || !text.endsWith(")")) {
    return false;
  }
  const head = SIGNATURE_HEAD_RE.exec(text);
  return head !== null && isTypeList(text.slice(head[0].length, -1), 1);
}

// The name's one credential word is "signature", as a whole part.
function isSignatureName(words: string[], parts: string[]): boolean {
  return (
    words.length > 0 &&
    words.every((word) => word === SIGNATURE_PART) &&
    parts.some((part) => part.toLowerCase() === SIGNATURE_PART)
  );
}

// Token counts, decimals and symbols under a "token"-only name.
function isSupportDetail(info: NameInfo, text: string): boolean {
  if (!info.tokenOnly) {
    return false;
  }
  const normalized = info.normalized;
  if (TOKEN_COUNT_NAMES.has(normalized)) {
    return NUMBER_RE.test(text);
  }
  if (normalized.endsWith("decimals")) {
    return SMALL_INT_RE.test(text);
  }
  return normalized.endsWith("symbol") && SYMBOL_RE.test(text);
}

function normalizedName(name: string): string {
  return name.toLowerCase().replace(NAME_JOINERS_RE, "");
}

// The credential word a name part is, if any ("accessTokens" -> token).
function partWord(part: string): string | undefined {
  const base = part.toLowerCase().replace(TRAILING_DIGITS_RE, "");
  if (CREDENTIAL_WORDS.has(base)) {
    return base;
  }
  if (base.endsWith("s") && CREDENTIAL_WORDS.has(base.slice(0, -1))) {
    return base.slice(0, -1);
  }
  for (const [suffix, word] of COMPOUND_SUFFIXES) {
    if (base.endsWith(suffix) || base.endsWith(`${suffix}s`)) {
      return word;
    }
  }
  const prefix = COMPOUND_PREFIXES.find((head) => base.startsWith(head));
  return prefix === "privatekey" ? "privkey" : prefix;
}

// Strong words count anywhere in a name, also joined ("dbpasswordhash").
const STRONG_SUBSTRINGS: readonly [string, string][] = [
  ["password", "password"],
  ["passwd", "passwd"],
  ["passphrase", "passphrase"],
  ["secret", "secret"],
  ["privatekey", "privkey"],
  ["privkey", "privkey"],
  ["mnemonic", "mnemonic"],
  ["seedphrase", "seed"],
  ["credential", "credential"],
];

// Every credential word in a name: strong words anywhere, the rest as whole
// parts. In a dotted namespace ("code.function") only strong words count.
function credentialWords(name: string): string[] {
  const joined = normalizedName(name);
  const words = STRONG_SUBSTRINGS.filter(([text]) => joined.includes(text)).map(
    ([, word]) => word
  );
  const segments = name.split(".");
  for (const [i, segment] of segments.entries()) {
    for (const part of segment.split(NAME_PART_SPLIT_RE)) {
      const word = partWord(part);
      if (
        word !== undefined &&
        (i === segments.length - 1 || STRONG_WORDS.has(word))
      ) {
        words.push(word);
      }
    }
  }
  return words;
}

// Strong words: any unquoted value after them is redacted. Values after the
// other (weak) words are redacted only when they look like a secret.
const STRONG_WORDS = new Set([
  "apikey",
  "password",
  "passwd",
  "passphrase",
  "pwd",
  "pass",
  "secret",
  "private",
  "priv",
  "privkey",
  "entropy",
  "credential",
  "mnemonic",
  "seed",
  "phrase",
]);
// Word lists hold spaces: an unquoted value runs to the line end.
const LINE_WORDS = new Set(["mnemonic", "seed", "phrase", "passphrase"]);

// Everything the scan needs about a name, worked out once per name.
type NameInfo = {
  credential: boolean;
  strong: boolean;
  line: boolean;
  signature: boolean;
  tokenOnly: boolean;
  kept: boolean;
  container: boolean;
  authorization: boolean;
  normalized: string;
};

// Names repeat a lot; the cache (and the last name) keeps them cheap.
const NAME_CACHE = new Map<string, NameInfo>();
const NAME_CACHE_MAX = 1024;
const lastName: { name: string; info?: NameInfo } = { name: "" };

function nameInfo(name: string): NameInfo {
  if (name === lastName.name && lastName.info !== undefined) {
    return lastName.info;
  }
  const info = NAME_CACHE.get(name) ?? newNameInfo(name);
  lastName.name = name;
  lastName.info = info;
  return info;
}

function newNameInfo(name: string): NameInfo {
  const segment = name.slice(name.lastIndexOf(".") + 1);
  const normalized = normalizedName(segment);
  const parts = segment.split(NAME_PART_SPLIT_RE).filter(Boolean);
  const words = credentialWords(name);
  const personal = PERSONAL_NAMES.has(normalized);
  const credential = words.length > 0 || personal;
  const tokenOnly = words.every((word) => word === "token");
  const info = {
    credential,
    strong:
      credential &&
      (personal ||
        normalizedName(name).includes("apikey") ||
        words.some((w) => STRONG_WORDS.has(w))),
    container:
      words.length > 0 && words.every((word) => CONTAINER_WORDS.has(word)),
    line: credential && words.some((word) => LINE_WORDS.has(word)),
    signature: credential && isSignatureName(words, parts),
    tokenOnly,
    kept: KEPT_NAMES.has(normalized),
    authorization: normalized.endsWith("authorization"),
    normalized,
  };
  if (NAME_CACHE.size >= NAME_CACHE_MAX) {
    NAME_CACHE.clear();
  }
  NAME_CACHE.set(name, info);
  return info;
}

function isCredentialName(name: string): boolean {
  return nameInfo(name).credential;
}

// A key even under a kept name: 64 hex, a known secret prefix, or a JWT.
function isKeyValue(text: string): boolean {
  SECRET_PREFIX_RE.lastIndex = 0;
  return (
    HEX_KEY_RE.test(text) || SECRET_PREFIX_RE.test(text) || JWT_RE.test(text)
  );
}

// A credential-named value kept readable: a boolean, null or literal; any
// value under a kept name that is not a key; a code under an error code name;
// an address under a "token"-only name; a Solidity signature; or support
// detail. 64 hex never is.
function isPublicValue(name: string, value: unknown, inQuery = false): boolean {
  if (value === null || typeof value === "boolean") {
    return true;
  }
  if (typeof value !== "string" && typeof value !== "number") {
    return false;
  }
  const text = String(value);
  if (LITERALS.has(text)) {
    return true;
  }
  if (HEX_KEY_RE.test(text)) {
    return false;
  }
  const info = nameInfo(name);
  if (ERROR_CODE_NAMES.has(info.normalized)) {
    return isKnownCode(text) || (!inQuery && WORD_CODE_RE.test(text));
  }
  if (info.kept) {
    return !isKeyValue(text);
  }
  if (ADDRESS_RE.test(text)) {
    return info.tokenOnly;
  }
  if (info.signature && isSoliditySignature(text)) {
    return true;
  }
  if (isSupportDetail(info, text)) {
    return true;
  }
  if (info.normalized === "opcode") {
    return OPCODE_RE.test(text);
  }
  return false;
}

function isKnownCode(text: string): boolean {
  return (
    ETHERS_CODES.has(text) ||
    NUMERIC_CODE_RE.test(text) ||
    NODE_ERRNO_CODES.has(text) ||
    NODE_CODE_RE.test(text)
  );
}

// With sendDefaultPii the SDK attaches every request header (error and
// transaction events): API keys, cookies, payment credentials.
function isCredentialHeader(name: string): boolean {
  return (
    credentialWords(name).length > 0 ||
    name
      .split(NAME_PART_SPLIT_RE)
      .some((part) => SIGN_ON_WORDS.has(part.toLowerCase()))
  );
}

function dropCredentialHeaders(event: ScrubbableSentryEvent): void {
  const request = event.request;
  if (!request) {
    return;
  }
  request.cookies = undefined;
  const headers = request.headers ?? {};
  for (const [name, value] of Object.entries(headers)) {
    const kept = KEPT_NAMES.has(normalizedName(name));
    if (kept ? isKeyValue(String(value)) : isCredentialHeader(name)) {
      headers[name] = REDACTED;
    }
  }
}

const REDACTED = "[REDACTED]";
const QUERY_SEPARATORS = new Set(["&", ";", "#", "?"]);
const QUERY_SEPARATOR_SPLIT_RE = /[&;#?]/;
const PLUS_RE = /\+/g;
const PERCENT_RE = /%[0-9a-f]{2}/i;
const NESTED_QUERY_RE = /[?#]/;
// A value ends at a quote, ")", "]", "}" or ","; the stopper is kept.
const VALUE_STOP_RE = /["'()[\]{},]/;

function decoded(text: string): string {
  try {
    return decodeURIComponent(text.replace(PLUS_RE, " "));
  } catch {
    return text;
  }
}

// Names decoded up to twice ("%2574oken" is "token").
function decodedName(name: string): string {
  const once = decoded(name);
  return PERCENT_RE.test(once) ? decoded(once) : once;
}

// The value itself: inside its quotes, or up to its stopper.
function valueCore(value: string): string {
  const quote = value[0];
  if (quote === '"' || quote === "'") {
    const close = value.indexOf(quote, 1);
    return close === -1 ? value.slice(1) : value.slice(1, close);
  }
  const stop = value.search(VALUE_STOP_RE);
  return stop === -1 ? value : value.slice(0, stop);
}

const CLOSING_BRACKETS: Record<string, string> = {
  "[": "]",
  "(": ")",
  "{": "}",
};

// Index just past the bracket closing the one at `from`, or -1. Brackets in
// quoted strings are skipped (escaped JSON: quoteAware false).
function bracketEnd(text: string, from = 0, quoteAware = true): number {
  let depth = 0;
  let quote = "";
  for (let i = from; i < text.length; i += 1) {
    const char = text.charAt(i);
    if (quote) {
      if (char === "\\") {
        i += 1;
      } else if (char === quote) {
        quote = "";
      }
    } else if (quoteAware && (char === '"' || char === "'" || char === "`")) {
      quote = char;
    } else if (char in CLOSING_BRACKETS) {
      depth += 1;
    } else if (char === "]" || char === ")" || char === "}") {
      depth -= 1;
      if (depth === 0) {
        return i + 1;
      }
    }
  }
  return -1;
}

// A credential value: quoted to its closing quote, bracketed to its closing
// bracket (else whole), plain up to its stopper. Idempotent.
function redactValue(value: string): string {
  if (value.startsWith(REDACTED)) {
    return value;
  }
  const first = value.charAt(0);
  if (first === '"' || first === "'") {
    const close = value.indexOf(first, 1);
    return close === -1 ? REDACTED : `${REDACTED}${value.slice(close + 1)}`;
  }
  if (first in CLOSING_BRACKETS) {
    const end = bracketEnd(value);
    return end === -1 ? REDACTED : `${REDACTED}${value.slice(end)}`;
  }
  const stop = value.search(VALUE_STOP_RE);
  return stop === -1 ? REDACTED : `${REDACTED}${value.slice(stop)}`;
}

// Whether text holds a "?" / "#" run with a credential-named pair. Does not
// look into nested values, so it stays linear.
function hasCredentialPair(text: string): boolean {
  for (const [, , query] of text.matchAll(QUERY_PART_RE)) {
    for (const pair of (query ?? "").split(QUERY_SEPARATOR_SPLIT_RE)) {
      const eq = pair.indexOf("=");
      if (eq > 0 && isCredentialName(decodedName(pair.slice(0, eq)))) {
        return true;
      }
    }
  }
  return false;
}

// A percent-encoded value hiding a credential query (decoded up to twice, or
// still encoded with a query after that) is redacted whole.
function hidesNestedCredential(value: string): boolean {
  let inner = value;
  for (let round = 0; round < 2 && PERCENT_RE.test(inner); round += 1) {
    inner = decoded(inner);
    if (NESTED_QUERY_RE.test(inner) && hasCredentialPair(inner)) {
      return true;
    }
  }
  return (
    inner !== value &&
    PERCENT_RE.test(inner) &&
    NESTED_QUERY_RE.test(inner) &&
    inner.includes("=")
  );
}

function redactPair(pair: string): string {
  const eq = pair.indexOf("=");
  if (eq === -1) {
    return pair;
  }
  const name = pair.slice(0, eq);
  const value = pair.slice(eq + 1);
  const plainName = decodedName(name);
  if (isCredentialName(plainName)) {
    return isPublicValue(plainName, valueCore(value), true)
      ? pair
      : `${name}=${redactValue(value)}`;
  }
  return hidesNestedCredential(value) ? `${name}=${REDACTED}` : pair;
}

// Index just past one pair starting at `start`: up to the next "&", ";",
// "#" or "?", but a quoted value right after "=" runs to its closing quote.
function pairEnd(query: string, start: number): number {
  let i = start;
  while (i < query.length && !QUERY_SEPARATORS.has(query.charAt(i))) {
    const next = query.charAt(i + 1);
    if (query.charAt(i) === "=" && (next === '"' || next === "'")) {
      const close = query.indexOf(next, i + 2);
      i = close === -1 ? query.length : close + 1;
    } else {
      i += 1;
    }
  }
  return i;
}

// Pairs split on "&", ";", "#" or "?" (a "?" inside a value starts a new
// query); credential-named values redacted, the rest kept as they are.
function redactQueryText(query: string): string {
  let out = "";
  let start = 0;
  while (start <= query.length) {
    const end = pairEnd(query, start);
    out += redactPair(query.slice(start, end));
    if (end < query.length) {
      out += query[end];
    }
    start = end + 1;
  }
  return out;
}

// query_string comes as text, [name, value] pairs or an object.
function redactQuery(query: unknown): unknown {
  if (typeof query === "string") {
    return redactQueryText(query);
  }
  if (Array.isArray(query)) {
    return query.map((pair) =>
      Array.isArray(pair) &&
      isCredentialName(String(pair[0])) &&
      !isPublicValue(String(pair[0]), pair[1], true)
        ? [pair[0], REDACTED]
        : pair
    );
  }
  if (typeof query === "object" && query !== null) {
    redactFields(query as Record<string, unknown>, 0, true);
  }
  return query;
}

const MAX_FIELD_DEPTH = 32;

// Each object walked once per depth (again if met nearer), 32 levels at most;
// shared and circular objects stay cheap.
function redactFields(
  fields: Record<string, unknown>,
  depth: number,
  inQuery = false,
  seen: WeakMap<object, number> = new WeakMap()
): void {
  const seenAt = seen.get(fields);
  if (depth > MAX_FIELD_DEPTH || (seenAt !== undefined && seenAt <= depth)) {
    return;
  }
  seen.set(fields, depth);
  for (const [name, value] of Object.entries(fields)) {
    if (isCredentialName(name)) {
      if (!isPublicValue(name, value, inQuery)) {
        fields[name] = REDACTED;
      }
    } else if (typeof value === "object" && value !== null) {
      redactFields(value as Record<string, unknown>, depth + 1, inQuery, seen);
    }
  }
}

// A request body: credential-named object fields redacted, text dropped whole
// (it cannot be redacted field by field with confidence).
function redactBody(data: unknown): unknown {
  if (typeof data === "string") {
    return "[REDACTED-BODY]";
  }
  if (typeof data === "object" && data !== null) {
    redactFields(data as Record<string, unknown>, 0);
  }
  return data;
}

// The incoming request: credential query parameters and body fields
// redacted. Its URL (key and query masked) is left to the event sweep.
function scrubIncomingRequest(event: ScrubbableSentryEvent): void {
  const request = event.request;
  if (!request) {
    return;
  }
  if (request.query_string !== undefined) {
    request.query_string = redactQuery(request.query_string);
  }
  if (request.data !== undefined) {
    request.data = redactBody(request.data);
  }
}

// A "?" / "#" run: whitespace or a quote ends it, but a quoted value after "="
// runs to its closing quote. Masked URLs ("?[REDACTED-QUERY]") hold no "=".
const QUERY_PART_RE = /([?#])((?:[^\s"']|(?<==)(?:"[^"\n]*"?|'[^'\n]*'?))*)/g;

function redactQueryParts(text: string): string {
  return text.replace(
    QUERY_PART_RE,
    (_match, separator: string, query: string) =>
      `${separator}${redactQueryText(query)}`
  );
}

// Sentry text: a long field is scrubbed over a window past the 64 KB cap,
// then cut at a delimiter before the cap, so no secret is cut open.
const MAX_SENTRY_TEXT = 64 * 1024;
const SCRUB_WINDOW_EXTRA = 16 * 1024;
const TRUNCATED_MARK = " [TRUNCATED]";
const CUT_DELIMITERS = new Set([
  " ",
  "\n",
  "\t",
  ",",
  ";",
  "&",
  '"',
  "'",
  ")",
  "]",
  "}",
]);
const HEX_DIGIT_RE = /[0-9a-fA-F]/;
const MIN_CUT_HEX_RUN = 200;
const MAX_HEX_WALK = 4096;

function scrubSentryTextWhole(text: string): string {
  return redactKeyValuePairs(
    redactAuthCredentials(
      redactQueryParts(scrubRpcUrls(redactChatWebhookUrls(text)))
    )
  );
}

// The head of `text` up to the last delimiter before `max`, without the
// last 4 KB of a long hex run (a signed tx body) that touches the cut.
function cutHead(text: string, max: number): string {
  let cut = Math.min(text.length, max);
  while (cut > 0 && !CUT_DELIMITERS.has(text.charAt(cut - 1))) {
    cut -= 1;
  }
  let head = text.slice(0, cut === 0 ? max : cut);
  const end = CUT_DELIMITERS.has(head.at(-1) ?? "")
    ? head.length - 1
    : head.length;
  const floor = Math.max(0, end - MAX_HEX_WALK);
  let hexStart = end;
  while (hexStart > floor && HEX_DIGIT_RE.test(head.charAt(hexStart - 1))) {
    hexStart -= 1;
  }
  if (
    hexStart >= 2 &&
    (head.charAt(hexStart - 1) === "x" || head.charAt(hexStart - 1) === "X") &&
    head.charAt(hexStart - 2) === "0"
  ) {
    hexStart -= 2;
  }
  if (end - hexStart >= MIN_CUT_HEX_RUN) {
    head = head.slice(0, hexStart);
  }
  return head;
}

// Text this event already scrubbed: the sweep does not scan it again.
let scrubbedTexts: Set<string> | undefined;

function scrubSentryText(text: string): string {
  if (scrubbedTexts?.has(text)) {
    return text;
  }
  const scrubbed = scrubSentryTextOnce(text);
  scrubbedTexts?.add(scrubbed);
  return scrubbed;
}

function scrubSentryTextOnce(text: string): string {
  if (
    text.length <= MAX_SENTRY_TEXT ||
    (text.endsWith(TRUNCATED_MARK) &&
      text.length <= MAX_SENTRY_TEXT + TRUNCATED_MARK.length)
  ) {
    return scrubSentryTextWhole(text);
  }
  const window = scrubSentryTextWhole(
    text.slice(0, MAX_SENTRY_TEXT + SCRUB_WINDOW_EXTRA)
  );
  return `${cutHead(window, MAX_SENTRY_TEXT)}${TRUNCATED_MARK}`;
}

// Credential-named pairs (JSON, Node inspect, KEY=value, "k => v"): quoted
// (also curly quotes and backticks; unclosed ends at the line end), Buffer,
// Symbol, an object dump or typed array ("Mnemonic {", "<ref *1> Foo {",
// "Buffer(32) [Uint8Array] ["), array / object, number, or a plain value
// (stops at ":" / "=" so a nested pair is rescanned).
const GROUP_NAME_RE = /\(\?<([A-Za-z]+)>/g;

function compilePairs(source: string): CompiledPairs {
  const index: GroupIndex = {};
  let count = 0;
  const unnamed = source.replace(GROUP_NAME_RE, (_, name: string) => {
    count += 1;
    index[name] = count;
    return "(";
  });
  return { pattern: new RegExp(unnamed, "g"), index };
}

// The source names its groups (all of them); the scan runs an unnamed copy
// and reads groups by index (no groups object per match: about 2x faster).
const KEY_VALUE_SOURCE = String.raw`(?:"(?<dqKey>[^"\\\n]{1,64})"|'(?<sqKey>[^'\\\n]{1,64})'|(?<![\w$"'\\-])(?<bareKey>[A-Za-z_$][\w$-]{0,63})\]?|(?<=["'\x60“‘])(?<quotedKey>[A-Za-z_$][\w$-]{0,63})(?=\s{0,16}=))\s{0,16}(?:=>|[:=])\s{0,16}(?:"(?<dq>(?:[^"\\\n]|\\[^\n]?)*)(?<dqEnd>"|(?=\n)|$)|'(?<sq>(?:[^'\\\n]|\\[^\n]?)*)(?<sqEnd>'|(?=\n)|$)|\x60(?<bt>(?:[^\x60\\\n]|\\[^\n]?)*)(?<btEnd>\x60|(?=\n)|$)|“(?<cdq>[^”\n]*)(?<cdqEnd>”|(?=\n)|$)|‘(?<csq>[^’\n]*)(?<csqEnd>’|(?=\n)|$)|(?<buffer><Buffer(?: [0-9a-fA-F]{2})*(?: \.\.\. \d{1,9} more bytes)?(?:>|[ .\w]{0,24}$))|(?<symbol>Symbol\([^)\n]*(?:\)|(?=\n)|$))|(?<typed>(?:<ref \*\d{1,9}> )?(?:\[(?:[\w$]{1,64}: null prototype|(?:Async|Generator|AsyncGenerator)?Function(?:: [\w$]{1,64}| \(anonymous\)))\] )?(?:[A-Z][\w$]{0,63}(?:\(\d{1,9}\))?(?: \[[\w$]+\])?\s{0,4})?)(?<bracket>[[{])|(?<num>-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?n?)(?![\w.])|(?<plain>[^\s,;&"'\x60)\]}][^\s,;&"'\x60)\]}:=]*))`;
const KEY_VALUE = compilePairs(KEY_VALUE_SOURCE);
// The same inside an escaped JSON string ({\"apiKey\":\"X\"}).
const ESCAPED_KEY_VALUE_SOURCE = String.raw`\\"(?<name>[^"\\\n]{1,64})\\"\s{0,4}:\s{0,4}(?:\\"(?<dq>(?:[^"\\\n]|\\[^"\n])*)(?<dqEnd>\\"|\\?(?=\n)|\\?$)|(?<bracket>[[{])|(?<num>-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?n?)(?![\w.]))`;
const ESCAPED_KEY_VALUE = compilePairs(ESCAPED_KEY_VALUE_SOURCE);

// One matched pair: where its value starts and ends (quotes included), its
// quotes, and the index of an opening bracket if it has one.
type PairKind = "quoted" | "bracket" | "fixed" | "plain";
type PairMatch = {
  name: string;
  kind: PairKind;
  value: string;
  valueStart: number;
  valueEnd: number;
  quote: string;
  closeQuote: string;
  bracketAt: number;
};
type GroupIndex = Record<string, number>;
type CompiledPairs = { pattern: RegExp; index: GroupIndex };

function group(
  match: RegExpExecArray,
  index: GroupIndex,
  name: string
): string | undefined {
  const at = index[name];
  return at === undefined ? undefined : match[at];
}

// [value group, end group, opening quote, closing quote]
const QUOTE_GROUPS: readonly [string, string, string, string][] = [
  ["dq", "dqEnd", '"', '"'],
  ["sq", "sqEnd", "'", "'"],
  ["bt", "btEnd", "`", "`"],
  ["cdq", "cdqEnd", "“", "”"],
  ["csq", "csqEnd", "‘", "’"],
];
const ESCAPED_QUOTE_GROUPS: readonly [string, string, string, string][] = [
  ["dq", "dqEnd", '\\"', '\\"'],
];

function readPair(match: RegExpExecArray, index: GroupIndex): PairMatch {
  const name =
    group(match, index, "dqKey") ??
    group(match, index, "sqKey") ??
    group(match, index, "bareKey") ??
    (group(match, index, "quotedKey") as string);
  return readValue(match, index, name, QUOTE_GROUPS);
}

function readEscapedPair(match: RegExpExecArray, index: GroupIndex): PairMatch {
  const name = group(match, index, "name") as string;
  return readValue(match, index, name, ESCAPED_QUOTE_GROUPS);
}

function readValue(
  match: RegExpExecArray,
  index: GroupIndex,
  name: string,
  quotes: readonly [string, string, string, string][]
): PairMatch {
  const valueEnd = match.index + match[0].length;
  const pair: PairMatch = {
    name,
    kind: "plain",
    value: "",
    valueStart: valueEnd,
    valueEnd,
    quote: "",
    closeQuote: "",
    bracketAt: -1,
  };
  // The value alternatives exclude each other: the most common goes first.
  const plain = group(match, index, "plain") ?? group(match, index, "num");
  if (plain !== undefined) {
    pair.value = plain;
    pair.valueStart = valueEnd - plain.length;
    return pair;
  }
  if (group(match, index, "bracket") !== undefined) {
    pair.kind = "bracket";
    pair.bracketAt = valueEnd - 1;
    pair.valueStart =
      pair.bracketAt - (group(match, index, "typed")?.length ?? 0);
    return pair;
  }
  for (const [valueGroup, endGroup, open, close] of quotes) {
    const value = group(match, index, valueGroup);
    if (value !== undefined) {
      const end = group(match, index, endGroup) ?? "";
      pair.kind = "quoted";
      pair.value = value;
      pair.valueStart = valueEnd - end.length - value.length - open.length;
      pair.quote = open;
      pair.closeQuote = end === close ? close : "";
      return pair;
    }
  }
  const fixed = group(match, index, "buffer") ?? group(match, index, "symbol");
  pair.kind = "fixed";
  pair.value = fixed ?? "";
  pair.valueStart = valueEnd - pair.value.length;
  return pair;
}

// Unquoted values: a run to whitespace or a closing delimiter, or the line.
const RUN_RE = /[^\s,;&"'`)\]}]*/y;
const LINE_RE = /[^\r\n]*/y;
const QUOTE_CHARS = new Set(['"', "'", "`"]);
// Literals kept readable under any name: they say what is missing.
const LITERALS = new Set([
  "undefined",
  "null",
  "true",
  "false",
  "NaN",
  "Infinity",
]);
// Secret-shaped values after a weak word.
const SECRET_PREFIX_RE =
  /(?:sk_|pk_|rk_|kh_|wfb_|ghp_|gho_|github_pat_|xox[abpr]-|AKIA|ASIA|eyJ|AIza|ya29\.|glpat-)/y;
const NOT_LETTER_RE = /[^A-Za-z]/;
const LETTER_RE = /[A-Za-z]/;
const DIGIT_RE = /\d/;
const UPPER_RE = /[A-Z]/g;
const LOWER_RE = /[a-z]/g;
const SENTENCE_END = new Set([".", "!", "?", ":"]);
// Only the head of a long value is checked, so repeated runs stay linear.
const SHAPE_HEAD = 64;

function isSecretShaped(text: string, start: number, end: number): boolean {
  let last = end;
  while (last > start && SENTENCE_END.has(text.charAt(last - 1))) {
    last -= 1;
  }
  SECRET_PREFIX_RE.lastIndex = start;
  if (SECRET_PREFIX_RE.test(text) && SECRET_PREFIX_RE.lastIndex <= last) {
    return true;
  }
  const length = last - start;
  if (length < 8) {
    return false;
  }
  const head = text.slice(start, Math.min(last, start + SHAPE_HEAD));
  if (
    length >= 16 &&
    LETTER_RE.test(head) &&
    (DIGIT_RE.test(head) || isMixedCase(head))
  ) {
    return true;
  }
  return NOT_LETTER_RE.test(head.slice(0, 8));
}

// Random letters mix cases about evenly; a camelCase name ("slippageTolerance")
// has far fewer capitals than a quarter of its letters.
function isMixedCase(head: string): boolean {
  const upper = head.match(UPPER_RE)?.length ?? 0;
  const lower = head.match(LOWER_RE)?.length ?? 0;
  return upper > 0 && lower > 0 && upper * 3 >= lower;
}

// The end of a "f(type,...)" signature starting at `from`, or -1.
const SIGNATURE_CHAR_RE = /[\w$,()[\] ]/;

function signatureEnd(text: string, from: number): number {
  let depth = 0;
  const limit = Math.min(text.length, from + MAX_SIGNATURE_LENGTH);
  for (let i = from; i < limit; i += 1) {
    const char = text.charAt(i);
    if (!SIGNATURE_CHAR_RE.test(char)) {
      return -1;
    }
    if (char === "(") {
      depth += 1;
    } else if (char === ")") {
      depth -= 1;
      if (depth === 0) {
        return i + 1;
      }
    }
  }
  return -1;
}

// Run ends for one pass: a start inside the last run shares its end.
type RunMemo = { from: number; to: number; line: boolean };

function unquotedEnd(
  text: string,
  from: number,
  line: boolean,
  memo: RunMemo
): number {
  if (memo.line === line && from >= memo.from && from <= memo.to) {
    return memo.to;
  }
  const pattern = line ? LINE_RE : RUN_RE;
  pattern.lastIndex = from;
  const to = pattern.test(text) ? pattern.lastIndex : from;
  memo.from = from;
  memo.to = to;
  memo.line = line;
  return to;
}

// Where a credential-named unquoted value ends, or -1 to keep it.
function plainEnd(
  text: string,
  pair: PairMatch,
  info: NameInfo,
  memo: RunMemo
): number {
  const runEnd = unquotedEnd(text, pair.valueStart, false, memo);
  const isNumber =
    DIGIT_RE.test(pair.value.charAt(0)) || pair.value.startsWith("-");
  if (
    !(info.strong || isNumber || isSecretShaped(text, pair.valueStart, runEnd))
  ) {
    return -1;
  }
  if (runEnd - pair.valueStart <= SHAPE_HEAD) {
    const run = text.slice(pair.valueStart, runEnd);
    if (LITERALS.has(run) || isPublicValue(pair.name, run)) {
      return -1;
    }
  }
  if (info.line) {
    return unquotedEnd(text, pair.valueStart, true, memo);
  }
  // Keep a backslash that escapes the quote ending the run (\"key=v\").
  const escaped =
    runEnd - 1 > pair.valueStart &&
    text.charAt(runEnd - 1) === "\\" &&
    QUOTE_CHARS.has(text.charAt(runEnd));
  return escaped ? runEnd - 1 : runEnd;
}

// An Authorization value redactAuthCredentials masked: "Token [REDACTED]" or
// [REDACTED], alone or as every item of a list.
const MASKED_AUTH = String.raw`(?:[A-Za-z][\w-]{0,31} )?\[REDACTED\]`;
const MASKED_AUTH_RE = new RegExp(`^${MASKED_AUTH}$`);
const MASKED_ITEM = String.raw`(?:"${MASKED_AUTH}"|'${MASKED_AUTH}'|\[REDACTED\])`;
const MASKED_LIST_RE = new RegExp(
  String.raw`^\s*${MASKED_ITEM}(?:\s*,\s*${MASKED_ITEM})*\s*$`
);

function isAuthRedacted(
  text: string,
  pair: PairMatch,
  quoteAware: boolean
): boolean {
  if (pair.kind === "quoted") {
    return MASKED_AUTH_RE.test(pair.value);
  }
  if (pair.kind === "bracket") {
    // "Bearer [REDACTED]" reads as a typed dump: "Bearer" then a bracket.
    if (text.startsWith(REDACTED, pair.bracketAt)) {
      return true;
    }
    const close = bracketEnd(text, pair.bracketAt, quoteAware);
    return (
      close !== -1 &&
      MASKED_LIST_RE.test(text.slice(pair.bracketAt + 1, close - 1))
    );
  }
  const after = pair.valueStart + pair.value.length;
  return (
    text.startsWith(REDACTED, pair.valueStart) ||
    (pair.kind === "plain" && text.startsWith(` ${REDACTED}`, after))
  );
}

// The first key of a JSON object ("k":) or a util.inspect one (k: 'v').
const OBJECT_KEY_RE =
  /\s*(?:\\?"[^"\\\n]{1,64}\\?"\s*:|[A-Za-z_$][\w$]{0,63}: (?:['"`\d[{-]|true\b|false\b|null\b|undefined\b))/y;
const MAX_LIST_SCAN = 4096;
const SPACE_RE = /\s/;

function startsWithKey(text: string, from: number): boolean {
  OBJECT_KEY_RE.lastIndex = from;
  return OBJECT_KEY_RE.test(text);
}

// A list whose every item is a JSON or inspect object (scanned up to 4 KB).
function isObjectList(
  text: string,
  open: number,
  quoteAware: boolean
): boolean {
  const close = bracketEnd(text, open, quoteAware);
  if (close === -1 || close - open > MAX_LIST_SCAN) {
    return false;
  }
  let depth = 0;
  let quote = "";
  let expectItem = true;
  for (let i = open + 1; i < close - 1; i += 1) {
    const char = text.charAt(i);
    if (quote) {
      if (char === "\\") {
        i += 1;
      } else if (char === quote) {
        quote = "";
      }
    } else if (expectItem && SPACE_RE.test(char)) {
      // Whitespace before the next item.
    } else if (expectItem && (char !== "{" || !startsWithKey(text, i + 1))) {
      return false;
    } else {
      expectItem = false;
      if (quoteAware && (char === '"' || char === "'" || char === "`")) {
        quote = char;
      } else if (char === "{" || char === "[") {
        depth += 1;
      } else if (char === "}" || char === "]") {
        depth -= 1;
      } else if (char === "," && depth === 0) {
        expectItem = true;
      }
    }
  }
  return !expectItem;
}

// A JSON or inspect object, or a list of them, under a payment, session, auth
// or code name; anything else (unquoted values, "Set(1) {...}") goes whole.
function opensObjects(
  text: string,
  pair: PairMatch,
  quoteAware: boolean
): boolean {
  if (!nameInfo(pair.name).container || pair.valueStart !== pair.bracketAt) {
    return false;
  }
  if (text.charAt(pair.bracketAt) === "{") {
    return startsWithKey(text, pair.bracketAt + 1);
  }
  return isObjectList(text, pair.bracketAt, quoteAware);
}

// Five quote types, so five levels cover unescaped nesting; the cap bounds
// the rest.
const MAX_QUOTE_DEPTH = 5;

// An unclosed bracket redacts to the end of the text and ends the pass: one
// scan per bracket, so it stays linear and fails closed.
function redactPairs(
  text: string,
  pairs: CompiledPairs,
  read: (match: RegExpExecArray, index: GroupIndex) => PairMatch,
  quoteAware: boolean,
  depth = 0
): string {
  let out = "";
  let copied = 0;
  const memo: RunMemo = { from: -1, to: -1, line: false };
  const { pattern, index } = pairs;
  pattern.lastIndex = 0;
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    const pair = read(match, index);
    const info = nameInfo(pair.name);
    let end = pair.valueEnd;
    if (info.authorization && isAuthRedacted(text, pair, quoteAware)) {
      // Left to redactAuthCredentials, which keeps the scheme.
      continue;
    }
    if (
      pair.kind === "bracket" &&
      info.credential &&
      opensObjects(text, pair, quoteAware)
    ) {
      // An object under a weak name ("payment: {...}"): check its own keys.
      pattern.lastIndex = pair.bracketAt + 1;
      continue;
    }
    if (pair.kind === "plain") {
      const signature =
        info.signature && pair.value.includes("(")
          ? signatureEnd(text, pair.valueStart)
          : -1;
      if (
        signature !== -1 &&
        isSoliditySignature(text.slice(pair.valueStart, signature))
      ) {
        // Kept only when nothing is glued after ")" ("Error(string)0x..").
        end = unquotedEnd(text, signature, false, memo);
        if (end === signature) {
          pattern.lastIndex = signature;
          continue;
        }
      } else {
        end = info.credential ? plainEnd(text, pair, info, memo) : -1;
      }
      if (end === -1) {
        // A plain value stops at ":" / "=": rescan it for a nested pair.
        pattern.lastIndex = pair.valueStart;
        continue;
      }
    } else if (!info.credential) {
      if (pair.kind === "quoted" && depth < MAX_QUOTE_DEPTH) {
        // A quoted message can hold a pair ("bad password=x"): scan it alone.
        const inner = redactPairs(
          pair.value,
          pairs,
          read,
          quoteAware,
          depth + 1
        );
        pattern.lastIndex = pair.valueEnd;
        if (inner !== pair.value) {
          const innerStart = pair.valueStart + pair.quote.length;
          out += text.slice(copied, innerStart) + inner;
          copied = innerStart + pair.value.length;
        }
      }
      continue;
    } else if (
      pair.kind === "quoted" &&
      (pair.value === "" ||
        pair.value === REDACTED ||
        isPublicValue(pair.name, pair.value))
    ) {
      continue;
    }
    out += text.slice(copied, pair.valueStart);
    if (pair.kind === "bracket") {
      const close = bracketEnd(text, pair.bracketAt, quoteAware);
      if (close === -1) {
        return `${out}${REDACTED}`;
      }
      end = close;
    }
    out += `${pair.quote}${REDACTED}${pair.closeQuote}`;
    copied = end;
    pattern.lastIndex = end;
  }
  return out + text.slice(copied);
}

function redactKeyValuePairs(text: string): string {
  const plain = redactPairs(text, KEY_VALUE, readPair, true);
  return redactPairs(plain, ESCAPED_KEY_VALUE, readEscapedPair, false);
}

// Parts of a span's URL that hold the path or query, with no host: a
// provider key sits in them (Alchemy /v2/<key>, Infura /v3/<key>).
const SPAN_URL_PART_KEYS = [
  "url.path",
  "url.query",
  "http.target",
  "http.query",
  "http.fragment",
  "url.fragment",
];
const QUERY_KEYS = new Set([
  "url.query",
  "http.query",
  "http.fragment",
  "url.fragment",
]);
const PATH_KEYS = new Set(["url.path", "http.target"]);
const SPAN_HEADER_PREFIX = /^http\.(request|response)\.header\./i;

// Provider key segments masked in a bare path ("/v2/<key>"); its query or
// fragment is kept for the parameter redaction.
function maskPathKeys(path: string): string {
  const queryIdx = path.search(NESTED_QUERY_RE);
  return queryIdx === -1
    ? maskUrl(path)
    : `${maskUrl(path.slice(0, queryIdx))}${path.slice(queryIdx)}`;
}

// Credential parameters redacted in a query attribute (a leading "?" or "#"
// stays on its first pair) or in any "?" / "#" run in another value.
function redactAttributeQuery(key: string, value: string): string {
  if (QUERY_KEYS.has(key.toLowerCase())) {
    return redactQueryText(value);
  }
  return redactQueryParts(value);
}

// Span or breadcrumb attributes: URL keys masked, credential parameters and
// header attributes redacted; a masked URL's path and query parts blanked.
function scrubUrlAttributes(data: unknown, alreadyMasked: boolean): void {
  if (typeof data !== "object" || data === null) {
    return;
  }
  const attributes = data as Record<string, unknown>;
  let masked = alreadyMasked;
  for (const [key, value] of Object.entries(attributes)) {
    if (typeof value === "string") {
      const name = key.toLowerCase();
      let url = name.includes("url") ? scrubRpcUrls(value) : value;
      if (PATH_KEYS.has(name)) {
        url = maskPathKeys(url);
      }
      masked ||= url !== value;
      attributes[key] = redactAttributeQuery(key, url);
    }
    const header = key.replace(SPAN_HEADER_PREFIX, "");
    if (header !== key && isCredentialHeader(header)) {
      attributes[key] = REDACTED;
    }
  }
  if (masked) {
    for (const key of SPAN_URL_PART_KEYS) {
      if (key in attributes) {
        attributes[key] = REDACTED;
      }
    }
  }
}

// A host-less description ("POST /v2/<key>") is not masked: the SDK always
// writes the full URL there, and url.path / http.target get the path mask.
function scrubSpan(span: { description?: unknown; data?: unknown }): void {
  let masked = false;
  if (typeof span.description === "string") {
    const scrubbed = scrubRpcUrls(span.description);
    masked = scrubbed !== span.description;
    span.description = redactQueryParts(scrubbed);
  }
  scrubUrlAttributes(span.data, masked);
}

// Spans carry provider URLs (outgoing RPC calls, key in the path) and the
// request path and query (incoming).
function scrubSpanUrls(event: ScrubbableSentryEvent): void {
  if (event.transaction !== undefined) {
    event.transaction = scrubSentryText(event.transaction);
  }
  const trace = (event.contexts as { trace?: { data?: unknown } } | undefined)
    ?.trace;
  for (const span of [...(event.spans ?? []), ...(trace ? [trace] : [])]) {
    scrubSpan(span);
  }
}

function scrubBreadcrumbs(event: ScrubbableSentryEvent): void {
  for (const breadcrumb of event.breadcrumbs ?? []) {
    if (breadcrumb.message !== undefined) {
      breadcrumb.message = scrubSentryText(breadcrumb.message);
    }
    // The SDK's http breadcrumbs keep the URL path, key included.
    scrubUrlAttributes(breadcrumb.data, false);
  }
}

// The message and exception text; a non-string value is left as it is.
function scrubEventText(event: ScrubbableSentryEvent): void {
  if (typeof event.message === "string") {
    event.message = scrubSentryText(event.message);
  }
  if (typeof event.logentry?.message === "string") {
    event.logentry.message = scrubSentryText(event.logentry.message);
  }
  for (const value of event.exception?.values ?? []) {
    if (typeof value.value === "string") {
      value.value = scrubSentryText(value.value);
    }
  }
}

// Credential-named fields in extra and contexts objects ({ apiKey: ... }).
function redactExtraFields(event: ScrubbableSentryEvent): void {
  for (const value of [event.extra, event.contexts]) {
    if (typeof value === "object" && value !== null) {
      redactFields(value as Record<string, unknown>, 0);
    }
  }
}

// Stack frame source lines are bundle code, not runtime values: skipped in
// the frames of exceptions and threads only.
const FRAME_SOURCE_KEYS = new Set([
  "context_line",
  "pre_context",
  "post_context",
]);

function stackFrames(event: ScrubbableSentryEvent): WeakSet<object> {
  const frames = new WeakSet<object>();
  const holders = [
    ...(event.exception?.values ?? []),
    ...(event.threads?.values ?? []),
  ];
  for (const holder of holders) {
    const list = holder?.stacktrace?.frames;
    for (const frame of Array.isArray(list) ? list : []) {
      if (typeof frame === "object" && frame !== null) {
        frames.add(frame);
      }
    }
  }
  return frames;
}

// Each pass in its own guard: one throwing pass never skips the others, and
// the event is never dropped.
const EVENT_PASSES: ((event: ScrubbableSentryEvent) => void)[] = [
  scrubEventText,
  redactExtraFields,
  dropCredentialHeaders,
  scrubIncomingRequest,
  scrubBreadcrumbs,
  scrubSpanUrls,
];

/**
 * Scrub provider secrets out of an outbound Sentry event, in place. Used by
 * both `beforeSend` (errors) and `beforeSendTransaction` (traces), on the
 * server, edge and browser.
 *
 * `logSystemError`/`logSystemWarn` scrub the Loki payload via `buildErrPayload`
 * but hand `captureException` the original Error, so a viem/ethers error whose
 * message inlines a keyed RPC URL reaches Sentry verbatim. The `exception`
 * sweep covers the `cause` chain too: the LinkedErrors integration flattens it
 * into additional `exception.values` entries, each of which is scrubbed here.
 */
export function scrubSentryEvent(event: ScrubbableSentryEvent): void {
  scrubbedTexts = new Set();
  for (const pass of EVENT_PASSES) {
    try {
      pass(event);
    } catch {
      // Never drop the event over one pass.
    }
  }
  // Sweep every other string (each top-level key has its own walk budget);
  // sdkProcessingMetadata is never sent and can hold SDK internals.
  try {
    const frames = stackFrames(event);
    const skip = (owner: object, key: string): boolean =>
      frames.has(owner) && FRAME_SOURCE_KEYS.has(key);
    for (const [key, value] of Object.entries(event)) {
      if (key !== "sdkProcessingMetadata") {
        scrubStringsInPlace(value, scrubSentryText, skip);
      }
    }
  } catch {
    // Never drop the event over the sweep.
  } finally {
    scrubbedTexts = undefined;
  }
}

const URL_PLACEHOLDER = "[REDACTED-URL]";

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
