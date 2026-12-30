import { noteServerDate } from "@/lib/server-clock";
import { tooLongMessage } from "./error-text";
import type { FailureKind } from "./parts";

/** From here on the reader is told, and not left waiting. */
const REQUEST_LIMIT_MS = 45_000;

type LoadResult<T> =
  | { status: "loaded"; data: T }
  /** `message`: the server's own words when it gave up on a slow request. */
  | { status: "failed"; kind: FailureKind; message: string | null }
  | { status: "gate"; gate: "AUTH_REQUIRED" | "ORG_REQUIRED" }
  | { status: "aborted" };

const NO_ORGANIZATION = new Set([
  "No active organization",
  "Organization not found",
]);

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

const failed = (
  kind: FailureKind,
  message: string | null = null
): { status: "failed"; kind: FailureKind; message: string | null } => ({
  status: "failed",
  kind,
  message,
});

async function readAnswer<T>(
  response: Response,
  sentAt: number,
  read: (body: unknown) => T | null
): Promise<LoadResult<T>> {
  if (response.ok) {
    noteServerDate(response.headers.get("date"), sentAt);
    const data = read(parse(await response.text()));
    return data === null ? failed("error") : { status: "loaded", data };
  }
  if (response.status === 401) {
    return { status: "gate", gate: "AUTH_REQUIRED" };
  }
  // 403 is not about the organization: the session has to be verified again,
  // which a reload of the page leads to.
  if (response.status === 403) {
    return failed("refused");
  }
  if (response.status === 400 || response.status === 404) {
    const body = parse(await response.text()) as { error?: string } | null;
    return NO_ORGANIZATION.has(body?.error ?? "")
      ? { status: "gate", gate: "ORG_REQUIRED" }
      : failed("error");
  }
  const message = await tooLongMessage(response);
  return message === null ? failed("error") : failed("timeout", message);
}

type LoadOptions = {
  signal: AbortSignal;
  /** The one the page shows; the session may already be in another. */
  organizationId: string | null;
};

/**
 * Loads one answer of the Analytics page and never throws. `read` returns null
 * for a body it cannot use. The limit covers the whole answer, so also one that
 * starts and then stops.
 */
export async function loadJson<T>(
  url: string,
  read: (body: unknown) => T | null,
  { signal, organizationId }: LoadOptions
): Promise<LoadResult<T>> {
  const limited = new AbortController();
  let isTooLate = false;
  const stop = (): void => limited.abort();
  const timer = setTimeout(() => {
    isTooLate = true;
    stop();
  }, REQUEST_LIMIT_MS);
  signal.addEventListener("abort", stop, { once: true });
  const sentAt = Date.now();
  try {
    const response = await fetch(url, {
      signal: limited.signal,
      headers: organizationId ? { "X-Organization-Id": organizationId } : {},
    });
    const result = await readAnswer(response, sentAt, read);
    return signal.aborted ? { status: "aborted" } : result;
  } catch {
    if (signal.aborted) {
      return { status: "aborted" };
    }
    return failed(isTooLate ? "timeout" : "offline");
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
  }
}
