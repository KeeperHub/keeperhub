import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createPublicClient } from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import type { EvmRpcClient } from "@/lib/rpc/engine/engine";
import { isOrgRpcError } from "@/lib/rpc/engine/org-rpc-error";
import { SecretUrl } from "@/lib/rpc/engine/secret-url";
import {
  RpcErrorType,
  type RpcTelemetrySink,
} from "@/lib/rpc/engine/telemetry/sink";
import {
  type RpcEndpoint,
  RpcEndpointRole,
  RpcOrigin,
  type RpcRoute,
  RpcRoutePosition,
  RpcTransport,
} from "@/lib/rpc/engine/types";
import { viemTransportsOf } from "@/lib/rpc/engine/viem";

const KEY = "s3cr3tkey0123456789abcdef";

function sink(): RpcTelemetrySink {
  return {
    attempt: vi.fn(),
    failure: vi.fn(),
    success: vi.fn(),
    latency: vi.fn(),
    errorType: vi.fn(),
    failover: vi.fn(),
    recovery: vi.fn(),
    bothFailed: vi.fn(),
    event: vi.fn(),
  };
}

function clientFor(url: string, origin: RpcOrigin): EvmRpcClient {
  const primary: RpcEndpoint = {
    origin,
    role: RpcEndpointRole.PRIMARY,
    transport: RpcTransport.HTTP,
    url: SecretUrl.parse(url),
    configId: null,
    configName: null,
  };
  return {
    route: { primary } as RpcRoute,
    manager: {} as EvmRpcClient["manager"],
    telemetry: sink(),
    activeEndpoint: () => primary,
  };
}

async function failingBlockNumber(client: EvmRpcClient): Promise<unknown> {
  const [transport] = viemTransportsOf(client);
  try {
    await createPublicClient({ transport }).getBlockNumber();
  } catch (error) {
    return error;
  }
  throw new Error("expected the call to fail");
}

describe("viemTransportsOf", () => {
  let server: Server;
  let url: string;

  beforeEach(async () => {
    vi.stubEnv("SAFE_FETCH_SHADOW", "true");
    server = createServer((_req, res) => {
      res.writeHead(403).end("forbidden");
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve)
    );
    const { port } = server.address() as AddressInfo;
    url = `http://127.0.0.1:${port}/v2/${KEY}`;
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await new Promise((resolve) => server.close(resolve));
  });

  it("keeps the URL out of an organization endpoint's error and marks it", async () => {
    const client = clientFor(url, RpcOrigin.ORG);
    const error = (await failingBlockNumber(client)) as Error;

    expect(JSON.stringify({ ...error, message: error.message })).not.toContain(
      KEY
    );
    expect(error.message).not.toContain(KEY);
    expect(error.stack ?? "").not.toContain(KEY);
    expect(isOrgRpcError(error)).toBe(true);
    expect(client.telemetry.attempt).toHaveBeenCalledWith(
      RpcRoutePosition.PRIMARY,
      "read"
    );
    expect(client.telemetry.failure).toHaveBeenCalled();
  });

  it("leaves a KeeperHub endpoint's error unmarked", async () => {
    const error = await failingBlockNumber(clientFor(url, RpcOrigin.PLATFORM));

    expect((error as Error).message).not.toContain(KEY);
    expect(isOrgRpcError(error)).toBe(false);
  });

  it("counts a move to the fallback while the route is on its primary", async () => {
    const client = clientFor(url, RpcOrigin.ORG);
    const fallback: RpcEndpoint = {
      ...client.route.primary,
      role: RpcEndpointRole.FALLBACK,
      url: SecretUrl.parse(url.replace("/v2/", "/v3/")),
    };
    const routed = { ...client, route: { ...client.route, fallback } };
    const [, onFallback] = viemTransportsOf(routed);

    await createPublicClient({ transport: onFallback })
      .getBlockNumber()
      .catch(() => undefined);

    expect(routed.telemetry.failover).toHaveBeenCalledTimes(1);
  });
});

describe("viemTransportsOf error types", () => {
  let server: Server;
  let url: string;
  let answer: { code: number; message: string; data?: string };

  beforeEach(async () => {
    vi.stubEnv("SAFE_FETCH_SHADOW", "true");
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk: Buffer) => {
        body += chunk.toString();
      });
      req.on("end", () => {
        const { id } = JSON.parse(body) as { id: number };
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ jsonrpc: "2.0", id, error: answer }));
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve)
    );
    const { port } = server.address() as AddressInfo;
    url = `http://127.0.0.1:${port}/v2/${KEY}`;
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await new Promise((resolve) => server.close(resolve));
  });

  async function errorTypeOfCall(): Promise<unknown> {
    const client = clientFor(url, RpcOrigin.ORG);
    const [transport] = viemTransportsOf(client);
    await createPublicClient({ transport })
      .call({ to: "0x0000000000000000000000000000000000000001", data: "0x" })
      .catch(() => undefined);
    expect(client.telemetry.failure).toHaveBeenCalled();
    return vi.mocked(client.telemetry.errorType).mock.calls.at(-1)?.[1];
  }

  it.each([
    { code: 3, message: "execution reverted", data: "0x08c379a0" },
    { code: -32_000, message: "execution reverted" },
  ])("reads a revert answer %j as a revert", async (error) => {
    answer = error;
    expect(await errorTypeOfCall()).toBe(RpcErrorType.REVERT);
  });

  it("reads any other JSON-RPC error as an endpoint error", async () => {
    answer = { code: -32_602, message: "invalid params" };
    expect(await errorTypeOfCall()).toBe(RpcErrorType.RPC_ERROR);
  });
});
