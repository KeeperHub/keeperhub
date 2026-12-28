import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import "@/protocols";
import { RUN_FILTER_STATUSES } from "@/lib/analytics/parse-run-filters";
import {
  describeCron,
  IntervalTooSmallError,
  parseIntervalSeconds,
  validateCronExpression,
} from "@/lib/cron-utils";
import type { AuthMethod } from "@/lib/middleware/auth-helpers";
import { getChainIdFromNetwork } from "@/lib/rpc/network-utils";
import { SUPPORTED_CHAIN_IDS } from "@/lib/rpc/types";
import { START_TYPES } from "@/lib/workflow/start-type";
import {
  buildApiCallFailedError,
  parseRetryAfterSeconds,
} from "./api-call-error";
import { withToolLogging } from "./logging";
import { deprecatedToolDescription } from "./mcp-tool-catalog";
import {
  getRequiredScopeForTool,
  isToolAllowed,
  SCOPE_MCP_READ,
  scopeSatisfies,
} from "./oauth-scopes";

type ScopeDeniedContent = {
  content: [{ type: "text"; text: string }];
  isError: true;
};

/**
 * KEEP-483: when a tool is denied for missing scope, the response must
 * include enough structured detail that the client can prompt the user
 * to reauthorize with the right scope. The Hydra report observed write
 * tools all returning a generic "Forbidden" so builders had no idea
 * `mcp:write` was the missing piece.
 *
 * MCP error responses live in `content[0].text` per the SDK pattern, with
 * `isError: true` so clients that check the `isError` flag short-circuit
 * correctly. The text payload is structured JSON so machine readers can
 * branch on `error`, `required_scope`, and `granted_scope`.
 */
function buildScopeDeniedResult(
  toolName: string,
  grantedScope: string,
  credentialType?: AuthMethod
): ScopeDeniedContent {
  const requiredScope = getRequiredScopeForTool(toolName);
  // An API key's scope is written into the key at creation and there is no
  // consent screen behind it, so the reauthorize stub is dead ground for one:
  // sending an agent there is the loop this message exists to avoid. Only an
  // OAuth connection gets the upgrade_url and the reauthorize hint.
  const isApiKey = credentialType === "api-key";
  const upgradeUrl = isApiKey
    ? undefined
    : // Encode the granted/required pair into the upgrade_url so the stub
      // page at /settings/mcp/reauthorize can render contextual messaging
      // ("you have mcp:read, this needs mcp:write") without the client
      // having to thread the original denial state through itself.
      `/settings/mcp/reauthorize?required=${encodeURIComponent(requiredScope)}&granted=${encodeURIComponent(grantedScope)}`;
  const credentialNoun = isApiKey ? "API key" : "token";
  const hint = isApiKey
    ? `An API key's scope is fixed when the key is created and cannot be raised. A new key has to be issued with \`${requiredScope}\`.`
    : `Reauthorize the MCP integration and request \`${requiredScope}\` on the consent screen.`;
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify({
          error: "insufficient_scope",
          message: `This tool requires the \`${requiredScope}\` scope. The current ${credentialNoun} only has \`${grantedScope || "(none)"}\`.`,
          required_scope: requiredScope,
          granted_scope: grantedScope,
          tool: toolName,
          ...(upgradeUrl ? { upgrade_url: upgradeUrl } : {}),
          hint,
        }),
      },
    ],
    isError: true,
  };
}

// biome-ignore lint/suspicious/noExplicitAny: SDK ToolCallback uses complex generic overloads that cannot be expressed without any
type AnyToolHandler = (...args: any[]) => unknown;

/**
 * A tool whose requirement drops to mcp:read for some argument shapes.
 * `isToolAllowed` matches on tool name alone, so a write tool with a
 * read-only mode needs the arguments to decide.
 */
type ReadOnlyWhen = (args: unknown) => boolean;

/** The execute tools are writes unless the caller asked for a dry run. */
const isSimulationRequest: ReadOnlyWhen = (args) =>
  (args as { simulate?: unknown } | undefined)?.simulate === true;

function withScopeCheck<H extends AnyToolHandler>(
  toolName: string,
  scope: string | undefined,
  handler: H,
  readOnlyWhen?: ReadOnlyWhen,
  credentialType?: AuthMethod
): H {
  if (scope === undefined) {
    return handler;
  }
  const wrapped = (
    ...args: Parameters<H>
  ): ReturnType<H> | ScopeDeniedContent => {
    // A dry run neither signs nor broadcasts, so mcp:read is enough. The
    // predicate tests for strict `true`, matching the REST routes' strict
    // boolean parse, so a non-boolean cannot downgrade the requirement.
    if (readOnlyWhen?.(args[0]) && scopeSatisfies(scope, SCOPE_MCP_READ)) {
      return handler(...args) as ReturnType<H>;
    }
    if (!isToolAllowed(toolName, scope)) {
      return buildScopeDeniedResult(toolName, scope, credentialType);
    }
    return handler(...args) as ReturnType<H>;
  };
  return wrapped as unknown as H;
}

type ApiResponse = Record<string, unknown>;

/**
 * Detect whether an error message produced by `callApi` represents an
 * HTTP 402 Payment Required response. buildApiCallFailedError formats failures as
 * `API call failed: <status> <statusText>[ (Retry-After: <seconds>s)] - <body>`,
 * so a substring match on the prefix is sufficient and avoids parsing the body twice.
 */
const API_CALL_FAILED_402_PREFIX = "API call failed: 402";

function is402Error(message: string): boolean {
  return message.includes(API_CALL_FAILED_402_PREFIX);
}

type X402Accept = {
  scheme?: unknown;
  network?: unknown;
  asset?: unknown;
  amount?: unknown;
  payTo?: unknown;
};

type X402ChallengeShape = {
  x402Version?: unknown;
  accepts?: unknown;
};

const MAX_ACCEPT_OPTIONS_TO_SHOW = 5;
// Per-field cap on accept-entry strings rendered into the error message.
// 128 chars comfortably fits real values (40-char EVM address, short
// network slugs, base-10 amounts) while bounding worst-case output if a
// misbehaving upstream endpoint returns inflated payloads.
const MAX_ACCEPT_FIELD_CHARS = 128;
// Strip control + invisible + reordering characters before rendering
// upstream-supplied strings. Covers: ASCII C0 (U+0000..U+001F), DEL +
// C1 (U+007F..U+009F), Unicode line/paragraph separators (U+2028/U+2029),
// zero-width chars (U+200B..U+200F: ZWSP/ZWNJ/ZWJ/LRM/RLM), and
// bidi-override controls (U+202A..U+202E: LRE/RLE/PDF/LRO/RLO).
//
// Threat surface:
//  - C0 newline/CR: would inject fabricated `Option N/M` lines into the
//    joined output, poisoning logs and any LLM agent that reads the
//    error message.
//  - U+2028/U+2029: not line-terminators in Node's Error.message or
//    console.error output, but render as inline whitespace which can
//    visually fragment fields. Stripping is cheap defence in depth.
//  - Zero-width + bidi-overrides: a human reading the rendered error
//    cannot see ZWSP and may read RLO-flipped text in a different
//    order than the bytes appear, hiding malicious content. Stripping
//    keeps what the human reads aligned with what the bytes contain.
const ACCEPT_CONTROL_CHARS_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: deliberately matching control chars + Unicode separators + bidi-overrides to neutralise log-injection / hidden-text vectors before rendering upstream-supplied strings
  /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200b-\u200f\u202a-\u202e]/g;

/**
 * Strip control/invisible/reordering characters from an upstream-supplied
 * string and cap its length before it is rendered into an error message.
 *
 * Shared by every augmentation that echoes bytes chosen by something outside
 * this process (an x402 challenge, a contract's revert string), so the
 * log-injection and hidden-text defences documented on ACCEPT_CONTROL_CHARS_RE
 * apply uniformly instead of being re-implemented per call site.
 */
function sanitiseUpstreamField(
  value: unknown,
  maxChars: number,
  fallback: string
): string {
  if (typeof value !== "string") {
    return fallback;
  }
  const stripped = value.replace(ACCEPT_CONTROL_CHARS_RE, " ");
  if (stripped.length > maxChars) {
    return `${stripped.slice(0, maxChars - 3)}...`;
  }
  return stripped;
}

function sanitiseAcceptField(value: unknown, fallback: string): string {
  return sanitiseUpstreamField(value, MAX_ACCEPT_FIELD_CHARS, fallback);
}

function formatAcceptOption(accept: X402Accept): string {
  // scheme defaults to "unknown" — never "exact" — so a missing or
  // future-spec scheme isn't silently mislabelled as classic x402.
  const scheme = sanitiseAcceptField(accept.scheme, "unknown");
  const network = sanitiseAcceptField(accept.network, "unknown");
  const asset = sanitiseAcceptField(accept.asset, "unknown asset");
  const amount = sanitiseAcceptField(accept.amount, "unknown amount");
  const payTo = sanitiseAcceptField(accept.payTo, "unknown");
  return `${scheme} | ${amount} (atomic units) of ${asset} on ${network}, payTo ${payTo}`;
}

/**
 * Pull the price/chain/asset from an x402 challenge embedded in a
 * `callApi` 402 error message and emit a hint that points the caller at
 * the three concrete auto-pay paths.
 *
 * Surfaces every entry in `accepts[]` rather than only the first. x402
 * challenges can offer multiple payment schemes (e.g. x402 on Base
 * alongside MPP on Tempo), and an agent shouldn't have to re-parse the
 * raw challenge body to discover the alternatives. Limited to a small
 * cap so a pathological challenge (or future spec extension) doesn't
 * blow the error message size.
 *
 * Best-effort throughout: if the body is unparseable, accepts is empty,
 * or individual fields are missing/wrong-typed, we degrade to a generic
 * line rather than throwing — the caller always gets actionable text.
 *
 * Defence-in-depth: each per-accept field is sanitised before rendering
 * (control chars stripped, length capped) so an adversarial upstream
 * endpoint can't inject fake option lines or bloat the error output.
 */

function buildPaymentRequiredHint(
  slug: string,
  originalMessage: string
): string {
  // Search for the body separator only after the known prefix, so a
  // body that itself contains " - " before its JSON cannot truncate
  // the parse. callApi's format is deterministic, but the
  // narrower-anchored search costs nothing and removes a footgun.
  const bodyStart = originalMessage.indexOf(
    " - ",
    API_CALL_FAILED_402_PREFIX.length
  );
  const body = bodyStart >= 0 ? originalMessage.slice(bodyStart + 3) : "";
  const priceLines: string[] = ["Price: see challenge body above"];
  try {
    const parsed = JSON.parse(body) as X402ChallengeShape;
    const accepts = Array.isArray(parsed.accepts)
      ? (parsed.accepts as X402Accept[])
      : [];
    if (accepts.length > 0) {
      // Replace the placeholder with one line per option (capped).
      priceLines.length = 0;
      const total = accepts.length;
      for (const [i, accept] of accepts.entries()) {
        if (i >= MAX_ACCEPT_OPTIONS_TO_SHOW) {
          break;
        }
        if (!accept) {
          continue;
        }
        const tag = total === 1 ? "Price" : `Option ${i + 1}/${total}`;
        priceLines.push(`${tag}: ${formatAcceptOption(accept)}`);
      }
      if (total > MAX_ACCEPT_OPTIONS_TO_SHOW) {
        priceLines.push(
          `... ${total - MAX_ACCEPT_OPTIONS_TO_SHOW} more options in the challenge body above`
        );
      }
    }
  } catch {
    // Body was not parseable JSON — fall back to the generic price line.
  }
  return [
    originalMessage,
    "",
    `Paid workflow "${slug}" — this MCP tool does not auto-pay.`,
    ...priceLines,
    "Retry with one of:",
    "  - @keeperhub/wallet: `paymentSigner.fetch(url, { method: 'POST', body, paymentHint: 'x402' })`",
    "  - agentcash: `mcp__agentcash__fetch` against the same endpoint",
    "  - Marketplace UI: open the listing's public page and run it interactively",
  ].join("\n");
}

/** Detect whether a `callApi` error message starts with an HTTP 400 status. */
const API_CALL_FAILED_400_PREFIX = "API call failed: 400";

function is400Error(message: string): boolean {
  return message.startsWith(API_CALL_FAILED_400_PREFIX);
}

// The appended Reason field gets a wider cap than an x402 accept field because
// decoded custom errors are routinely longer than addresses. The original
// callApi message remains verbatim as the first line for compatibility.
const MAX_SIMULATION_REASON_CHARS = 200;
// Remediation advice contains spender addresses and parameter amounts so it needs a wider cap
const MAX_SIMULATION_REMEDIATION_CHARS = 500;

type SimulateFailureShape = {
  success?: unknown;
  status?: unknown;
  failureKind?: unknown;
  wouldRevert?: unknown;
  revertReason?: unknown;
  error?: unknown;
  code?: unknown;
  from?: unknown;
  to?: unknown;
  remediation?: unknown;
};

/**
 * Turn an actionable dry-run failure reported as HTTP 400 into an agent-native
 * message.
 *
 * `/api/execute/*` reports two failures that carry enough structure to act on:
 * a true call revert has `failureKind: "revert"` plus `wouldRevert: true`, while
 * an attributed preflight failure has a machine-readable `code`. The latter is
 * deliberately not called a revert: the current `insufficient_balance` case is
 * rejected by gas estimation before the EVM returns revert data.
 *
 * An MCP caller never sees either body as data because `callApi` throws and the
 * JSON survives only as a fragment of an error string. Returns null for every
 * other 400, including uncoded simulator validation failures, so malformed
 * inputs are never relabelled as chain-side reverts.
 *
 * Best-effort throughout, like `buildPaymentRequiredHint`: an unparseable body
 * or a missing field degrades to fewer lines rather than throwing inside an
 * error path. The original message is kept first so callers that pattern-match
 * on the status line keep working. Every appended field copy is sanitised — a
 * contract can pick its own revert string, so it is untrusted input.
 */
