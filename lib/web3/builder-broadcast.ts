import "server-only";
import { logWarn } from "@/lib/logging";
import { neverReached } from "@/lib/rpc/connection-refusal";
import type { BuilderRpcUrls } from "@/lib/rpc/rpc-config";
import { safeFetch } from "@/lib/safe-fetch";
import { scrubBuilderError } from "@/lib/web3/bundles/client";
import { readCappedBody } from "@/lib/web3/capped-body";
import {
  classifyRpcError,
  isRateLimited,
  parseJsonRpcAnswer,
} from "@/lib/web3/json-rpc-answer";

const BUILDER_BROADCAST_TIMEOUT_MS = 2000;
const MAX_RESPONSE_BYTES = 64 * 1024;
const HTTP_REQUEST_TIMEOUT = 408;

const JSON_RPC_VERSION = "2.0";
const SEND_RAW_TRANSACTION = "eth_sendRawTransaction";
const SAFE_FETCH_LABEL = "builder-broadcast";

export type BuilderBroadcastResult = {
  name: string;
  // true: it answered with our hash (or already had it); false: it turned the
  // transaction down or was never reached; null: no clear answer.
  accepted: boolean | null;
  error?: string;
};

// Fixed text for a request that failed on our side: never a host, IP or URL.
function connectionError(error: unknown): string {
  const reason = neverReached(error);
  if (reason === "refused") {
    return "connection refused";
  }
  if (reason === "unreachable") {
    return "host not reachable";
  }
  const name = (error as { name?: unknown } | null)?.name;
  return name === "TimeoutError" || name === "AbortError"
    ? "no answer in time"
    : "connection failed";
}

function normalizeHash(value: string): string {
  const trimmed = value.trim().toLowerCase();
  return trimmed.startsWith("0x") ? trimmed : `0x${trimmed}`;
}

async function sendToBuilder(
  name: string,
  url: string,
  signedHex: string,
  expectedHash: string
): Promise<BuilderBroadcastResult> {
  let response: Response;
  try {
    response = await safeFetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: JSON_RPC_VERSION,
        id: 1,
        method: SEND_RAW_TRANSACTION,
        params: [signedHex],
      }),
      signal: AbortSignal.timeout(BUILDER_BROADCAST_TIMEOUT_MS),
      // Never re-send the signed bytes to wherever a redirect points.
      redirect: "manual",
      plugin: SAFE_FETCH_LABEL,
    });
  } catch (error) {
    // No redirect is followed, so a host never reached never got the bytes.
    return {
      name,
      accepted: neverReached(error) ? false : null,
      error: connectionError(error),
    };
  }
  const status = response.status;
  // A throttled request may not prove the transaction was turned down.
  if (isRateLimited(status)) {
    await response.body?.cancel().catch(() => undefined);
    return { name, accepted: null, error: "rate limited" };
  }
  if (
    (status >= 300 && status < 400) ||
    status >= 500 ||
    status === HTTP_REQUEST_TIMEOUT
  ) {
    // It read the request, signed bytes included: no clear answer.
    await response.body?.cancel().catch(() => undefined);
    return {
      name,
      accepted: null,
      error: status < 400 ? "redirect not followed" : `HTTP ${status}`,
    };
  }
  const body = await readCappedBody(response, MAX_RESPONSE_BYTES);
  const answer = body === undefined ? undefined : parseJsonRpcAnswer(body);
  if (typeof answer?.result === "string") {
    // Anything but our hash (a tracking id, say) proves nothing either way.
    return normalizeHash(answer.result) === normalizeHash(expectedHash)
      ? { name, accepted: true }
      : { name, accepted: null, error: "answered with another hash" };
  }
  if (answer?.error) {
    // A rate limit most likely comes before the builder takes the transaction, but proves nothing: unclear.
    if (isRateLimited(status, answer.error)) {
      return { name, accepted: null, error: "rate limited" };
    }
    const delivery = classifyRpcError(answer.error);
    if (delivery === "accepted") {
      return { name, accepted: true };
    }
    const message =
      typeof answer.error.message === "string"
        ? answer.error.message
        : `HTTP ${status}`;
    return {
      name,
      accepted: delivery === "refused" ? false : null,
      error: scrubBuilderError(message) || `HTTP ${status}`,
    };
  }
  // A 4xx with no JSON-RPC error may come from a CDN, WAF or moved host that
  // read the whole POST, signed bytes included: it may have sent.
  return {
    name,
    accepted: null,
    error: status >= 400 ? `HTTP ${status}` : "unreadable answer",
  };
}

// Best-effort parallel send: failures are reported by label, never thrown.
export async function broadcastToBuilders(
  signedHex: string,
  expectedHash: string,
  builders: BuilderRpcUrls
): Promise<BuilderBroadcastResult[]> {
  const results = await Promise.all(
    Object.entries(builders).map(([name, url]) =>
      sendToBuilder(name, url, signedHex, expectedHash).catch(
        (error: unknown): BuilderBroadcastResult => ({
          name,
          accepted: null,
          error: connectionError(error),
        })
      )
    )
  );
  for (const result of results) {
    if (result.accepted !== true) {
      logWarn(`[BuilderBroadcast] ${result.name} did not accept transaction`, {
        builder: result.name,
        error: result.error ?? "",
      });
    }
  }
  return results;
}
