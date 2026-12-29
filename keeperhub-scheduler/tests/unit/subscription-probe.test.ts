import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type WebSocket, WebSocketServer } from "ws";
import {
  SubscriptionProbe,
  probeSubscription,
} from "../../block-dispatcher/subscription-probe.js";
import { metrics, registry } from "../../lib/metrics.js";
import type { ChainConfig } from "../../lib/types.js";

type Scenario = "healthy" | "silent" | "reject";

type MockServer = {
  url: string;
  received: string[];
  closed: Promise<void>;
  stop: () => Promise<void>;
};

async function startServer(scenario: Scenario): Promise<MockServer> {
  const server = new WebSocketServer({ port: 0 });
  await new Promise<void>((resolve) => server.on("listening", resolve));
  const received: string[] = [];
  let onClosed: () => void = () => undefined;
  const closed = new Promise<void>((resolve) => {
    onClosed = resolve;
  });
  server.on("connection", (socket: WebSocket) => {
    socket.on("close", onClosed);
    socket.on("message", (data) => {
      const message = JSON.parse(data.toString()) as {
        id: number;
        method: string;
      };
      received.push(message.method);
      if (message.method !== "eth_subscribe") {
        return;
      }
      if (scenario === "reject") {
        socket.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: message.id,
            error: { code: -1 },
          }),
        );
        return;
      }
      socket.send(
        JSON.stringify({ jsonrpc: "2.0", id: message.id, result: "0xsub" }),
      );
      if (scenario === "healthy") {
        for (let i = 0; i < 3; i++) {
          socket.send(
            JSON.stringify({
              jsonrpc: "2.0",
              method: "eth_subscription",
              params: { subscription: "0xsub", result: { number: "0x1" } },
            }),
          );
        }
      }
    });
  });
  const address = server.address() as { port: number };
  return {
    url: `ws://127.0.0.1:${address.port}`,
    received,
    closed,
    stop: () =>
      new Promise<void>((resolve) => {
        for (const client of server.clients) {
          client.terminate();
        }
        server.close(() => resolve());
      }),
  };
}

function chain(overrides: Partial<ChainConfig> = {}): ChainConfig {
  return {
    chainId: 1,
    name: "Probe Chain",
    defaultPrimaryWss: null,
    defaultFallbackWss: null,
    ...overrides,
  };
}

async function metricText(): Promise<string> {
  return await registry.metrics();
}

describe("probeSubscription", () => {
  const servers: MockServer[] = [];

  async function serve(scenario: Scenario): Promise<MockServer> {
    const server = await startServer(scenario);
    servers.push(server);
    return server;
  }

  afterEach(async () => {
    for (const server of servers.splice(0)) {
      await server.stop();
    }
  });

  it("succeeds after the required blocks, then unsubscribes and closes", async () => {
    const server = await serve("healthy");

    const result = await probeSubscription(server.url, {
      blocks: 2,
      timeoutMs: 5000,
    });

    expect(result).toEqual({ ok: true });
    await server.closed;
    expect(server.received).toEqual(["eth_subscribe", "eth_unsubscribe"]);
  });

  it("times out when no notification arrives and still closes", async () => {
    const server = await serve("silent");

    const result = await probeSubscription(server.url, {
      blocks: 2,
      timeoutMs: 200,
    });

    expect(result).toMatchObject({ ok: false, reason: "timeout" });
    await server.closed;
  });

  it("reports a rejected subscription", async () => {
    const server = await serve("reject");

    const result = await probeSubscription(server.url, {
      blocks: 2,
      timeoutMs: 5000,
    });

    expect(result).toMatchObject({ ok: false, reason: "subscribe_error" });
    await server.closed;
  });

  it("reports a connect failure", async () => {
    const server = await serve("healthy");
    const { url } = server;
    await server.stop();
    servers.splice(servers.indexOf(server), 1);

    const result = await probeSubscription(url, { blocks: 2, timeoutMs: 5000 });

    expect(result).toMatchObject({ ok: false, reason: "connect_error" });
  });
});

describe("SubscriptionProbe", () => {
  const servers: MockServer[] = [];
  let probe: SubscriptionProbe;

  async function serve(scenario: Scenario): Promise<MockServer> {
    const server = await startServer(scenario);
    servers.push(server);
    return server;
  }

  beforeEach(() => {
    metrics.resetForTests();
    vi.spyOn(console, "warn").mockImplementation((): void => undefined);
    probe = new SubscriptionProbe({ enabled: true, blocks: 2, timeoutMs: 300 });
  });

  afterEach(async () => {
    await probe.stop();
    for (const server of servers.splice(0)) {
      await server.stop();
    }
    vi.restoreAllMocks();
  });

  it("records up and last success for a healthy provider", async () => {
    const primary = await serve("healthy");
    probe.update([chain({ defaultPrimaryWss: primary.url })], new Set());

    await probe.runOnce();

    const text = await metricText();
    expect(text).toContain(
      'keeperhub_block_dispatcher_ws_probe_up{chain="Probe Chain",provider="primary"} 1',
    );
    expect(text).toContain(
      "keeperhub_block_dispatcher_ws_probe_last_success_timestamp_seconds{",
    );
  });

  it("records a failure with its reason for a silent fallback", async () => {
    const primary = await serve("healthy");
    const fallback = await serve("silent");
    probe.update(
      [
        chain({
          defaultPrimaryWss: primary.url,
          defaultFallbackWss: fallback.url,
        }),
      ],
      new Set(),
    );

    await probe.runOnce();

    const text = await metricText();
    expect(text).toContain(
      'keeperhub_block_dispatcher_ws_probe_up{chain="Probe Chain",provider="fallback"} 0',
    );
    expect(text).toContain(
      'keeperhub_block_dispatcher_ws_probe_failures_total{chain="Probe Chain",provider="fallback",reason="timeout"} 1',
    );
  });

  it("skips chains that have an active monitor", async () => {
    const primary = await serve("healthy");
    probe.update([chain({ defaultPrimaryWss: primary.url })], new Set([1]));

    await probe.runOnce();

    expect(primary.received).toEqual([]);
    expect(await metricText()).not.toContain("ws_probe_up{");
  });

  it("removes the series once the chain becomes monitored", async () => {
    const primary = await serve("silent");
    const networks = [chain({ defaultPrimaryWss: primary.url })];
    probe.update(networks, new Set());
    await probe.runOnce();
    expect(await metricText()).toContain("ws_probe_up{");
    expect(await metricText()).toContain("ws_probe_failures_total{");

    probe.update(networks, new Set([1]));

    const text = await metricText();
    expect(text).not.toContain("ws_probe_up{");
    expect(text).not.toContain("ws_probe_failures_total{");
  });

  it("removes the series once the chain leaves the list", async () => {
    const primary = await serve("healthy");
    probe.update([chain({ defaultPrimaryWss: primary.url })], new Set());
    await probe.runOnce();

    probe.update([], new Set());

    expect(await metricText()).not.toContain("ws_probe_up{");
  });

  it("does nothing when disabled", async () => {
    const primary = await serve("healthy");
    const disabled = new SubscriptionProbe({ enabled: false });
    disabled.start();
    disabled.update([chain({ defaultPrimaryWss: primary.url })], new Set());

    await disabled.stop();

    expect(primary.received).toEqual([]);
  });
});