function buildSimulationFailureHint(originalMessage: string): string | null {
  const bodyStart = originalMessage.indexOf(
    " - ",
    API_CALL_FAILED_400_PREFIX.length
  );
  if (bodyStart < 0) {
    return null;
  }

  let parsed: SimulateFailureShape | null;
  try {
    parsed = JSON.parse(
      originalMessage.slice(bodyStart + 3)
    ) as SimulateFailureShape | null;
  } catch {
    return null;
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    parsed.success !== false ||
    parsed.status !== "simulated" ||
    parsed.wouldRevert !== true
  ) {
    return null;
  }

  // `wouldRevert` is also true for simulator-side validation failures. A true
  // revert therefore needs the explicit discriminator. Separately, a string
  // `code` means the simulator attributed a preflight failure closely enough
  // to make it actionable even when `failureKind` remains "validation".
  const isRevert = parsed.failureKind === "revert";
  const hasFailureCode = typeof parsed.code === "string";
  if (!(isRevert || hasFailureCode)) {
    return null;
  }

  const reason = sanitiseUpstreamField(
    typeof parsed.revertReason === "string"
      ? parsed.revertReason
      : parsed.error,
    MAX_SIMULATION_REASON_CHARS,
    "not reported"
  );

  const lines = [
    originalMessage,
    "",
    isRevert
      ? "Simulation reverted. Nothing was signed or broadcast."
      : "Simulation preflight failed. Nothing was signed or broadcast.",
    isRevert
      ? "Stage: simulation — this 400 describes the transaction, not your request."
      : "Stage: simulation preflight — the simulator attributed a machine-readable cause.",
    `Reason: ${reason}`,
  ];

  if (typeof parsed.code === "string") {
    lines.push(
      `Reason code: ${sanitiseUpstreamField(parsed.code, MAX_ACCEPT_FIELD_CHARS, "unknown")} (branch on this rather than the reason text)`
    );
  }
  if (typeof parsed.from === "string") {
    lines.push(
      `Simulated sender: ${sanitiseUpstreamField(parsed.from, MAX_ACCEPT_FIELD_CHARS, "unknown")}`
    );
  }
  if (typeof parsed.to === "string") {
    lines.push(
      `Simulated call target: ${sanitiseUpstreamField(parsed.to, MAX_ACCEPT_FIELD_CHARS, "unknown")}`
    );
  }

  if (
    typeof parsed.remediation === "string" &&
    parsed.remediation.trim().length > 0
  ) {
    lines.push(
      `Remediation: ${sanitiseUpstreamField(parsed.remediation, MAX_SIMULATION_REMEDIATION_CHARS, "")}`
    );
  }

  lines.push(
    "Next step:",
    "  - The dry run resolves the sender to the organization wallet. If your org routes writes through a Safe, the broadcast spends from the Safe, so the sender above is not the account that pays — resolve the signer mode before acting on the reason.",
    "  - Fix the cause, then re-run the same arguments with simulate: true. Broadcast only once the dry run returns success: true and wouldRevert: false."
  );

  return lines.join("\n");
}

/**
 * `callApi` for the direct-execution tools: identical behaviour, except that a
 * structured dry-run failure reported as HTTP 400 is augmented with its
 * actionable diagnostic instead of surfacing as a bare
 * `API call failed: 400 Bad Request - {...}`. Every other failure, including
 * an uncoded validation 400, is rethrown untouched.
 */
async function callExecuteApi(
  internalApiBaseUrl: string,
  authHeader: string,
  path: string,
  method: string,
  body?: unknown,
  idempotencyKey?: string,
  options?: CallApiOptions
): Promise<ApiResponse> {
  try {
    return await callApi(
      internalApiBaseUrl,
      authHeader,
      path,
      method,
      body,
      idempotencyKey,
      options
    );
  } catch (err) {
    if (err instanceof Error && is400Error(err.message)) {
      const hint = buildSimulationFailureHint(err.message);
      if (hint) {
        throw new Error(hint);
      }
    }
    throw err;
  }
}

// Optional idempotency key shared by the mutating tools. Forwarded to the REST
// layer as the `Idempotency-Key` header so a retry with the same key and
// arguments replays the original result instead of executing again.
//
// The description spells out which 409 to retry because an agent cannot tell
// from the status: conflict and in-progress share it and mean opposite things,
// and rotating the key on the in-progress one can broadcast a second
// transaction for an action the first request is still completing. It also has
// to say what `retryable` does NOT mean, since `false` on a conflict is neither
// "stop" nor an unconditional "rotate".
//
// The rotate case needs its precondition stated here more than anywhere else.
// This text is read by an LLM, which is the caller most likely to rebuild a body
// from memory and re-serialize the same intent differently -- "0.1" against
// "0.10" -- and an unqualified "use a NEW key" would tell it to resend a
// transfer that is already in flight.
const IDEMPOTENCY_KEY_ARG = z
  .string()
  .optional()
  .describe(
    "Optional Idempotency-Key (e.g. an agent-side transaction id). Retrying with the same key and arguments returns the original result instead of executing again, within a 24h window. Two 409s are possible, and the body's `retryable` field says only whether it is safe to send the request again under the SAME key. `idempotency_in_progress` (retryable true): the first request is still running, so retry shortly with the same key. `idempotency_conflict` (retryable false): this body is not the body the key was bound to. Rotate to a NEW key ONLY if this is genuinely different work. If it is the same intent you already sent, the body drifted rather than the intent - re-serializing `0.1` as `0.10`, or `network` for `chainId`, produces this - so rebuild the body to match the original and keep the key. Rotating there escapes the in-flight guard and can broadcast a second transaction. False does not mean give up. Keep the same key whenever the previous attempt's outcome is unknown, such as after a timeout, because rotating it then escapes the in-flight guard. The field appears on these two codes only; other statuses keep their usual meaning, so a 429 is still worth retrying after a back-off even though it carries no `retryable`."
  );

// The direct-execution REST routes support a dry-run path that estimates gas
// and catches reverts without signing or broadcasting. Expose the same safety
// control to MCP clients so agents do not have to leave the agent-native
// surface to preflight a write.
const SIMULATE_ARG = z
  .boolean()
  .optional()
  .describe(
    "Set to true to simulate an EVM operation without signing or broadcasting. Solana networks (chain IDs 101/103 and their aliases) are not yet supported. Use the same arguments with simulate omitted or false only after a successful simulation."
  );

const SOLANA_DIRECT_EXECUTION_CHAIN_IDS = new Set<number>([
  SUPPORTED_CHAIN_IDS.SOLANA_MAINNET,
  SUPPORTED_CHAIN_IDS.SOLANA_DEVNET,
]);

export function buildSimulationUnsupportedChainError(chainId: number): Error {
  return new Error(
    JSON.stringify({
      error: "simulation_unsupported_chain",
      message: "Direct-execution simulation is not supported on this chain.",
      chain_id: chainId,
      hint: "Direct-execution simulation is EVM-only. Preflight with a Solana-aware client before broadcasting.",
    })
  );
}

function assertSimulationSupported(chainId: string, simulate?: boolean): void {
  if (!simulate) {
    return;
  }

  let normalizedChainId: number;
  try {
    normalizedChainId = getChainIdFromNetwork(chainId);
  } catch {
    // Keep network validation in the REST layer for identifiers that this
    // compatibility helper does not know yet. The simulation route remains
    // fail-closed (it returns before any broadcast), while future chains can
    // be added there without requiring an MCP-only allowlist update first.
    return;
  }
  if (SOLANA_DIRECT_EXECUTION_CHAIN_IDS.has(normalizedChainId)) {
    throw buildSimulationUnsupportedChainError(normalizedChainId);
  }
}

/**
 * #1841: these fields take their values as decimal strings, which is right on
 * the wire - chain ids and wei-scale amounts outlive Number's exact integer
 * range - but it is not what a client emits on its first attempt. `preprocess`
 * takes the natural guess and normalises it before the handler; `union` would
 * emit `anyOf` and change what every existing client generates, so the
 * published type stays `string` deliberately.
 *
 * The guess is only taken when it round-trips losslessly. `String()` is not a
 * safe encoder across the double range: it drops the low digits of an integer
 * past 2^53 and emits exponential notation outside a narrow band, and nothing
 * downstream recovers either - `BigInt("1e+21")` throws, and a transfer amount
 * that arrives 200 wei short is the wrong amount, on-chain. Those values keep
 * the rejection they had before, because refusal is what pushes the client to
 * the string encoding that preserves them. The message now says so.
 */
const PRECISION_HINT =
  "pass this value as a string. A JSON number cannot carry it exactly: integers above 2^53 lose their low digits, and very large or very small values stringify in exponential notation.";

/** Deepest JSON nesting walked before an argument is refused outright. */
const MAX_JSON_DEPTH = 32;

const EXPONENTIAL_NOTATION = /[eE]/;

/** True when `String(value)` reproduces `value` exactly, as a plain decimal. */
function isExactAsDecimalString(value: number): boolean {
  if (!Number.isFinite(value)) {
    return false;
  }
  // Already rounded by the client's own JSON.parse - the digits are gone.
  if (Number.isInteger(value) && !Number.isSafeInteger(value)) {
    return false;
  }
  return !EXPONENTIAL_NOTATION.test(String(value));
}

/** Leaves the input untouched when it cannot be encoded, so `z.string()` rejects it. */
function toDecimalString(value: unknown): unknown {
  return typeof value === "number" && isExactAsDecimalString(value)
    ? String(value)
    : value;
}

/**
 * ABI arguments nest - tuples, arrays of structs - so the walk is recursive
 * rather than shallow, and one unrepresentable number anywhere fails the whole
 * argument instead of encoding a wrong value into a call that moves funds.
 */
function hasInexactNumber(value: unknown, depth = 0): boolean {
  if (typeof value === "number") {
    return !isExactAsDecimalString(value);
  }
  if (value === null || typeof value !== "object") {
    return false;
  }
  if (depth >= MAX_JSON_DEPTH) {
    return true;
  }
  const children = Array.isArray(value) ? value : Object.values(value);
  return children.some((child) => hasInexactNumber(child, depth + 1));
}

function toJsonString(value: unknown): unknown {
  if (value === null || typeof value !== "object" || hasInexactNumber(value)) {
    return value;
  }
  try {
    return JSON.stringify(value);
  } catch {
    return value;
  }
}

function precisionError(input: unknown): string | undefined {
  if (typeof input !== "number") {
    return;
  }
  return Number.isFinite(input)
    ? PRECISION_HINT
    : "expected a decimal string; NaN and Infinity are not values.";
}

/**
 * `.nonoptional()` is load-bearing, not decoration: a bare `preprocess` accepts
 * `unknown` as its input, so JSON Schema generation treats the field as
 * omittable and drops it from the object's `required` list. Runtime validation
 * is unaffected - a missing value still fails - but the published schema would
 * stop advertising `chain_id` and `amount` as required, which is exactly the
 * client-visible change this coercion is supposed to avoid.
 */
function looseString(description: string) {
  return z
    .preprocess(
      toDecimalString,
      z.string({ error: (issue) => precisionError(issue.input) })
    )
    .nonoptional()
    .describe(description);
}

/**
 * Same idea for the fields that want a stringified JSON value: accept the array
 * or object itself and encode it. `[]` and `{...}` are what a model writes for
 * something described as "JSON array of function arguments"; the `"[]"` form is
 * rarely the first thing tried.
 */
function looseJsonString(description: string) {
  return z
    .preprocess(
      toJsonString,
      z.string({
        error: (issue) =>
          issue.input !== null && typeof issue.input === "object"
            ? `a value inside this JSON argument cannot be encoded - ${PRECISION_HINT}`
            : precisionError(issue.input),
      })
    )
    .nonoptional()
    .describe(description);
}

const DEFAULT_COLD_START_RETRY_SECONDS = 30;
const COLD_START_HTTP_STATUSES = new Set([502, 503, 504]);
const MCP_FETCH_TIMEOUT_MS = 55_000;

type CallApiOptions = {
  coldStartAware?: boolean;
  /** Default 55s. Pass null to disable the MCP client abort (long-running execute tools). */
  timeoutMs?: number | null;
};

const NO_MCP_FETCH_TIMEOUT: CallApiOptions = { timeoutMs: null };
const COLD_START_NO_TIMEOUT: CallApiOptions = {
  coldStartAware: true,
  timeoutMs: null,
};

function isMcpFetchTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  return error.name === "TimeoutError";
}

function buildColdStartError(
  retryAfterSeconds: number,
  idempotencyKey?: string
): Error {
  const hint = idempotencyKey
    ? `Retry the same idempotency_key after ${retryAfterSeconds} seconds.`
    : `Retry after ${retryAfterSeconds} seconds. Pass idempotency_key on create_workflow to make retries safe.`;
  return new Error(
    JSON.stringify({
      code: "upstream_cold_start",
      retryAfterSeconds,
      hint,
    })
  );
}

