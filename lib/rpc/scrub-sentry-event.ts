// Outbound Sentry event scrub (server, edge and browser configs). The SDK's
// `dataCollection` option turns off cookies and bodies and filters query
// strings, but never filters `event.request.headers`: on error events the
// field-name rule below is what redacts credential headers.

import {
  credentialKind,
  keepsValue,
  opensObjects,
  redactQueryString,
  redactSecretText,
  redactUrl,
} from "@/lib/utils/secret-text";

const REDACTED = "[REDACTED]";
// One oversized string cannot stall the hook or the scans below.
const MAX_STRING = 64 * 1024;
// Scanned past the cap, so a secret across it is redacted before the cut.
const CUT_WINDOW = 8 * 1024;
const CUT_DELIMITER_RE = /[\s"'`&,;()[\]{}<>]/;
const TRUNCATED = "...[TRUNCATED]";
const MAX_DEPTH = 32;
// Every visited value spends one step.
const WALK_BUDGET = 50_000;

// URL parts with no host: the path keeps a provider key (Alchemy /v2/<key>).
const URL_PART_NAMES = new Set(["url.path", "http.target"]);
const QUERY_NAMES = new Set([
  "query_string",
  "url.query",
  "http.query",
  "url.fragment",
  "http.fragment",
]);
// Source lines of a stack frame are bundle code, not runtime values.
const SOURCE_LINE_NAMES = new Set([
  "context_line",
  "pre_context",
  "post_context",
]);
// Never sent; can hold SDK internals.
const SKIPPED_EVENT_KEYS = new Set(["sdkProcessingMetadata"]);
// Scanned in this order after the rest, so a budget cut drops breadcrumbs
// and spans before the error.
const EVENT_KEY_ORDER = [
  "message",
  "logentry",
  "exception",
  "transaction",
  "request",
  "user",
  "tags",
  "contexts",
  "extra",
  "threads",
  "breadcrumbs",
  "spans",
];

type Walk = { budget: number; seen: WeakSet<object>; frames: WeakSet<object> };

// The text up to the last delimiter, so no token is split at the end.
function cutAtDelimiter(text: string): string {
  for (let i = text.length - 1; i >= 0; i -= 1) {
    if (CUT_DELIMITER_RE.test(text.charAt(i))) {
      return text.slice(0, i + 1);
    }
  }
  return "";
}

function redactString(name: string | undefined, text: string): string {
  if (name === undefined) {
    return redactSecretText(text);
  }
  if (!keepsValue(credentialKind(name), text)) {
    return REDACTED;
  }
  const lower = name.toLowerCase();
  if (QUERY_NAMES.has(lower)) {
    return redactSecretText(redactQueryString(text));
  }
  if (URL_PART_NAMES.has(lower)) {
    return redactSecretText(redactUrl(text));
  }
  return redactSecretText(text);
}

function scrubString(name: string | undefined, text: string): string {
  if (text.length <= MAX_STRING) {
    return redactString(name, text);
  }
  // Redact with context past the cap, then cut.
  const scanned = cutAtDelimiter(text.slice(0, MAX_STRING + CUT_WINDOW));
  return `${redactString(name, scanned).slice(0, MAX_STRING)}${TRUNCATED}`;
}

function child(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

// Frames of exception and thread stack traces: the only places whose source
// lines are skipped.
function stackFrames(event: Record<string, unknown>): WeakSet<object> {
  const frames = new WeakSet<object>();
  for (const part of ["exception", "threads"]) {
    const values = child(event[part], "values");
    for (const value of Array.isArray(values) ? values : []) {
      const list = child(child(value, "stacktrace"), "frames");
      for (const frame of Array.isArray(list) ? list : []) {
        if (typeof frame === "object" && frame !== null) {
          frames.add(frame);
        }
      }
    }
  }
  return frames;
}

function scrubValue(
  name: string | undefined,
  value: unknown,
  depth: number,
  walk: Walk
): unknown {
  walk.budget -= 1;
  if (typeof value === "string") {
    return scrubString(name, value);
  }
  if (typeof value === "number" || typeof value === "bigint") {
    const kind = name === undefined ? "none" : credentialKind(name);
    return keepsValue(kind, String(value)) ? value : REDACTED;
  }
  if (typeof value === "object" && value !== null) {
    // "privateKey: { 0: 12, ... }", "auth: { user, pass }": the whole value.
    if (
      depth >= MAX_DEPTH ||
      (name !== undefined && !opensObjects(name, value))
    ) {
      return REDACTED;
    }
    scrubContainer(name, value, depth + 1, walk);
  }
  return value;
}

// In place. When the budget runs out, the fields not reached are dropped.
function scrubContainer(
  name: string | undefined,
  container: object,
  depth: number,
  walk: Walk
): void {
  if (walk.seen.has(container)) {
    return;
  }
  walk.seen.add(container);
  if (Array.isArray(container)) {
    // A scalar in an array is under the array's name.
    for (let i = 0; i < container.length; i += 1) {
      if (walk.budget <= 0) {
        container.length = i;
        return;
      }
      container[i] = scrubValue(name, container[i], depth, walk);
    }
    return;
  }
  const record = container as Record<string, unknown>;
  const keys = Object.keys(record);
  const frame = walk.frames.has(record);
  for (const [i, key] of keys.entries()) {
    if (walk.budget <= 0) {
      for (const dropped of keys.slice(i)) {
        Reflect.deleteProperty(record, dropped);
      }
      return;
    }
    if (frame && SOURCE_LINE_NAMES.has(key)) {
      walk.budget -= 1;
    } else {
      record[key] = scrubValue(key, record[key], depth, walk);
    }
  }
}

/**
 * Scrub an outbound Sentry event in place, from `beforeSend` and
 * `beforeSendTransaction` on the server, edge and browser. Every structured
 * part (extra, contexts and trace data, request headers, tags, user,
 * breadcrumb and span data, frame variables) gets the field-name rule of
 * `credentialKind`, and every string gets `redactSecretText`. The request
 * body is dropped. Request headers on error events rely on that rule alone:
 * the SDK does not filter them. Returns false when the event could not be scrubbed, and
 * the caller drops it.
 */
export function scrubSentryEvent(event: object): boolean {
  const record = event as Record<string, unknown>;
  try {
    const walk: Walk = {
      budget: WALK_BUDGET,
      seen: new WeakSet(),
      frames: stackFrames(record),
    };
    const request = record.request as Record<string, unknown> | undefined;
    // @sentry/nextjs 10.78 reads incoming bodies whatever dataCollection.httpBodies says.
    if (typeof request === "object" && request !== null) {
      Reflect.deleteProperty(request, "data");
    }
    const keys = Object.keys(record)
      .filter((key) => !SKIPPED_EVENT_KEYS.has(key))
      .sort((a, b) => EVENT_KEY_ORDER.indexOf(a) - EVENT_KEY_ORDER.indexOf(b));
    for (const key of keys) {
      const value = record[key];
      if (typeof value === "object" && value !== null && walk.budget <= 0) {
        Reflect.deleteProperty(record, key);
      } else {
        record[key] = scrubValue(key, value, 0, walk);
      }
    }
    return true;
  } catch {
    return false;
  }
}
