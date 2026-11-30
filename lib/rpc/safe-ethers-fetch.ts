import "server-only";

import type { FetchGetUrlFunc, FetchRequest, GetUrlResponse } from "ethers";
import { safeFetch } from "@/lib/safe-fetch";
import {
  RPC_REDIRECT_MESSAGE,
  RpcRedirectError,
} from "./providers/transport-error";

// No RPC request runs longer than this, whatever its FetchRequest says (ethers' default is 300 s).
const MAX_RPC_REQUEST_MS = 60_000;

/** undici's network error for a 3xx under `redirect: "error"`. */
function isRedirectRefusal(error: unknown): boolean {
  const cause = (error as { cause?: unknown } | null)?.cause;
  return cause instanceof Error && cause.message === "unexpected redirect";
}

/**
 * ethers v6 `FetchGetUrlFunc` that proxies the underlying HTTP call through
 * `safeFetch`, so user-supplied RPC URLs go through the SSRF guard.
 *
 * ethers' default `getUrlFunc` uses Node's global fetch (or its own undici
 * dispatcher) and bypasses our denylist. Per-instance assignment via
 * `fetchRequest.getUrlFunc = safeEthersGetUrlWithin(ms)` is preferred over
 * `FetchRequest.registerGetUrl` (global) so this only redirects user-RPC
 * traffic — ethers internals like ENS resolution stay on the default path.
 * Redirects are never followed: a 3xx fails the call, so a refused connection
 * always means the one endpoint asked never took the request.
 * The socket is aborted after `socketMs`. Not ethers' `req.timeout`: that is also the
 * deadline of ethers' own 429 retries, which must stay short (see createProvider).
 */
export function safeEthersGetUrlWithin(socketMs: number): FetchGetUrlFunc {
  const capMs = Math.min(
    socketMs > 0 ? socketMs : MAX_RPC_REQUEST_MS,
    MAX_RPC_REQUEST_MS
  );
  return (req) => getUrl(req, capMs);
}

async function getUrl(
  req: FetchRequest,
  capMs: number
): Promise<GetUrlResponse> {
  // ethers' `req.body` is `null | Uint8Array`. The DOM `BodyInit` typing
  // accepts BufferSource but is too narrow for the parameterised
  // `Uint8Array<ArrayBufferLike>` ethers exposes — cast through BodyInit
  // to satisfy tsc without changing runtime behaviour (undici accepts it).
  const body = (req.body ?? undefined) as BodyInit | undefined;

  let response: Response;
  try {
    response = await safeFetch(req.url, {
      method: req.method,
      headers: req.headers,
      body,
      // A followed redirect would re-send the body (signed bytes included)
      // elsewhere; "manual" would let ethers follow it past the SSRF guard.
      redirect: "error",
      signal: AbortSignal.timeout(capMs),
      plugin: "rpc-evm",
    });
  } catch (error) {
    if (isRedirectRefusal(error)) {
      throw new RpcRedirectError(RPC_REDIRECT_MESSAGE, { cause: error });
    }
    throw error;
  }

  const buf = await response.arrayBuffer();
  const responseHeaders: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    responseHeaders[key] = value;
  });

  return {
    statusCode: response.status,
    statusMessage: response.statusText,
    headers: responseHeaders,
    body: buf.byteLength > 0 ? new Uint8Array(buf) : null,
  };
}