async function callApi(
  internalApiBaseUrl: string,
  authHeader: string,
  path: string,
  method: string,
  body?: unknown,
  idempotencyKey?: string,
  options?: CallApiOptions
): Promise<ApiResponse> {
  const url = `${internalApiBaseUrl}${path}`;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Authorization: authHeader,
  };
  if (idempotencyKey) {
    headers["Idempotency-Key"] = idempotencyKey;
  }

  let response: Response;
  try {
    const timeoutMs =
      options?.timeoutMs === undefined
        ? MCP_FETCH_TIMEOUT_MS
        : options.timeoutMs;
    const fetchInit: RequestInit = {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    };
    if (timeoutMs !== null) {
      fetchInit.signal = AbortSignal.timeout(timeoutMs);
    }
    response = await fetch(url, fetchInit);
  } catch (error) {
    if (options?.coldStartAware && isMcpFetchTimeoutError(error)) {
      throw buildColdStartError(
        DEFAULT_COLD_START_RETRY_SECONDS,
        idempotencyKey
      );
    }
    throw error;
  }

  if (!response.ok) {
    if (
      options?.coldStartAware &&
      COLD_START_HTTP_STATUSES.has(response.status)
    ) {
      throw buildColdStartError(
        parseRetryAfterSeconds(response.headers.get("Retry-After")) ??
          DEFAULT_COLD_START_RETRY_SECONDS,
        idempotencyKey
      );
    }
    const errorText = await response.text();
    throw buildApiCallFailedError(response, errorText);
  }

  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    return (await response.json()) as ApiResponse;
  }

  return { result: await response.text() };
}

type GetExecutionArgs = {
  executionId: string;
  includeData?: boolean;
  nodeIds?: string[];
  truncateData?: number;
};

async function fetchExecutionData(
  internalApiBaseUrl: string,
  authHeader: string,
  args: GetExecutionArgs
): Promise<{ status: ApiResponse; logs: ApiResponse }> {
  const params = new URLSearchParams();
  if (args.includeData !== undefined) {
    params.set("includeData", String(args.includeData));
  }
  if (args.nodeIds !== undefined && args.nodeIds.length > 0) {
    for (const nodeId of args.nodeIds) {
      params.append("nodeIds", nodeId);
    }
  }
  if (args.truncateData !== undefined) {
    params.set("truncateData", String(args.truncateData));
  }
  const query = params.toString();
  const logsPath = query
    ? `/api/workflows/executions/${args.executionId}/logs?${query}`
    : `/api/workflows/executions/${args.executionId}/logs`;
  const statusPath = `/api/workflows/executions/${args.executionId}/status`;
  const [statusData, logsData] = await Promise.all([
    callApi(internalApiBaseUrl, authHeader, statusPath, "GET"),
    callApi(internalApiBaseUrl, authHeader, logsPath, "GET"),
  ]);
  return { status: statusData, logs: logsData };
}

const RUN_LENGTH_BOUNDS = [
  "startupMin",
  "startupMax",
  "executionMin",
  "executionMax",
] as const;

function runLengthBound(description: string) {
  return z
    .number()
    .int()
    .min(0)
    .optional()
    .describe(`${description}, in milliseconds`);
}

const GET_EXECUTION_SCHEMA = {
  executionId: z
    .string()
    .describe("The execution ID returned by execute_workflow"),
  includeData: z
    .boolean()
    .optional()
    .describe(
      "Include input/output/outputRaw blobs on each log entry. Defaults to true for backward compatibility with v1.11 get_execution_logs callers. Pass false to receive a compact status-only response. A blob larger than 1 MiB is always returned as { _truncated: true, originalSize: <bytes>, preview: <first 1024 characters> } in place of the value; the full payload is never served. An output keeps a short transactionHash and chainId beside them."
    ),
  nodeIds: z
    .array(z.string())
    .optional()
    .describe(
      "Restrict full input/output/outputRaw data to only the listed nodeIds (exact, case-sensitive match against the nodeId column). All other entries still return status, error, nodeName, nodeType, startedAt, completedAt, duration, timestamp, iterationIndex, and forEachNodeId. Empty array is treated as omitted. Has no effect when includeData is false."
    ),
  truncateData: z
    .number()
    .int()
    .positive()
    .optional()
    .describe(
      "Per-field byte cap. Any input/output/outputRaw JSON-stringified payload exceeding this size is replaced with { _truncated: true, originalSize: <bytes>, preview: <first N bytes of stringified value> }. Payloads above 1 MiB arrive already replaced by that marker whatever this cap is set to. The error field is NEVER truncated regardless of this cap."
    ),
};

/**
 * Tool annotation policy.
 *
 * Clients use these hints to decide what to auto-approve, so an inaccurate
 * hint is a security control failure, not a cosmetic one. The MCP spec
 * defaults are readOnlyHint=false, destructiveHint=true, idempotentHint=false
 * and openWorldHint=true, and destructiveHint/idempotentHint are only
 * meaningful when readOnlyHint is false. Writing `destructiveHint: false` is
 * therefore an explicit downgrade away from the safe default and must be
 * justified per tool.
 *
 * Rules applied here:
 *  - readOnlyHint: true only when the tool reads and computes and changes no
 *    state anywhere, including in other orgs and on chain. It must never
 *    contradict the read/write split in oauth-scopes.ts.
 *  - destructiveHint: false only for writes that are purely additive -- they
 *    create a new record that starts inert, overwrite and destroy nothing,
 *    and emit nothing outside the platform.
 *  - destructiveHint: true for anything that overwrites existing state, moves
 *    value, broadcasts a transaction, changes public exposure, sends an
 *    unrecallable outbound message, or dispatches or arms an execution whose
 *    effects we cannot bound from the arguments alone.
 *  - idempotentHint and openWorldHint are left at their spec defaults: every
 *    write here is unsafe to blind-retry (several take an explicit
 *    idempotency_key for exactly that reason) and every tool can reach an
 *    external system, so the defaults are already the conservative values.
 */
