// Outbound Sentry event scrub (server, edge and browser configs). Cookies,
// headers, query parameters and bodies are filtered at collection time by the
// SDK's `dataCollection` option; this pass covers what the SDK does not.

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
// Stack frame source lines are bundle code, not runtime values.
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

type Walk = { budget: number; seen: WeakSet<object> };

function scrubString(name: string | undefined, text: string): string {
  const capped =
    text.length > MAX_STRING
      ? `${text.slice(0, MAX_STRING)}${TRUNCATED}`
      : text;
  if (name === undefined) {
    return redactSecretText(capped);
  }
  if (!keepsValue(credentialKind(name), capped)) {
    return REDACTED;
  }
  const lower = name.toLowerCase();
  if (SOURCE_LINE_NAMES.has(lower)) {
    return capped;
  }
  if (QUERY_NAMES.has(lower)) {
    return redactSecretText(redactQueryString(capped));
  }
  if (URL_PART_NAMES.has(lower)) {
    return redactSecretText(redactUrl(capped));
  }
  return redactSecretText(capped);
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
    if (depth >= MAX_DEPTH || (name !== undefined && !opensObjects(name))) {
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
  for (const [i, key] of keys.entries()) {
    if (walk.budget <= 0) {
      for (const dropped of keys.slice(i)) {
        Reflect.deleteProperty(record, dropped);
      }
      return;
    }
    record[key] = scrubValue(key, record[key], depth, walk);
  }
}

/**
 * Scrub an outbound Sentry event in place, from `beforeSend` and
 * `beforeSendTransaction` on the server, edge and browser. Every structured
 * part (extra, contexts and trace data, request headers, tags, user,
 * breadcrumb and span data, frame variables) gets the field-name rule of
 * `credentialKind`, and every string gets `redactSecretText`. The request
 * body is dropped. Returns false when the event could not be scrubbed, and
 * the caller drops it.
 */
export function scrubSentryEvent(event: object): boolean {
  const walk: Walk = { budget: WALK_BUDGET, seen: new WeakSet() };
  const record = event as Record<string, unknown>;
  try {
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