export function registerTools(
  server: McpServer,
  internalApiBaseUrl: string,
  authHeader: string,
  scope?: string,
  credentialType?: AuthMethod
): void {
  // Binds the request's scope and credential family once, so every tool below
  // reads as a gate on the tool name and nothing has to remember to thread the
  // denial context through 40 call sites.
  const scoped = <H extends AnyToolHandler>(
    toolName: string,
    handler: H,
    readOnlyWhen?: ReadOnlyWhen
  ): H =>
    withScopeCheck(toolName, scope, handler, readOnlyWhen, credentialType);

  // =========================================================================
  // Workflow CRUD
  // =========================================================================

  server.tool(
    "list_workflows",
    "List all workflows for the authenticated organization. Optionally filter by projectId or tagId.",
    {
      projectId: z
        .string()
        .optional()
        .describe("Optional project ID to filter workflows"),
      tagId: z
        .string()
        .optional()
        .describe("Optional tag ID to filter workflows"),
    },
    { title: "List Workflows", readOnlyHint: true, destructiveHint: false },
    scoped("list_workflows", async (args) =>
      withToolLogging("list_workflows", undefined, async () => {
        const params = new URLSearchParams();
        if (args.projectId) {
          params.set("projectId", args.projectId);
        }
        if (args.tagId) {
          params.set("tagId", args.tagId);
        }
        const query = params.toString();
        const path = `/api/workflows${query ? `?${query}` : ""}`;
        const data = await callApi(internalApiBaseUrl, authHeader, path, "GET");
        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        };
      })
    )
  );

  server.tool(
    "get_workflow",
    "Get a single workflow by ID, including its nodes, edges, and configuration.",
    {
      workflowId: z.string().describe("The workflow ID"),
    },
    { title: "Get Workflow", readOnlyHint: true, destructiveHint: false },
    scoped("get_workflow", async (args) =>
      withToolLogging("get_workflow", undefined, async () => {
        const data = await callApi(
          internalApiBaseUrl,
          authHeader,
          `/api/workflows/${args.workflowId}`,
          "GET"
        );
        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        };
      })
    )
  );

  server.tool(
    "create_workflow",
    "Create a new workflow with nodes and edges. Nodes define the trigger and actions; edges define the execution flow. Workflows are created disabled by default; pass enabled=true to make schedule/event/block/webhook triggers fire immediately.",
    {
      name: z.string().describe("Workflow name"),
      description: z
        .string()
        .optional()
        .describe("Optional workflow description"),
      nodes: z
        .array(z.record(z.string(), z.unknown()))
        .describe("Workflow nodes (trigger + action nodes)"),
      edges: z
        .array(z.record(z.string(), z.unknown()))
        .describe("Workflow edges connecting nodes"),
      enabled: z
        .boolean()
        .optional()
        .describe(
          "Whether the workflow is active on creation. Defaults to false; non-manual triggers stay dormant until enabled."
        ),
      projectId: z
        .string()
        .optional()
        .describe("Optional project ID to assign the workflow to"),
      tagId: z
        .string()
        .optional()
        .describe("Optional tag ID to label the workflow"),
      idempotency_key: IDEMPOTENCY_KEY_ARG,
    },
    // nodes is an unconstrained record array, so it accepts write-contract
    // and transfer actions, and enabled=true arms a schedule/event/block/
    // webhook trigger on the same call. One call therefore starts a
    // recurring unattended run of arbitrary node content.
    { title: "Create Workflow", readOnlyHint: false, destructiveHint: true },
    scoped("create_workflow", async (args) =>
      withToolLogging("create_workflow", undefined, async () => {
        const data = await callApi(
          internalApiBaseUrl,
          authHeader,
          "/api/workflows/create",
          "POST",
          {
            name: args.name,
            description: args.description,
            nodes: args.nodes,
            edges: args.edges,
            enabled: args.enabled,
            projectId: args.projectId,
            tagId: args.tagId,
          },
          args.idempotency_key,
          { coldStartAware: true }
        );
        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        };
      })
    )
  );

  server.tool(
    "update_workflow",
    "Update an existing workflow's name, description, nodes, edges, project/tag assignment, or enabled state. Set enabled=false to stop scheduled/event/block/webhook triggers from firing without deleting the workflow.",
    {
      workflowId: z.string().describe("The workflow ID to update"),
      name: z.string().optional().describe("New workflow name"),
      description: z.string().optional().describe("New workflow description"),
      nodes: z
        .array(z.record(z.string(), z.unknown()))
        .optional()
        .describe("Updated workflow nodes"),
      edges: z
        .array(z.record(z.string(), z.unknown()))
        .optional()
        .describe("Updated workflow edges"),
      enabled: z
        .boolean()
        .optional()
        .describe(
          "Whether the workflow is active. Disabled workflows are skipped by schedule/event/block triggers and webhook calls return 410 Gone. An API or MCP caller cannot turn on a paused workflow that has a step sending from the EOA; ask the user to do it in the editor."
        ),
      projectId: z
        .string()
        .nullable()
        .optional()
        .describe("Project ID to assign (null to unassign)"),
      tagId: z
        .string()
        .nullable()
        .optional()
        .describe("Tag ID to assign (null to unassign)"),
    },
    // nodes/edges are a full replace, and enabled toggles live triggers, so
    // this overwrites state a caller may not be able to reconstruct.
    { title: "Update Workflow", readOnlyHint: false, destructiveHint: true },
    scoped("update_workflow", async (args) =>
      withToolLogging("update_workflow", undefined, async () => {
        const { workflowId, ...body } = args;
        const data = await callApi(
          internalApiBaseUrl,
          authHeader,
          `/api/workflows/${workflowId}`,
          "PATCH",
          body
        );
        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        };
      })
    )
  );

  server.tool(
    "delete_workflow",
    "Delete a workflow by ID. This action is irreversible.",
    {
      workflowId: z.string().describe("The workflow ID to delete"),
    },
    { title: "Delete Workflow", readOnlyHint: false, destructiveHint: true },
    scoped("delete_workflow", async (args) =>
      withToolLogging("delete_workflow", undefined, async () => {
        const data = await callApi(
          internalApiBaseUrl,
          authHeader,
          `/api/workflows/${args.workflowId}`,
          "DELETE"
        );
        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        };
      })
    )
  );

  // =========================================================================
  // Projects & Tags (workflow organization)
  // =========================================================================

  server.tool(
    "list_projects",
    "List all projects for the authenticated organization, each with its workflow count. Use a project's id as projectId when creating, updating, or filtering workflows.",
    {},
    { title: "List Projects", readOnlyHint: true, destructiveHint: false },
    scoped("list_projects", (_args) =>
      withToolLogging("list_projects", undefined, async () => {
        const data = await callApi(
          internalApiBaseUrl,
          authHeader,
          "/api/projects",
          "GET"
        );
        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        };
      })
    )
  );

  server.tool(
    "create_project",
    "Create a project to group workflows. Returns the new project including its id, which you can pass as projectId to create_workflow or update_workflow to assign workflows to it.",
    {
      name: z.string().describe("Project name"),
      description: z
        .string()
        .optional()
        .describe("Optional project description"),
      color: z
        .string()
        .optional()
        .describe(
          "Optional hex color (e.g. #4A90D9). Auto-assigned from the palette when omitted."
        ),
    },
    { title: "Create Project", readOnlyHint: false, destructiveHint: false },
    scoped("create_project", (args) =>
      withToolLogging("create_project", undefined, async () => {
        const data = await callApi(
          internalApiBaseUrl,
          authHeader,
          "/api/projects",
          "POST",
          {
            name: args.name,
            description: args.description,
            color: args.color,
          }
        );
        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        };
      })
    )
  );

  server.tool(
    "list_tags",
    "List all tags for the authenticated organization, each with its workflow count. Use a tag's id as tagId when creating, updating, or filtering workflows.",
    {},
    { title: "List Tags", readOnlyHint: true, destructiveHint: false },
    scoped("list_tags", (_args) =>
      withToolLogging("list_tags", undefined, async () => {
        const data = await callApi(
          internalApiBaseUrl,
          authHeader,
          "/api/tags",
          "GET"
        );
        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        };
      })
    )
  );

  server.tool(
    "create_tag",
    "Create a tag to label workflows. Returns the new tag including its id, which you can pass as tagId to create_workflow or update_workflow to label workflows.",
    {
      name: z.string().describe("Tag name"),
      color: z
        .string()
        .optional()
        .describe(
          "Optional hex color (e.g. #4A90D9). Auto-assigned from the palette when omitted."
        ),
    },
    { title: "Create Tag", readOnlyHint: false, destructiveHint: false },
    scoped("create_tag", (args) =>
      withToolLogging("create_tag", undefined, async () => {
        const data = await callApi(
          internalApiBaseUrl,
          authHeader,
          "/api/tags",
          "POST",
          {
            name: args.name,
            color: args.color,
          }
        );
        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        };
      })
    )
  );

  // =========================================================================
  // Execution
  // =========================================================================

  server.tool(
    "execute_workflow",
    'Trigger a manual execution of a workflow. This ONLY confirms the trigger was accepted -- the workflow runs in the background and has NOT completed when this call returns. Returns { executionId, status: "running" }. A successful (non-error) tool call here is evidence of triggering, never of completion or of any on-chain effect. Call get_execution with the returned executionId afterward to learn the actual outcome -- only get_execution\'s status and per-transaction receipts are on-chain verified.',
    {
      workflowId: z.string().describe("The workflow ID to execute"),
      input: z
        .record(z.string(), z.unknown())
        .optional()
        .describe("Optional input data to pass to the workflow trigger"),
      idempotency_key: IDEMPOTENCY_KEY_ARG,
    },
    // The workflow body is arbitrary: a run can transfer funds or call any
    // contract. Nothing in the arguments bounds that, so assume the worst.
    { title: "Execute Workflow", readOnlyHint: false, destructiveHint: true },
    scoped("execute_workflow", async (args) =>
      withToolLogging("execute_workflow", undefined, async () => {
        const data = await callApi(
          internalApiBaseUrl,
          authHeader,
          `/api/workflow/${args.workflowId}/execute`,
          "POST",
          { input: args.input ?? {} },
          args.idempotency_key,
          NO_MCP_FETCH_TIMEOUT
        );
        // KEEP-966: `data` already carries status: "running", not "completed"
        // -- restate that explicitly at the MCP content layer so a calling
        // agent can't read a non-error tool call as evidence of success and
        // skip the get_execution follow-up.
        const enriched = {
          ...(data as Record<string, unknown>),
          hint: "This confirms the workflow was triggered, not that it completed. Call get_execution with this executionId -- only its status and per-transaction receipts are on-chain verified.",
        };
        return {
          content: [{ type: "text", text: JSON.stringify(enriched, null, 2) }],
        };
      })
    )
  );

  server.tool(
    "get_execution",
    "Get combined status and step-by-step logs for a workflow execution. Replaces the v1.11 get_execution_status + get_execution_logs pair. Returns { status, logs } in a single response. `status` and each log's `transactionHashes[].verified`/`receiptStatus` are independently reconciled against on-chain receipts before the execution is allowed to finalize as success -- this, not execute_workflow's trigger acknowledgement, is the authoritative signal for whether a workflow (and any money movement within it) actually completed. `status` also says how long the run waited before it started (`startupMs` and its parts) and how long it worked (`executionMs`). By default returns full node input/output data (backward compatible with v1.11 get_execution_logs no-param callers), except that any single input/output/outputRaw payload above 1 MiB is returned as a { _truncated, originalSize, preview } marker (an output keeps a short transactionHash and chainId in it). Pass `includeData: false` to omit input/output/outputRaw blobs, `nodeIds: string[]` to restrict full data to specific nodes (status and error always returned for every node), or `truncateData: number` (bytes) to cap individual input/output/outputRaw payloads. The `error` field is never truncated. One exception to the shape: for an execution owned by another organization that you can see only through its workflow's public share setting, `logs` is null and `status` is redacted (node identifiers omitted) -- includeData, nodeIds and truncateData have no effect there.",
    GET_EXECUTION_SCHEMA,
    { title: "Get Execution", readOnlyHint: true, destructiveHint: false },
    scoped("get_execution", async (args) =>
      withToolLogging("get_execution", undefined, async () => {
        const accessRequest = new Request(`${internalApiBaseUrl}/mcp`, {
          headers: { Authorization: authHeader },
        });
        const { resolveExecutionViewAccess } = await import(
          "@/lib/workflow/execution-access"
        );
        const viewAccess = await resolveExecutionViewAccess(
          accessRequest,
          args.executionId
        );
        if (viewAccess.mode === "invalidAuth") {
          throw new Error(viewAccess.error);
        }
        if (viewAccess.mode === "notFound") {
          throw new Error(
            `API call failed: 404 Not Found - ${JSON.stringify({ error: "Execution not found" })}`
          );
        }
        if (viewAccess.mode === "accessDenied") {
          throw new Error(
            `API call failed: 403 Forbidden - ${JSON.stringify({ error: "Access denied" })}`
          );
        }

        if (viewAccess.mode === "publicReadOnly") {
          const statusPath = `/api/workflows/executions/${args.executionId}/status`;
          const statusData = await callApi(
            internalApiBaseUrl,
            authHeader,
            statusPath,
            "GET"
          );
          // Same top-level shape as the owned path. Dropping the `logs` key
          // here instead would make the response shape depend on ownership,
          // so a client written against its own execution would silently read
          // `undefined` (and report zero steps) the first time it was pointed
          // at a shared one. `null` says "withheld", not "empty".
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    status: statusData,
                    logs: null,
                    note: "This execution belongs to another organization and is visible only through its workflow's public share setting. Step logs are withheld and the status is redacted (node identifiers omitted); includeData, nodeIds and truncateData do not apply.",
                  },
                  null,
                  2
                ),
              },
            ],
          };
        }

        const data = await fetchExecutionData(
          internalApiBaseUrl,
          authHeader,
          args
        );
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(data, null, 2),
            },
          ],
        };
      })
    )
  );

  server.tool(
    "get_execution_status",
    deprecatedToolDescription(
      "get_execution_status",
      "Get workflow execution status only (status sub-object). Prefer get_execution for combined status and logs."
    ),
    {
      executionId: GET_EXECUTION_SCHEMA.executionId,
    },
    {
      title: "Get Execution Status (deprecated)",
      readOnlyHint: true,
      destructiveHint: false,
    },
    scoped("get_execution_status", async (args) =>
      withToolLogging("get_execution_status", undefined, async () => {
        const data = await fetchExecutionData(internalApiBaseUrl, authHeader, {
          executionId: args.executionId,
          includeData: false,
        });
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ status: data.status }, null, 2),
            },
          ],
        };
      })
    )
  );

  server.tool(
    "get_execution_logs",
    deprecatedToolDescription(
      "get_execution_logs",
      "Get workflow execution step logs only (logs sub-object). Prefer get_execution for combined status and logs."
    ),
    GET_EXECUTION_SCHEMA,
    {
      title: "Get Execution Logs (deprecated)",
      readOnlyHint: true,
      destructiveHint: false,
    },
    scoped("get_execution_logs", async (args) =>
      withToolLogging("get_execution_logs", undefined, async () => {
        const data = await fetchExecutionData(
          internalApiBaseUrl,
          authHeader,
          args
        );
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ logs: data.logs }, null, 2),
            },
          ],
        };
      })
    )
  );

  // =========================================================================
  // AI Workflow Generation
  // =========================================================================

  server.tool(
    "ai_generate_workflow",
    "Generate a complete workflow from a natural language description using AI. Returns a workflow definition ready to be created.",
    {
      prompt: z
        .string()
        .describe(
          "Natural language description of the workflow to generate, e.g. 'Monitor USDC transfers over $10k and send a Discord alert'"
        ),
      context: z
        .string()
        .optional()
        .describe("Additional context or constraints for the AI generator"),
    },
    // Persists nothing and changes no state, so it stays read-only. The hint
    // describes effect, not grant: withScopeCheck enforces mcp:write on this
    // tool regardless of any annotation, so flipping readOnlyHint would buy no
    // enforcement and cost an accurate signal -- clients that allowlist
    // read-only tools would start prompting for a call that mutates nothing.
    // The rate-limited model spend is a cost concern the annotation vocabulary
    // has no way to express.
    {
      title: "AI Generate Workflow",
      readOnlyHint: true,
      destructiveHint: false,
    },
    scoped("ai_generate_workflow", async (args) =>
      withToolLogging("ai_generate_workflow", undefined, async () => {
        const data = await callApi(
          internalApiBaseUrl,
          authHeader,
          "/api/ai/generate",
          "POST",
          { prompt: args.prompt, context: args.context },
          undefined,
          COLD_START_NO_TIMEOUT
        );
        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        };
      })
    )
  );

  // =========================================================================
  // Discovery
  // =========================================================================

  server.tool(
    "list_action_schemas",
    "List all available action schemas, triggers, and supported chains. Use this to discover what actions and integrations are available for workflow creation. Each chain includes a 'status' field (stable, experimental, or deprecated) - prefer stable chains for production writes and avoid experimental/deprecated ones unless the user explicitly opts in.",
    {
      category: z
        .string()
        .optional()
        .describe(
          "Filter by category (e.g., 'web3', 'discord', 'system', 'triggers')"
        ),
      includeChains: z
        .boolean()
        .optional()
        .describe(
          "Whether to include supported blockchain networks (default: true)"
        ),
    },
    {
      title: "List Action Schemas",
      readOnlyHint: true,
      destructiveHint: false,
    },
    scoped("list_action_schemas", async (args) =>
      withToolLogging("list_action_schemas", undefined, async () => {
        const params = new URLSearchParams();
        if (args.category) {
          params.set("category", args.category);
        }
        if (args.includeChains === false) {
          params.set("includeChains", "false");
        }
        const query = params.toString();
        const path = `/api/mcp/schemas${query ? `?${query}` : ""}`;
        const data = await callApi(internalApiBaseUrl, authHeader, path, "GET");
        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        };
      })
    )
  );

  server.tool(
    "search_plugins",
    deprecatedToolDescription(
      "search_plugins",
      "List available action schemas filtered by category (e.g., 'web3', 'discord', 'system')."
    ),
    {
      category: z
        .string()
        .describe(
          "Category to filter by (e.g., 'web3', 'discord', 'sendgrid', 'system', 'triggers')"
        ),
    },
    { title: "Search Plugins", readOnlyHint: true, destructiveHint: false },
    scoped("search_plugins", async (args) =>
      withToolLogging("search_plugins", undefined, async () => {
        const params = new URLSearchParams({ category: args.category });
        const data = await callApi(
          internalApiBaseUrl,
          authHeader,
          `/api/mcp/schemas?${params.toString()}`,
          "GET"
        );
        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        };
      })
    )
  );

  server.tool(
    "get_plugin",
    "Get schema details for a specific plugin or integration type.",
    {
      pluginType: z
        .string()
        .describe(
          "Plugin type identifier (e.g., 'web3', 'discord', 'sendgrid')"
        ),
    },
    { title: "Get Plugin", readOnlyHint: true, destructiveHint: false },
    scoped("get_plugin", async (args) =>
      withToolLogging("get_plugin", undefined, async () => {
        const params = new URLSearchParams({ category: args.pluginType });
        const data = await callApi(
          internalApiBaseUrl,
          authHeader,
          `/api/mcp/schemas?${params.toString()}`,
          "GET"
        );
        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        };
      })
    )
  );

  server.tool(
    "list_integrations",
    "List all configured integrations (credentials) for the organization, each with its id, name, and type. These are required for actions like Discord notifications, Sendgrid emails, or web3 writes. A web3 integration's entry already includes its checksummed wallet address. Credential values are never returned by any endpoint; reference an integration by its id and the platform supplies the credential at execution time.",
    {},
    { title: "List Integrations", readOnlyHint: true, destructiveHint: false },
    scoped("list_integrations", async (_args) =>
      withToolLogging("list_integrations", undefined, async () => {
        const data = await callApi(
          internalApiBaseUrl,
          authHeader,
          "/api/integrations",
          "GET"
        );
        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        };
      })
    )
  );

  server.tool(
    "get_wallet_integration",
    "Get details for a specific wallet integration. Call list_integrations first to find the integrationId; its response already tells you which integrations are type 'web3'. Use this to confirm the organization has a wallet configured before building a web3 write. Write actions never take an integrationId of their own: they resolve the signing wallet from organization policy, or from the node's web3Connection on web3/write-contract, web3/batch-write-contract, web3/approve-token, web3/transfer-funds, web3/transfer-token and robinhood/trade-stock-token (protocol writes always use organization policy). Credential values are never included in the response.",
    {
      integrationId: z
        .string()
        .describe(
          "The integration (wallet) ID, from a prior list_integrations call"
        ),
    },
    {
      title: "Get Wallet Integration",
      readOnlyHint: true,
      destructiveHint: false,
    },
    scoped("get_wallet_integration", async (args) =>
      withToolLogging("get_wallet_integration", undefined, async () => {
        const data = await callApi(
          internalApiBaseUrl,
          authHeader,
          `/api/integrations/${args.integrationId}`,
          "GET"
        );
        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        };
      })
    )
  );

  // =========================================================================
  // Templates
  // =========================================================================

  server.tool(
    "search_templates",
    "Search for pre-built workflow templates that can be deployed and customized.",
    {
      query: z
        .string()
        .optional()
        .describe("Search query to find relevant templates"),
      category: z.string().optional().describe("Filter templates by category"),
    },
    { title: "Search Templates", readOnlyHint: true, destructiveHint: false },
    scoped("search_templates", async (args) =>
      withToolLogging("search_templates", undefined, async () => {
        const params = new URLSearchParams();
        if (args.query) {
          params.set("q", args.query);
        }
        if (args.category) {
          params.set("category", args.category);
        }
        const query = params.toString();
        const path = `/api/workflows/public${query ? `?${query}` : ""}`;
        const data = await callApi(internalApiBaseUrl, authHeader, path, "GET");
        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        };
      })
    )
  );

  server.tool(
    "get_template",
    deprecatedToolDescription(
      "get_template",
      "Get details of a specific workflow template by ID."
    ),
    {
      templateId: z.string().describe("The template workflow ID"),
    },
    { title: "Get Template", readOnlyHint: true, destructiveHint: false },
    scoped("get_template", async (args) =>
      withToolLogging("get_template", undefined, async () => {
        const data = await callApi(
          internalApiBaseUrl,
          authHeader,
          `/api/workflows/${args.templateId}`,
          "GET"
        );
        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        };
      })
    )
  );

  server.tool(
    "deploy_template",
    "Clone a public template workflow into the organization as a new workflow. Refused with nothing copied (422, the error names each step and why) when a Write Contract step sent as a bundle cannot be used by your organization. A step that sent through a Safe that isn't in the organization's wallets has no sender in the clone (web3Connection \"needs-sender\") and does not run until one is set; stepsNeedingSender in the result lists those steps. Set each one's web3Connection to \"default\" (the Default Sender), or pick EOA or one of the organization's Safes in the editor. A step that cannot send from a Safe (Batch Write Contract, a Solana transfer, a protocol write) loses the Safe instead, is not marked and is not listed.",
    {
      templateId: z.string().describe("The template workflow ID to clone"),
      name: z
        .string()
        .optional()
        .describe("Optional name for the cloned workflow"),
    },
    // Unlike create_workflow this takes no `enabled` argument, and the
    // duplicate route inserts without one so the row falls to the schema
    // default of disabled. The clone is inert until a separate call arms it.
    { title: "Deploy Template", readOnlyHint: false, destructiveHint: false },
    scoped("deploy_template", async (args) =>
      withToolLogging("deploy_template", undefined, async () => {
        const data = await callApi(
          internalApiBaseUrl,
          authHeader,
          `/api/workflows/${args.templateId}/duplicate`,
          "POST",
          { name: args.name }
        );
        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        };
      })
    )
  );

  // =========================================================================
  // Meta
  // =========================================================================

  server.tool(
    "tools_documentation",
    "Get documentation on how to use the KeeperHub MCP tools, including workflow creation and safe direct execution.",
    {},
    {
      title: "Tools Documentation",
      readOnlyHint: true,
      destructiveHint: false,
    },
    scoped("tools_documentation", (_args) =>
      withToolLogging("tools_documentation", undefined, () => {
        const text = [
          "KeeperHub MCP Tools Documentation",
          "",
          "WORKFLOW CREATION",
          "1. Call list_action_schemas to discover available actions and triggers",
          "2. Call ai_generate_workflow with a natural language prompt to generate a workflow",
          "3. Call create_workflow with the generated definition to persist it",
          "4. Call execute_workflow to run it manually",
          "5. Call get_execution to poll for completion (returns combined status + logs)",
          "",
          "WORKFLOW MANAGEMENT",
          "- list_workflows: List all org workflows (filter by projectId or tagId)",
          "- get_workflow: Fetch a single workflow by ID",
          "- update_workflow: Modify name, nodes, edges, project, or tag",
          "- delete_workflow: Permanently delete a workflow",
          "",
          "PROJECTS & TAGS",
          "Projects group workflows; tags label them. Both are org-scoped.",
          "- list_projects / list_tags: Discover existing IDs to link to",
          "- create_project / create_tag: Create one, then use the returned id",
          "- Link: pass projectId/tagId to create_workflow or update_workflow",
          "- Unlink: call update_workflow with projectId=null or tagId=null",
          "",
          "INTEGRATIONS",
          "- list_integrations: See all configured credentials (Discord, Sendgrid, wallets)",
          "- get_wallet_integration: Get a specific wallet credential (needed for web3 writes)",
          "",
          "TEMPLATES",
          "- search_templates: Browse public workflow templates",
          "- get_template: Inspect a template's structure",
          "- deploy_template: Clone a template into your org",
          "",
          "DIRECT EXECUTION (EVM WRITES)",
          "1. Call execute_transfer, execute_contract_call, or execute_check_and_execute with simulate=true",
          "2. Continue only after success=true, and wouldRevert=false when that field is present; any tool error is a hard stop",
          "3. Repeat the same arguments with simulate omitted and a unique idempotency_key",
          "4. Poll get_direct_execution_status with bounded backoff until completed or failed",
          "5. Save the terminal transactionLink as the onchain proof",
          "- status unconfirmed means the transaction was broadcast but the chain has not confirmed it yet; it is NOT a failure. Keep polling. Never re-send an unconfirmed execution: the transaction may still land and re-sending moves the funds twice",
          "- simulate must be a JSON boolean, not a string",
          "- simulation is EVM-only; Solana chain IDs 101/103 and their aliases are rejected before the API call",
          "- view/pure calls executed through execute_contract_call return their normal read/no-action result",
          "",
          "DIRECT EXECUTION: SIMULATE RESPONSE SHAPE",
          "A successful dry run on execute_transfer or execute_contract_call arrives as data, the tool result content, with this shape:",
          '- {success: true, status: "simulated", from, to, value, gasEstimate, simulatedReturnValue, wouldRevert: false}',
          "Exception: a view/pure function called through execute_contract_call with simulate: true never reaches the simulator at all -- it dispatches straight to the normal read path and returns {result: ...} at HTTP 200, with no success, status, or wouldRevert field.",
          "A failed dry run does NOT arrive as data. The underlying API returns a non-2xx status -- including 400 (deterministic validation/revert), 422 (WALLET_NOT_CONFIGURED -- no wallet set up for the org, checked before simulation and often the first failure on a fresh org; fix it once, do not retry), 503 (simulator/RPC unavailable), and 429 (rate limited) -- and any non-2xx makes the tool call fail: isError: true, with a text message, not a parseable object -- there is no success or wouldRevert field to branch on. Always branch on isError, never on parsing the failure text as JSON. Exception: a 403 scope denial never reaches the API at all -- withScopeCheck short-circuits to a structured result with isError: true whose text is the one failure body that IS parseable JSON:",
          "- A revert, or a 400 with a machine-readable code (currently only insufficient_balance), gets its text enriched with an appended Reason / Next step block after the original 'API call failed: 400 ... - {...}' line, with a Reason code line added only when the failure carries a code (validation failures only -- a revert has no code field)",
          "- An uncoded validation 400, the 422 wallet-not-configured case, and every 503 (simulator itself failed -- RPC/infra, not a signal the call would succeed), get NO enrichment: the bare 'API call failed: <status> ... - {...}' string, with the failure JSON surviving only as a fragment of that error text",
          '- For reference, the failure JSON embedded in that text has shape {success: false, status: "simulated", from, to, value, error, failureKind, wouldRevert, revertReason?, code?, balanceWei?, requiredWei?, shortfallWei?, nativeSymbol?, originalError?, undecodedRevertData?}; failureKind is "validation", "revert", or "unavailable" -- when failureKind is "unavailable" (a 503), wouldRevert is false but is not the signal to read: the simulator itself failed, not the call, so branch on success and failureKind rather than wouldRevert to tell it apart from a real revert',
          "execute_check_and_execute's simulate response has three distinct branches, not one shared shape:",
          "- Condition not met: {success, status, executed: false, conditionResult} -- no gasEstimate, no wouldRevert (no call was made); arrives as data",
          "- Condition met, action is view/pure: {success, status, executed: true, conditionResult, result} -- no gasEstimate, no wouldRevert; arrives as data",
          "- Condition met, action is a write: follows the execute_transfer/execute_contract_call rule above -- a successful dry run arrives as data (the full simulate shape plus executed and conditionResult); a failed one is isError text embedding the same failure JSON, not data, plus executed and conditionResult when the failure came from the simulator itself (400/503) -- the 422 wallet-not-configured case is checked before the condition is evaluated, so it carries neither field",
          "Full field-by-field docs: https://docs.keeperhub.com/api/direct-execution#dry-run-simulation",
          "",
          "PROTOCOL WRITES",
          "1. Call execute_protocol_action with a unique idempotency_key. There is no simulate / dry-run mode; a write signs and broadcasts immediately",
          "2. Poll get_direct_execution_status with bounded backoff until completed or failed",
          "3. Save the terminal transactionLink as the onchain proof",
          "- status unconfirmed is non-terminal: keep polling. Never rotate the key or re-send; the transaction may still land",
          "",
          "GAS TOP-UP (USDC TO NATIVE ETH)",
          "- top_up_gas converts USDC in the org wallet into native ETH on that same wallet (approve, swap, unwrap; all gas-sponsored). No simulate mode; pass a unique idempotency_key",
          "- Read steps[] in the response: a partial run (e.g. swap confirmed, unwrap failed) leaves WETH in the wallet. Do not call again to finish it; the USDC is already spent",
          "",
          "TEMPLATE SYNTAX",
          "Reference outputs from previous nodes using: {{@nodeId:Label.field}}",
          "Example: {{@check-balance:Check Balance.balance}}",
          "",
          "CHAIN IDs",
          "- Ethereum Mainnet: 1",
          "- Base: 8453",
          "- Base Sepolia Testnet: 84532",
          "- Sepolia Testnet: 11155111",
          "- Use list_action_schemas (with includeChains: true) for the full list",
        ].join("\n");

        return {
          content: [{ type: "text", text }],
        };
      })
    )
  );

  // ===========================================================================
  // Direct Web3 Execution
  // ===========================================================================

  server.tool(
    "execute_transfer",
    "Transfer native tokens (ETH, MATIC) or ERC20 tokens from your wallet to a recipient address. Requires a wallet integration. Full simulate response shape (success/failure fields, failureKind values): https://docs.keeperhub.com/api/direct-execution#dry-run-simulation",
    {
      chain_id: looseString(
        "Chain ID (e.g., '1' for Ethereum, '8453' for Base, or '103' for Solana Devnet). Solana transfers can broadcast, but simulate is currently EVM-only."
      ),
      to_address: z
        .string()
        .describe("Recipient wallet address (EVM 0x or Solana base58)"),
      amount: looseString(
        "Amount to transfer in human-readable units (e.g., '0.1')"
      ),
      token_address: z
        .string()
        .optional()
        .describe(
          "ERC20 token contract address. Omit for native token transfers."
        ),
      gas_limit_multiplier: looseString(
        "Gas limit multiplier (e.g., '1.5' for 50% buffer)"
      ).optional(),
      simulate: SIMULATE_ARG,
      idempotency_key: IDEMPOTENCY_KEY_ARG,
    },
    { title: "Transfer Funds", readOnlyHint: false, destructiveHint: true },
    scoped(
      "execute_transfer",
      async (args) =>
        withToolLogging("execute_transfer", undefined, async () => {
          assertSimulationSupported(args.chain_id, args.simulate);
          const data = await callExecuteApi(
            internalApiBaseUrl,
            authHeader,
            "/api/execute/transfer",
            "POST",
            {
              chainId: args.chain_id,
              recipientAddress: args.to_address,
              amount: args.amount,
              tokenAddress: args.token_address,
              gasLimitMultiplier: args.gas_limit_multiplier,
              simulate: args.simulate,
            },
            args.idempotency_key,
            NO_MCP_FETCH_TIMEOUT
          );
          return {
            content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
          };
        }),
      isSimulationRequest
    )
  );

  server.tool(
    "execute_contract_call",
    'Call a smart contract function. For view/pure functions, returns the result directly. For state-changing functions, submits a transaction and returns the execution ID. Requires a wallet integration for write calls. Full example: {"contract_address": "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238", "chain_id": "11155111", "function_name": "transfer", "function_args": "[\\"0xRecipient...\\", \\"1000\\"]"} - note that function_args is a JSON array encoded as a string. Full simulate response shape (success/failure fields, failureKind values): https://docs.keeperhub.com/api/direct-execution#dry-run-simulation',
    {
      contract_address: z.string().describe("Contract address (0x...)"),
      chain_id: looseString("Chain ID (e.g., '1' for Ethereum)"),
      function_name: z
        .string()
        .describe("Solidity function name (e.g., 'balanceOf', 'transfer')"),
      function_args: looseJsonString(
        'JSON array of function arguments (e.g., \'["0x...", "1000"]\')'
      ).optional(),
      abi: looseJsonString(
        "Contract ABI as JSON string. Auto-fetched for verified contracts if omitted."
      ).optional(),
      value: looseString(
        "Native value to send with the call, as a decimal string in ether units (e.g. '0.1'). For payable functions."
      ).optional(),
      gas_limit_multiplier: looseString(
        "Gas limit multiplier (e.g., '1.5' for 50% buffer)"
      ).optional(),
      priority_fee_gwei: looseString(
        "Explicit maxPriorityFeePerGas in gwei (e.g., '2'). Bypasses the chain's default min/max priority-fee clamp. Use when the network's mempool requires a tip above the configured floor, or to be ordered ahead of other transactions in the same block. Plain decimal, greater than 0, at most 10000. When set, the call is not gas-sponsored and pays gas from the sending wallet."
      ).optional(),
      simulate: SIMULATE_ARG,
      idempotency_key: IDEMPOTENCY_KEY_ARG,
    },
    { title: "Contract Call", readOnlyHint: false, destructiveHint: true },
    scoped(
      "execute_contract_call",
      async (args) =>
        withToolLogging("execute_contract_call", undefined, async () => {
          assertSimulationSupported(args.chain_id, args.simulate);
          const data = await callExecuteApi(
            internalApiBaseUrl,
            authHeader,
            "/api/execute/contract-call",
            "POST",
            {
              contractAddress: args.contract_address,
              chainId: args.chain_id,
              functionName: args.function_name,
              functionArgs: args.function_args,
              abi: args.abi,
              value: args.value,
              gasLimitMultiplier: args.gas_limit_multiplier,
              priorityFeeGwei: args.priority_fee_gwei,
              simulate: args.simulate,
            },
            args.idempotency_key,
            NO_MCP_FETCH_TIMEOUT
          );
          return {
            content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
          };
        }),
      isSimulationRequest
    )
  );

  server.tool(
    "execute_check_and_execute",
    'Read one supported scalar from a contract and execute an action if its condition is met. A single Solidity integer output supports every operator; a single address or bytes1 through bytes32 output supports eq and neq only. Empty, multiple, compound, and other scalar outputs are rejected before the RPC read. Useful for conditional on-chain operations (e.g., \'if balance > 1000, then transfer\'). Requires a wallet integration. Full example: {"contract_address": "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238", "chain_id": "11155111", "function_name": "balanceOf", "function_args": "[\\"0xHolder...\\"]", "condition": {"operator": "gt", "value": "1000"}, "action": {"contract_address": "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238", "function_name": "transfer", "function_args": "[\\"0xRecipient...\\", \\"1000\\"]"}} - note that function_args is a JSON array encoded as a string, on both the check and the action. The simulate response does NOT always carry gasEstimate/wouldRevert: a condition that is not met, or a view/pure action, never made a call to estimate, so those fields are absent on those two branches. Only a write action returns the full simulate shape (plus executed and conditionResult). Full response shapes for all three branches: https://docs.keeperhub.com/api/direct-execution#check-and-execute-specifics',
    {
      contract_address: z
        .string()
        .describe("Contract address to read the check value from (0x...)"),
      chain_id: looseString("Chain ID (e.g., '1' for Ethereum)"),
      function_name: z
        .string()
        .describe(
          "Function to call for the check; it must return one Solidity integer, address, or bytes1 through bytes32 value (e.g., 'balanceOf' or 'owner')"
        ),
      function_args: looseJsonString(
        "JSON array of function arguments for the check"
      ).optional(),
      abi: looseJsonString(
        "ABI for the check contract (auto-fetched if omitted)"
      ).optional(),
      condition: z.object({
        operator: z
          .enum(["eq", "neq", "gt", "lt", "gte", "lte"])
          .describe("Comparison operator"),
        value: looseString(
          "BigInt-compatible decimal or hexadecimal target value to compare against"
        ),
      }),
      action: z.object({
        contract_address: z
          .string()
          .describe("Contract to call if condition met (0x...)"),
        function_name: z
          .string()
          .describe("Function to execute if condition met"),
        function_args: looseJsonString(
          "JSON array of function arguments for the action"
        ).optional(),
        abi: looseJsonString("ABI for the action contract").optional(),
        gas_limit_multiplier: looseString(
          "Gas limit multiplier for the action"
        ).optional(),
      }),
      simulate: SIMULATE_ARG,
      idempotency_key: IDEMPOTENCY_KEY_ARG,
    },
    { title: "Check and Execute", readOnlyHint: false, destructiveHint: true },
    scoped(
      "execute_check_and_execute",
      async (args) =>
        withToolLogging("execute_check_and_execute", undefined, async () => {
          assertSimulationSupported(args.chain_id, args.simulate);
          const data = await callExecuteApi(
            internalApiBaseUrl,
            authHeader,
            "/api/execute/check-and-execute",
            "POST",
            {
              contractAddress: args.contract_address,
              chainId: args.chain_id,
              functionName: args.function_name,
              functionArgs: args.function_args,
              abi: args.abi,
              condition: args.condition,
              action: {
                contractAddress: args.action.contract_address,
                functionName: args.action.function_name,
                functionArgs: args.action.function_args,
                abi: args.action.abi,
                gasLimitMultiplier: args.action.gas_limit_multiplier,
              },
              simulate: args.simulate,
            },
            args.idempotency_key,
            NO_MCP_FETCH_TIMEOUT
          );
          return {
            content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
          };
        }),
      isSimulationRequest
    )
  );

  server.tool(
    "top_up_gas",
    "Convert USDC in your organization's Turnkey wallet into native ETH on the same wallet, so it can pay native value (ETH transfers, withdrawals, self-paid gas). Runs three gas-sponsored transactions: approve exactly amount_usdc to Uniswap SwapRouter02, swap USDC to WETH with a minimum output derived server-side from an on-chain QuoterV2 quote less 0.5%, and unwrap the WETH. The recipient is always your organization wallet; there is no recipient or slippage parameter. Refused if gas sponsorship is unavailable on the chain, the amount exceeds the per-call stablecoin cap (100 USD by default) or would pass the organization's daily gas top-up limit (200 USD per UTC day by default), or the organization circuit breaker is engaged. The response lists each step (approve, swap, unwrap) with its status and transaction hash, so a partial run - for example WETH left unwrapped - is explicit. Chains: 1, 8453, 42161, 11155111. Not the same as pay-as-you-go billing top-up, which is sending USDC to pay for executions. Details: https://docs.keeperhub.com/api/direct-execution#gas-top-up",
    {
      chain_id: looseString(
        "Chain ID: '1' (Ethereum), '8453' (Base), '42161' (Arbitrum) or '11155111' (Sepolia)"
      ),
      amount_usdc: looseString(
        "USDC to convert, in human-readable units with at most 6 decimals (e.g., '5' or '2.50')"
      ),
      idempotency_key: IDEMPOTENCY_KEY_ARG,
    },
    { title: "Top Up Gas", readOnlyHint: false, destructiveHint: true },
    scoped("top_up_gas", async (args) =>
      withToolLogging("top_up_gas", undefined, async () => {
        const data = await callExecuteApi(
          internalApiBaseUrl,
          authHeader,
          "/api/execute/gas-top-up",
          "POST",
          {
            chainId: args.chain_id,
            amountUsdc: args.amount_usdc,
          },
          args.idempotency_key,
          NO_MCP_FETCH_TIMEOUT
        );
        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        };
      })
    )
  );

  server.tool(
    "get_direct_execution_status",
    "Get the status of a direct execution (transfer or contract call). Returns transaction hash, status, and result when complete. Status is one of pending, running, unconfirmed, completed, failed; only completed and failed are terminal. unconfirmed means the transaction is on chain but not yet confirmed, so keep polling rather than re-sending.",
    {
      execution_id: z
        .string()
        .describe(
          "The execution ID returned by execute_transfer, execute_contract_call, execute_protocol_action, execute_check_and_execute, or top_up_gas"
        ),
    },
    {
      title: "Get Direct Execution Status",
      readOnlyHint: true,
      destructiveHint: false,
    },
    scoped("get_direct_execution_status", async (args) =>
      withToolLogging("get_direct_execution_status", undefined, async () => {
        const data = await callApi(
          internalApiBaseUrl,
          authHeader,
          `/api/execute/${args.execution_id}/status`,
          "GET"
        );
        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        };
      })
    )
  );

  // =========================================================================
  // Agent DX tools (cron, executions, notifications, spending, Tempo hold)
  // =========================================================================

  server.tool(
    "validate_cron",
    "Validate a cron expression or interval schedule before creating a schedule trigger. Returns { valid, error?, description? }.",
    {
      cronExpression: z
        .string()
        .describe("Cron expression with 5 or 6 fields (e.g. '0 9 * * *')"),
      scheduleIntervalSeconds: z
        .number()
        .int()
        .positive()
        .optional()
        .describe(
          "Optional interval trigger seconds (minimum 60). Validated separately from cronExpression."
        ),
    },
    { title: "Validate Cron", readOnlyHint: true, destructiveHint: false },
    scoped("validate_cron", async (args) =>
      withToolLogging("validate_cron", undefined, () => {
        const cronResult = validateCronExpression(args.cronExpression);
        const description = cronResult.valid
          ? describeCron(args.cronExpression)
          : undefined;
        let intervalError: string | undefined;
        if (args.scheduleIntervalSeconds !== undefined) {
          try {
            parseIntervalSeconds(args.scheduleIntervalSeconds);
          } catch (error) {
            intervalError =
              error instanceof IntervalTooSmallError
                ? error.message
                : "Invalid scheduleIntervalSeconds";
          }
        }
        const valid = cronResult.valid && intervalError === undefined;
        const payload: {
          valid: boolean;
          error?: string;
          description?: string;
        } = {
          valid,
          error: cronResult.error ?? intervalError,
        };
        if (valid) {
          payload.description = description;
        }
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(payload, null, 2),
            },
          ],
        };
      })
    )
  );

  server.tool(
    "list_executions",
    "List workflow and direct executions for the organization with cursor pagination. Each run says how long it waited before it started (startupMs and its parts), how long it worked (executionMs) and why it did not use Low latency (lowLatencyFallbackReason). Wraps GET /api/analytics/runs.",
    {
      cursor: z
        .string()
        .optional()
        .describe("Pagination cursor from prior page"),
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe("Page size (default 50, max 100)"),
      status: z
        .string()
        .optional()
        .describe(`Filter by status: ${RUN_FILTER_STATUSES.join(", ")}`),
      source: z
        .enum(["workflow", "direct"])
        .optional()
        .describe("Filter by execution source"),
      range: z
        .string()
        .optional()
        .describe("Time range preset (e.g. 24h, 7d, 30d)"),
      startType: z
        .array(z.enum(START_TYPES))
        .optional()
        .describe(
          "Only runs that started this way: low-latency, standard or in-process. A run that has not started is matched by its setting"
        ),
      lowLatencyMissed: z
        .boolean()
        .optional()
        .describe(
          "Only runs with Low latency on that got Standard latency. With startType, runs that match either"
        ),
      startupMin: runLengthBound("Only runs whose startup took at least this"),
      startupMax: runLengthBound("Only runs whose startup took less than this"),
      executionMin: runLengthBound("Only runs that worked at least this long"),
      executionMax: runLengthBound("Only runs that worked for less than this"),
    },
    { title: "List Executions", readOnlyHint: true, destructiveHint: false },
    scoped("list_executions", async (args) =>
      withToolLogging("list_executions", undefined, async () => {
        const params = new URLSearchParams();
        if (args.cursor) {
          params.set("cursor", args.cursor);
        }
        if (args.limit !== undefined) {
          params.set("limit", String(args.limit));
        }
        if (args.status) {
          params.set("status", args.status);
        }
        if (args.source) {
          params.set("source", args.source);
        }
        if (args.range) {
          params.set("range", args.range);
        }
        for (const type of args.startType ?? []) {
          params.append("startType", type);
        }
        if (args.lowLatencyMissed) {
          params.set("lowLatencyMissed", "true");
        }
        for (const bound of RUN_LENGTH_BOUNDS) {
          if (args[bound] !== undefined) {
            params.set(bound, String(args[bound]));
          }
        }
        const query = params.toString();
        const path = `/api/analytics/runs${query ? `?${query}` : ""}`;
        const data = await callApi(internalApiBaseUrl, authHeader, path, "GET");
        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        };
      })
    )
  );

  server.tool(
    "get_run_times",
    "Average startup, execution or total time of the organization's workflow runs over a time range: per time step, compared with the previous period, with the slowest runs and the five slowest workflows. For startup also how many runs could use Low latency, used it, or never started. All lengths are in milliseconds. Wraps GET /api/analytics/run-times.",
    {
      metric: z
        .enum(["startup", "execution", "total"])
        .describe(
          "startup: the wait before the first step. execution: the steps. total: both"
        ),
      range: z
        .enum(["1h", "24h", "7d", "30d", "custom"])
        .optional()
        .describe("Time range (default 24h). custom needs customStart"),
      customStart: z
        .string()
        .optional()
        .describe("Start of a custom range, ISO time"),
      customEnd: z
        .string()
        .optional()
        .describe("End of a custom range, ISO time (default now)"),
      tz: z
        .string()
        .optional()
        .describe("IANA time zone of the time steps (default UTC)"),
      projectId: z.string().optional().describe("Only this project"),
    },
    { title: "Get Run Times", readOnlyHint: true, destructiveHint: false },
    scoped("get_run_times", async (args) =>
      withToolLogging("get_run_times", undefined, async () => {
        const params = new URLSearchParams(
          Object.entries(args).flatMap(([name, value]) =>
            value === undefined ? [] : [[name, value]]
          )
        );
        const data = await callApi(
          internalApiBaseUrl,
          authHeader,
          `/api/analytics/run-times?${params}`,
          "GET"
        );
        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        };
      })
    )
  );

  server.tool(
    "get_spending_limits",
    "Get the organization's daily direct-execution spending caps and current usage (EVM wei and Solana lamports). Plan against effectiveDailyCapWei / effectiveDailySolanaCapLamports: those are what is enforced. A null dailyCapWei means the organization set no cap of its own, NOT that spending is unlimited -- the platform default applies and requests above it are refused.",
    {},
    {
      title: "Get Spending Limits",
      readOnlyHint: true,
      destructiveHint: false,
    },
    scoped("get_spending_limits", async () =>
      withToolLogging("get_spending_limits", undefined, async () => {
        const data = await callApi(
          internalApiBaseUrl,
          authHeader,
          "/api/analytics/spend-cap",
          "GET"
        );
        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        };
      })
    )
  );

  server.tool(
    "test_notification",
    "Test an integration connection (e.g. Discord, Slack, SendGrid) without saving credentials. May send a real test message depending on the integration type.",
    {
      type: z
        .string()
        .describe(
          "Integration plugin type (e.g. 'discord', 'slack', 'sendgrid')"
        ),
      config: z
        .record(z.string(), z.string())
        .describe(
          "Credential fields to test (same shape as integration config)"
        ),
    },
    // type and config are caller-supplied and reach the plugin unfiltered,
    // so this sends a real message to an address the caller chooses, or
    // opens a database connection to a host it names. The send cannot be
    // recalled; persisting nothing does not make it additive.
    { title: "Test Notification", readOnlyHint: false, destructiveHint: true },
    scoped("test_notification", async (args) =>
      withToolLogging("test_notification", undefined, async () => {
        const data = await callApi(
          internalApiBaseUrl,
          authHeader,
          "/api/integrations/test",
          "POST",
          { type: args.type, config: args.config }
        );
        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        };
      })
    )
  );

  server.tool(
    "tempo_sign_and_hold",
    "Sign a Tempo transfer-with-memo transaction and hold it for later broadcast (Sign and Hold). Org owner only. Returns paymentId for tempo_release_hold or tempo_cancel_hold.",
    {
      network: z.string().describe("Tempo network name or chain ID"),
      tokenConfig: z
        .union([z.string(), z.record(z.string(), z.unknown())])
        .describe("Token symbol or address config"),
      amount: z.string().describe("Human-readable token amount"),
      recipientAddress: z.string().describe("Recipient address"),
      memo: z
        .string()
        .optional()
        .describe(
          "Attached on-chain as an indexed bytes32 topic. Plain text (<= 31 bytes) is utf8-encoded; a 0x + 64-hex value is used verbatim (e.g. a receipt hash)."
        ),
      broadcastMode: z
        .enum(["manual", "schedule"])
        .optional()
        .describe("manual (default) or schedule"),
      broadcastAt: z
        .string()
        .optional()
        .describe("ISO timestamp when broadcastMode is schedule"),
      validBefore: z
        .string()
        .optional()
        .describe("Optional on-chain expiry override"),
      idempotency_key: IDEMPOTENCY_KEY_ARG,
    },
    // Produces a signed transfer authorization against org funds, and
    // broadcastMode "schedule" sends it without a further call.
    {
      title: "Tempo Sign and Hold",
      readOnlyHint: false,
      destructiveHint: true,
    },
    scoped("tempo_sign_and_hold", async (args) =>
      withToolLogging("tempo_sign_and_hold", undefined, async () => {
        const {
          idempotency_key: idempotencyKey,
          network,
          tokenConfig,
          amount,
          recipientAddress,
          memo,
          broadcastMode,
          broadcastAt,
          validBefore,
        } = args;
        const data = await callApi(
          internalApiBaseUrl,
          authHeader,
          "/api/tempo/held-payments",
          "POST",
          {
            network,
            tokenConfig,
            amount,
            recipientAddress,
            memo,
            broadcastMode,
            broadcastAt,
            validBefore,
          },
          idempotencyKey,
          NO_MCP_FETCH_TIMEOUT
        );
        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        };
      })
    )
  );

  server.tool(
    "tempo_cancel_hold",
    "Cancel a pending Tempo held payment so it is never broadcast. Org owner only.",
    {
      paymentId: z
        .string()
        .describe("Held payment ID from tempo_sign_and_hold"),
    },
    // Permanently voids a pending payment; the signature cannot be revived.
    {
      title: "Tempo Cancel Hold",
      readOnlyHint: false,
      destructiveHint: true,
    },
    scoped("tempo_cancel_hold", async (args) =>
      withToolLogging("tempo_cancel_hold", undefined, async () => {
        const data = await callApi(
          internalApiBaseUrl,
          authHeader,
          `/api/tempo/held-payments/${encodeURIComponent(args.paymentId)}/cancel`,
          "POST",
          {}
        );
        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        };
      })
    )
  );

  server.tool(
    "tempo_release_hold",
    "Release (broadcast) a held Tempo payment now. Org owner only. Interactive browser sessions still require step-up MFA; OAuth and API-key callers may release without MFA.",
    {
      paymentId: z
        .string()
        .describe("Held payment ID from tempo_sign_and_hold"),
      idempotency_key: IDEMPOTENCY_KEY_ARG,
    },
    // Broadcasts the held transfer. Irreversible movement of real funds.
    {
      title: "Tempo Release Hold",
      readOnlyHint: false,
      destructiveHint: true,
    },
    scoped("tempo_release_hold", async (args) =>
      withToolLogging("tempo_release_hold", undefined, async () => {
        const data = await callApi(
          internalApiBaseUrl,
          authHeader,
          `/api/tempo/held-payments/${encodeURIComponent(args.paymentId)}/broadcast`,
          "POST",
          {},
          args.idempotency_key,
          NO_MCP_FETCH_TIMEOUT
        );
        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        };
      })
    )
  );
}

// =============================================================================
// Protocol meta-tools (replaces individual per-action tool registration)
// =============================================================================

const QUERY_TERM_SPLIT_RE = /\s+/;

// An empty result reads as "the platform cannot do this", so name the
// filters that can hide an action the caller asked for.
function buildNoActionMatchHint(args: {
  query?: string;
  protocol?: string;
}): string {
  const parts = [
    "No action matched this search, which does not mean the capability is missing.",
  ];
  if (args.query) {
    parts.push(
      `Every word in query "${args.query}" must appear in an action's label, description, or actionType. Retry with a single keyword such as "swap", "balance", or "borrow".`
    );
  }
  if (args.protocol) {
    parts.push(
      `The protocol filter "${args.protocol}" must match a protocol slug exactly (e.g. "uniswap", not "uniswap-v3"). Drop it to search every protocol.`
    );
  }
  return parts.join(" ");
}

export function registerMetaTools(
  server: McpServer,
  internalApiBaseUrl: string,
  authHeader: string,
  scope?: string,
  credentialType?: AuthMethod
): void {
  // Binds the request's scope and credential family once, so every tool below
  // reads as a gate on the tool name and nothing has to remember to thread the
  // denial context through 40 call sites.
  const scoped = <H extends AnyToolHandler>(
    toolName: string,
    handler: H,
    readOnlyWhen?: ReadOnlyWhen
  ): H =>
    withScopeCheck(toolName, scope, handler, readOnlyWhen, credentialType);

  // Meta-tool 1: Search and discover available protocol actions
  server.tool(
    "search_protocol_actions",
    "Search for available protocol actions across all supported DeFi protocols (Aave, Morpho, Chronicle, Chainlink, Uniswap, Compound, Lido, etc.). Call this first to discover what actions are available and what parameters they require, then use execute_protocol_action only when protocolDirectExecution is true; otherwise use the action-specific sibling tool (such as execute_transfer or execute_contract_call) or workflow execution.",
    {
      query: z
        .string()
        .optional()
        .describe(
          "Keyword search across action names, descriptions, and action types. Every word must match, so fewer words match more actions (e.g., 'ETH balance', 'borrow', 'swap'). Omit to list every action."
        ),
      protocol: z
        .string()
        .optional()
        .describe(
          "Filter by protocol name (e.g., 'chronicle', 'aave-v3', 'morpho', 'uniswap', 'compound', 'lido', 'chainlink')"
        ),
    },
    {
      title: "Search Protocol Actions",
      readOnlyHint: true,
      destructiveHint: false,
    },
    scoped("search_protocol_actions", async (args) =>
      withToolLogging("search_protocol_actions", undefined, async () => {
        const params = new URLSearchParams();
        if (args.protocol) {
          params.set("category", args.protocol);
        }
        params.set("includeChains", "false");
        const path = `/api/mcp/schemas${params.toString() ? `?${params.toString()}` : ""}`;
        const data = (await callApi(
          internalApiBaseUrl,
          authHeader,
          path,
          "GET"
        )) as Record<string, unknown>;

        const actions = (data.actions ?? {}) as Record<
          string,
          {
            actionType?: string;
            label?: string;
            description?: string;
            requiredFields?: Record<string, string>;
            optionalFields?: Record<string, string>;
            requiresCredentials?: boolean;
            requiredPlan?: string | null;
            featureEnabled?: boolean;
            protocolDirectExecution?: boolean;
          }
        >;

        let results = Object.values(actions);

        // Every term must appear somewhere in the action's searchable
        // text, so a phrase like "token swap" matches instead of being
        // treated as one literal substring that never occurs.
        if (args.query) {
          const terms = args.query
            .toLowerCase()
            .split(QUERY_TERM_SPLIT_RE)
            .filter(Boolean);
          results = results.filter((a) => {
            const haystack =
              `${a.label ?? ""} ${a.description ?? ""} ${a.actionType ?? ""}`.toLowerCase();
            return terms.every((term) => haystack.includes(term));
          });
        }

        // Return compact results
        const compact = results.map((a) => ({
          actionType: a.actionType,
          label: a.label,
          description: a.description,
          requiredFields: a.requiredFields,
          optionalFields: a.optionalFields,
          requiresCredentials: a.requiresCredentials,
          requiredPlan: a.requiredPlan ?? null,
          featureEnabled: a.featureEnabled ?? true,
          protocolDirectExecution: a.protocolDirectExecution ?? false,
        }));

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  count: compact.length,
                  actions: compact,
                  ...(compact.length === 0
                    ? { hint: buildNoActionMatchHint(args) }
                    : {}),
                },
                null,
                2
              ),
            },
          ],
        };
      })
    )
  );

  // Meta-tool 2: Execute any protocol action by actionType
  server.tool(
    "execute_protocol_action",
    "Execute a DeFi protocol action directly. Use search_protocol_actions first to discover available actions and their required parameters. The actionType follows the format 'protocol/action-slug' (e.g., 'chronicle/eth-usd-read', 'aave-v3/supply', 'morpho/get-position'). Pass all required parameters in the params object. This tool has no dry-run mode and no simulate flag; writes sign and broadcast. Write actions return HTTP 202 with executionId and status; poll get_direct_execution_status for the full receipt. For writes, pass idempotency_key and retry with the same key when the previous attempt's outcome is unknown (e.g. after a timeout). Do not re-send when status is unconfirmed.",
    {
      actionType: z
        .string()
        .describe(
          "The action identifier in 'protocol/action-slug' format (e.g., 'chronicle/eth-usd-read', 'aave-v3/get-user-account-data')"
        ),
      params: z
        .record(z.string(), z.unknown())
        .describe(
          "Action parameters as key-value pairs (e.g., {network: '1', address: '0x...'}). Use search_protocol_actions to discover required params."
        ),
      idempotency_key: IDEMPOTENCY_KEY_ARG,
    },
    // actionType selects both reads (chronicle/eth-usd-read) and writes
    // (aave-v3/supply) through one entry point, and a static annotation
    // cannot vary by argument, so it takes the worst case of the two.
    {
      title: "Execute Protocol Action",
      readOnlyHint: false,
      destructiveHint: true,
    },
    scoped("execute_protocol_action", async (args) =>
      withToolLogging("execute_protocol_action", undefined, async () => {
        const parts = args.actionType.split("/");
        if (parts.length < 2) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: "Invalid actionType format",
                  message:
                    "actionType must be in 'protocol/action-slug' format (e.g., 'chronicle/eth-usd-read')",
                }),
              },
            ],
            isError: true,
          };
        }

        const integration = parts[0];
        const slug = parts.slice(1).join("/");

        const data = await callApi(
          internalApiBaseUrl,
          authHeader,
          `/api/execute/${integration}/${slug}`,
          "POST",
          args.params as Record<string, unknown>,
          args.idempotency_key,
          NO_MCP_FETCH_TIMEOUT
        );

        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        };
      })
    )
  );

  // Meta-tool 3: Search listed workflows callable by external agents
  server.tool(
    "search_workflows",
    "Search KeeperHub listed workflows callable by external agents. Returns slug, description, inputSchema, and price for each match. Use sort='popular' to rank by usage, sort='recent' to see new listings first; omit sort for the default ordering. Use call_workflow to invoke a result.",
    {
      query: z.string().optional().describe("Natural-language search query"),
      category: z
        .string()
        .optional()
        .describe("Category filter (e.g., 'defi', 'monitoring')"),
      chain: z
        .string()
        .optional()
        .describe("Chain ID filter (e.g., '8453' for Base, '1' for Ethereum)"),
      sort: z
        .enum(["popular", "recent"])
        .optional()
        .describe(
          "Sort order: 'popular' (most-called workflows first) or 'recent' (most-recently listed first). Omit for the default catalog ordering."
        ),
      workflowType: z
        .enum(["read", "write"])
        .optional()
        .describe(
          "Filter by workflow type. 'read' executes and returns the result; 'write' returns unsigned calldata for the caller to submit."
        ),
    },
    { title: "Search Workflows", readOnlyHint: true, destructiveHint: false },
    scoped("search_workflows", async (args) =>
      withToolLogging("search_workflows", undefined, async () => {
        const params = new URLSearchParams();
        if (args.query) {
          params.set("q", args.query);
        }
        if (args.category) {
          params.set("category", args.category);
        }
        if (args.chain) {
          params.set("chain", args.chain);
        }
        if (args.sort) {
          params.set("sort", args.sort);
        }
        if (args.workflowType) {
          params.set("workflowType", args.workflowType);
        }
        const query = params.toString();
        const path = `/api/mcp/workflows${query ? `?${query}` : ""}`;
        const data = await callApi(internalApiBaseUrl, authHeader, path, "GET");
        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        };
      })
    )
  );

  // Meta-tool 4: Invoke a listed workflow by its globally unique slug
  server.tool(
    "call_workflow",
    "Invoke a listed KeeperHub workflow. For read workflows, executes and returns the result. For write workflows, returns unsigned calldata {to, data, value} for the caller to submit. Use search_workflows first to discover available workflows. PAID WORKFLOWS: this tool DOES NOT auto-pay. A paid listing returns HTTP 402 with an x402 challenge — pay it with @keeperhub/wallet's paymentSigner.fetch(), agentcash's mcp__agentcash__fetch, or the marketplace UI, then retry with PAYMENT-SIGNATURE (or Authorization: Payment for MPP). The 402 error message includes the price and concrete next-step paths. Pass idempotency_key only for paid calls after payment is verified: the key is scoped to the verified payer and protocol. Once finalized (including a `running` completion after the wait timeout), retrying with the SAME key replays that outcome and does not start a second execution. Free listings ignore the key (no caller identity to scope). A NEW PAYMENT-SIGNATURE can still settle (x402 settles after HTTP 200). Identical-credential replay is also blocked by payment_hash.",
    {
      slug: z
        .string()
        .describe(
          "The workflow's listed slug (listedSlug from search results)"
        ),
      inputs: z
        .record(z.string(), z.unknown())
        .describe("Input fields as declared in the workflow's inputSchema"),
      idempotency_key: z
        .string()
        // Keep in sync with MAX_IDEMPOTENCY_KEY_LENGTH in lib/idempotency.ts.
        // Do not import that module here: it is server-only and breaks Vitest
        // collection for tools importers that do not mock server-only.
        .max(255)
        .optional()
        .describe(
          "Optional Idempotency-Key for paid listings after payment verification. Scoped to the verified payer and protocol so a retry with the same key does not start a second execution (within 24h once finalized, including `running`). Free listings ignore this field. This tool does not attach payment credentials — pay a 402 challenge externally, then retry. A new PAYMENT-SIGNATURE can still settle. Two 409s are possible: `idempotency_in_progress` (retryable true) means retry shortly with the same key; `idempotency_conflict` (retryable false) means this body is not the body the key was bound to — rotate only for genuinely different work."
        ),
    },
    // Invokes a third-party listing whose body we do not control, and a paid
    // listing charges USDC on retry after the 402 is settled.
    { title: "Call Workflow", readOnlyHint: false, destructiveHint: true },
    scoped("call_workflow", async (args) =>
      withToolLogging("call_workflow", undefined, async () => {
        try {
          const data = await callApi(
            internalApiBaseUrl,
            authHeader,
            `/api/mcp/workflows/${encodeURIComponent(args.slug)}/call`,
            "POST",
            args.inputs,
            args.idempotency_key,
            NO_MCP_FETCH_TIMEOUT
          );
          return {
            content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
          };
        } catch (err) {
          // 402 is an expected outcome for paid listings. Augment the
          // generic API error with the price and concrete payment paths so
          // the caller knows how to retry — the previous behaviour was to
          // surface a raw `API call failed: 402 Payment Required - {...}`
          // error, which left agents guessing.
          if (err instanceof Error && is402Error(err.message)) {
            throw new Error(buildPaymentRequiredHint(args.slug, err.message));
          }
          throw err;
        }
      })
    )
  );

  // Curator tool 1: Publish a workflow to the marketplace catalog
  server.tool(
    "list_workflow",
    "Publish a workflow to the KeeperHub marketplace catalog. Sets isListed=true, assigns or preserves listedSlug, refreshes listedAt. Other agents discover the listing via search_workflows and invoke it via call_workflow. Use this after creating a workflow with create_workflow. Idempotent: re-publishing preserves the original slug. A read workflow with a step that sends or signs from the organization's wallet is refused with WALLET_STEP_IN_READ_LISTING.",
    {
      workflowId: z
        .string()
        .describe("The internal ID of the workflow to publish"),
      slug: z
        .string()
        .optional()
        .describe(
          "Public URL slug for the listing (e.g. 'my-defi-alert'). Required on first publish; preserved on re-publish."
        ),
      category: z
        .string()
        .optional()
        .describe("Workflow category (e.g. 'defi', 'monitoring')"),
      chain: z
        .string()
        .optional()
        .describe("Chain ID this workflow targets (e.g. '8453' for Base)"),
      inputSchema: z
        .record(z.string(), z.unknown())
        .optional()
        .describe("JSON Schema for the workflow's input parameters"),
      outputMapping: z
        .record(z.string(), z.unknown())
        .optional()
        .describe("Mapping of workflow output fields to return values"),
      workflowType: z
        .enum(["read", "write"])
        .optional()
        .describe(
          "Workflow type: 'read' for read-only, 'write' for state-changing"
        ),
    },
    // Makes a private workflow publicly callable and full-replaces the
    // listing's inputSchema/outputMapping, matching unlist_workflow, its
    // inverse.
    { title: "List Workflow", readOnlyHint: false, destructiveHint: true },
    scoped("list_workflow", async (args) =>
      withToolLogging("list_workflow", undefined, async () => {
        const { workflowId, ...metadata } = args;
        const data = await callApi(
          internalApiBaseUrl,
          authHeader,
          `/api/mcp/workflows/${encodeURIComponent(workflowId)}/listing`,
          "POST",
          metadata
        );
        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        };
      })
    )
  );

  // Curator tool 2: Remove a workflow from the marketplace catalog
  server.tool(
    "unlist_workflow",
    "Remove a workflow from the marketplace catalog. Slug is preserved for re-listing. Use when the workflow is deprecated or temporarily unavailable. Does not delete the workflow itself; use delete_workflow for permanent removal.",
    {
      workflowId: z
        .string()
        .describe("The internal ID of the workflow to unlist"),
    },
    { title: "Unlist Workflow", readOnlyHint: false, destructiveHint: true },
    scoped("unlist_workflow", async (args) =>
      withToolLogging("unlist_workflow", undefined, async () => {
        const data = await callApi(
          internalApiBaseUrl,
          authHeader,
          `/api/mcp/workflows/${encodeURIComponent(args.workflowId)}/listing`,
          "DELETE"
        );
        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        };
      })
    )
  );

  // Curator tool 3: Edit listing metadata for a workflow
  server.tool(
    "update_workflow_listing",
    "Edit listing metadata for a workflow (description, tags, category, chain, schemas). Cannot change pricing while listed — unlist first, update price, then re-list.",
    {
      workflowId: z
        .string()
        .describe("The internal ID of the workflow to update"),
      category: z
        .string()
        .optional()
        .describe("Updated category (e.g. 'defi', 'monitoring')"),
      chain: z
        .string()
        .optional()
        .describe("Updated chain ID (e.g. '8453' for Base)"),
      inputSchema: z
        .record(z.string(), z.unknown())
        .optional()
        .describe("Updated JSON Schema for input parameters (full replace)"),
      outputMapping: z
        .record(z.string(), z.unknown())
        .optional()
        .describe("Updated output field mapping (full replace)"),
      workflowType: z
        .enum(["read", "write"])
        .optional()
        .describe("Updated workflow type"),
      priceUsdcPerCall: z
        .string()
        .optional()
        .describe("Updated price in USDC (only allowed while unlisted)"),
    },
    // inputSchema, outputMapping and price are full replaces on a listing
    // other agents are already calling.
    {
      title: "Update Workflow Listing",
      readOnlyHint: false,
      destructiveHint: true,
    },
    scoped("update_workflow_listing", async (args) =>
      withToolLogging("update_workflow_listing", undefined, async () => {
        const { workflowId, ...patch } = args;
        const data = await callApi(
          internalApiBaseUrl,
          authHeader,
          `/api/mcp/workflows/${encodeURIComponent(workflowId)}/listing`,
          "PATCH",
          patch
        );
        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        };
      })
    )
  );

  // validate_workflow: structural + listing-eligibility + Web3 validation pilot
  server.tool(
    "validate_workflow",
    [
      "Validate a workflow's structural and Web3-specific correctness before calling create_workflow or executing it.",
      "Fast tier (default): structural checks (empty nodes, edge references, trigger config, bare-@ literals), listing-eligibility checks (inputSchema present for listed workflows, outputMapping references real nodes), write-action consistency, plus Web3 cheap checks (chain ID in chains table, contract address format via ethers.isAddress). No RPC calls (it reads the chains table); <300ms p95.",
      "Fast tier also covers Event-trigger registration: the conditions under which the event tracker silently never registers the workflow, so it reports Enabled and never runs. Codes are prefixed `trigger-` and cover a missing network, a chain with no WebSocket endpoint configured, a missing contractAddress, eventName or contractABI, an ABI that is not JSON or not an array or carries no event fragments, an event fragment with no inputs array, an eventName the ABI does not declare, and a bare eventName that matches more than one overload.",
      'Fast tier also runs the Send as checks a save runs (code `invalid-send-mode`): an unknown sendMode, a mode the step or network does not offer, and for Send as Bundle (sendMode "bundle") or Bundle and public (sendMode "bundle-and-public") a step other than Write Contract, an organization where bundles are not turned on, a Safe connection, bundleBlocks, bundleTipIncreasePercent or sendAheadBlocks out of range, sendAheadBlocks + bundleBlocks above 5 when notBefore is set, a notBefore that is neither unix seconds nor an ISO 8601 date with a zone (13, 16 or 19 digits are refused as milliseconds, microseconds or nanoseconds; a template is read at run time), notBefore on a network without fixed slots, bundleBuilders names the network does not list, bundleFallback other than "stop" or "public" (no templates; Bundle and public accepts and ignores it), or a bundle step inside a For Each nested in another For Each; and notBefore, sendAheadBlocks or bundleFallback on any step whose sendMode is neither "bundle" nor "bundle-and-public". Unlike a save, bundle steps are checked even when unchanged since they were saved, as a run checks them (bundleBuilders only when the network lists none of its builders, since a run sends to the ones still listed), and so is a stray notBefore, sendAheadBlocks or bundleFallback; other steps saved before pass as a save lets them.',
      "Deep tier (deepCheck=true): in addition, runs best-effort ABI bytecode match via resolveAbi against every contract reference. Mismatches on abi-with-auto-fetch fields are emitted as WARNINGS, never errors, so proxy contracts (Aave V3, Uniswap V3, WETH) never produce false positives. Capped at 3s aggregate + 2s per-call + 5 concurrent RPC calls.",
      "Return shape: { ok: true, result: { valid: boolean, nodeCount: number, errors?: Array<{ code, message, parameterPath }>, warnings?: Array<{ code, message, parameterPath }> } }. The errors and warnings keys are OMITTED when empty (not present as []). Error codes are kebab-case stable identifiers; parameterPath is a dot-path like 'nodes[2].config.contractAddress'.",
    ].join(" "),
    {
      workflowId: z
        .string()
        .describe(
          "The workflow ID to validate. Must belong to the caller's org."
        ),
      deepCheck: z
        .boolean()
        .optional()
        .describe(
          "When true, also runs best-effort ABI bytecode matching via resolveAbi. Adds up to 3 seconds of latency. Mismatches emit warnings only (never errors). Default false."
        ),
    },
    { title: "Validate Workflow", readOnlyHint: true, destructiveHint: false },
    scoped("validate_workflow", async (args) =>
      withToolLogging("validate_workflow", undefined, async () => {
        const path = args.deepCheck
          ? `/api/workflows/${encodeURIComponent(args.workflowId)}/validate?deepCheck=true`
          : `/api/workflows/${encodeURIComponent(args.workflowId)}/validate`;
        const data = await callApi(internalApiBaseUrl, authHeader, path, "GET");
        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        };
      })
    )
  );

  // prepare_test_pin_data: per-node pin schemas for the future test_workflow tool
  // Phase 49 / TESTWF-05. Introspection only — never executes any step.
  server.tool(
    "prepare_test_pin_data",
    [
      "Return the JSON Schema each node in a workflow expects as pin data, so an agent can construct valid test inputs.",
      "Read-only introspection: does NOT execute any plugin step, does NOT write to the database, makes zero network calls beyond the workflow row fetch.",
      "Return shape: { ok: true, result: { nodes: Array<{ nodeId, nodeName, type, pinSchema: JSONSchema, required: boolean }> } }.",
      "Each node's pinSchema is a JSON Schema with type:object describing the fields its plugin action expects. On/off toggles and Solidity bool inputs are boolean (JSON true/false only, no strings or templates). Toggles carry default: what the step does when the field is unset, not the node's current value.",
      "`required` on each node is true when the action declares one or more required configFields.",
      "Use this to learn what pin data to supply before invoking the future test_workflow execution tool (on the roadmap — see specs/mcp-test-workflow.md).",
    ].join(" "),
    {
      workflowId: z
        .string()
        .describe(
          "The workflow ID to introspect. Must belong to the caller's org."
        ),
    },
    {
      title: "Prepare Test Pin Data",
      readOnlyHint: true,
      destructiveHint: false,
    },
    scoped("prepare_test_pin_data", async (args) =>
      withToolLogging("prepare_test_pin_data", undefined, async () => {
        const data = await callApi(
          internalApiBaseUrl,
          authHeader,
          `/api/workflows/${encodeURIComponent(args.workflowId)}/test-pins/prepare`,
          "GET"
        );
        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        };
      })
    )
  );

  // Curator tool 4: Read listing metadata for a workflow by slug
  server.tool(
    "get_workflow_listing",
    "Read full listing metadata for a workflow by its public slug. Public access; no auth required.",
    {
      slug: z
        .string()
        .describe("The workflow's public listing slug (e.g. 'my-defi-alert')"),
    },
    {
      title: "Get Workflow Listing",
      readOnlyHint: true,
      destructiveHint: false,
    },
    scoped("get_workflow_listing", async (args) =>
      withToolLogging("get_workflow_listing", undefined, async () => {
        const data = await callApi(
          internalApiBaseUrl,
          authHeader,
          `/api/mcp/workflows/${encodeURIComponent(args.slug)}/listing`,
          "GET"
        );
        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        };
      })
    )
  );
}
