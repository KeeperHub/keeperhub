/**
 * Subscription Probe
 *
 * Chains without an active ChainMonitor have no subscription proving that
 * new-block pushes work. On an interval, each such chain gets a short-lived
 * eth_subscribe("newHeads") per configured provider URL, one socket at a
 * time. Chains with a monitor are skipped: the monitor is the proof.
 */

import { WebSocket } from "ws";
import {
  WS_PROBE_BLOCKS,
  WS_PROBE_ENABLED,
  WS_PROBE_INTERVAL_MS,
  WS_PROBE_TIMEOUT_MS,
} from "../lib/config.js";
import { WsProbeFailure, WsProbeProvider, metrics } from "../lib/metrics.js";
import type { ChainConfig } from "../lib/types.js";
import { decodeWsFrame } from "./chain-monitor.js";

const SUBSCRIBE_ID = 1;
const UNSUBSCRIBE_ID = 2;
const FORCE_CLOSE_MS = 1000;
const MAX_DETAIL_LENGTH = 60;

export type ProbeResult =
  | { ok: true }
  | { ok: false; reason: WsProbeFailure; detail: string };

type ProbeOptions = {
  blocks: number;
  timeoutMs: number;
  signal?: AbortSignal;
};

type ProbeTarget = {
  chain: string;
  provider: WsProbeProvider;
  url: string;
};

// Error text is reduced to a code or short tag: provider URLs carry credentials.
function describeError(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string") {
    return code;
  }
  const message = error instanceof Error ? error.message : String(error);
  return message.split("\n")[0].slice(0, MAX_DETAIL_LENGTH);
}

function parseFrame(data: unknown): Record<string, unknown> | null {
  const text = decodeWsFrame(data);
  if (text === null) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function closeSocket(ws: WebSocket, subscriptionId: string | null): void {
  ws.removeAllListeners("message");
  ws.on("error", () => undefined);
  if (ws.readyState === WebSocket.OPEN) {
    if (subscriptionId !== null) {
      ws.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id: UNSUBSCRIBE_ID,
          method: "eth_unsubscribe",
          params: [subscriptionId],
        }),
      );
    }
    ws.close();
    setTimeout(() => ws.terminate(), FORCE_CLOSE_MS).unref();
  } else {
    ws.terminate();
  }
}

/** Subscribes to newHeads on one URL and waits for the required blocks. */
export function probeSubscription(
  url: string,
  options: ProbeOptions,
): Promise<ProbeResult> {
  return new Promise<ProbeResult>((resolve) => {
    const ws = new WebSocket(url, { handshakeTimeout: options.timeoutMs });
    let subscriptionId: string | null = null;
    let received = 0;
    let settled = false;

    const settle = (result: ProbeResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      closeSocket(ws, subscriptionId);
      resolve(result);
    };
    const fail = (reason: WsProbeFailure, detail: string): void =>
      settle({ ok: false, reason, detail });
    const onAbort = (): void => fail(WsProbeFailure.TIMEOUT, "aborted");
    const timer = setTimeout(
      () => fail(WsProbeFailure.TIMEOUT, `no ${options.blocks} block(s)`),
      options.timeoutMs,
    );

    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.signal?.aborted) {
      onAbort();
      return;
    }

    ws.on("open", () => {
      ws.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id: SUBSCRIBE_ID,
          method: "eth_subscribe",
          params: ["newHeads"],
        }),
      );
    });
    ws.on("error", (error: Error) =>
      fail(WsProbeFailure.CONNECT_ERROR, describeError(error)),
    );
    ws.on("close", () =>
      fail(WsProbeFailure.CONNECT_ERROR, "closed by server"),
    );
    ws.on("message", (data: unknown) => {
      const frame = parseFrame(data);
      if (frame === null) {
        return;
      }
      if (frame.id === SUBSCRIBE_ID) {
        if (frame.error !== undefined || typeof frame.result !== "string") {
          fail(WsProbeFailure.SUBSCRIBE_ERROR, "subscription rejected");
          return;
        }
        subscriptionId = frame.result;
        return;
      }
      const params = frame.params as { subscription?: unknown } | undefined;
      if (
        frame.method === "eth_subscription" &&
        params?.subscription === subscriptionId
      ) {
        received += 1;
        if (received >= options.blocks) {
          settle({ ok: true });
        }
      }
    });
  });
}

function targetsFor(chain: ChainConfig): ProbeTarget[] {
  const targets: ProbeTarget[] = [];
  if (chain.defaultPrimaryWss) {
    targets.push({
      chain: chain.name,
      provider: WsProbeProvider.PRIMARY,
      url: chain.defaultPrimaryWss,
    });
  }
  if (chain.defaultFallbackWss) {
    targets.push({
      chain: chain.name,
      provider: WsProbeProvider.FALLBACK,
      url: chain.defaultFallbackWss,
    });
  }
  return targets;
}

export class SubscriptionProbe {
  private readonly enabled: boolean;
  private readonly intervalMs: number;
  private readonly blocks: number;
  private readonly timeoutMs: number;
  private chains: ChainConfig[] = [];
  private readonly probedNames = new Set<string>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private abort: AbortController | null = null;
  private running: Promise<void> | null = null;

  constructor(
    options: {
      enabled?: boolean;
      intervalMs?: number;
      blocks?: number;
      timeoutMs?: number;
    } = {},
  ) {
    this.enabled = options.enabled ?? WS_PROBE_ENABLED;
    this.intervalMs = options.intervalMs ?? WS_PROBE_INTERVAL_MS;
    this.blocks = options.blocks ?? WS_PROBE_BLOCKS;
    this.timeoutMs = options.timeoutMs ?? WS_PROBE_TIMEOUT_MS;
  }

  start(): void {
    if (!this.enabled || this.timer) {
      return;
    }
    this.abort = new AbortController();
    this.timer = setInterval(() => {
      this.runOnce().catch((error: unknown) => {
        console.error(
          "[SubscriptionProbe] Probe cycle failed:",
          error instanceof Error ? error.message : error,
        );
      });
    }, this.intervalMs);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.abort?.abort();
    this.abort = null;
    await this.running?.catch(() => undefined);
    this.forgetAll();
  }

  /** Called after each reconcile with the known EVM chains and those that have a monitor. */
  update(
    networks: readonly ChainConfig[],
    monitoredChainIds: ReadonlySet<number>,
  ): void {
    this.chains = networks.filter(
      (chain) => !monitoredChainIds.has(chain.chainId),
    );
    const current = new Set(this.chains.map((chain) => chain.name));
    for (const name of this.probedNames) {
      if (!current.has(name)) {
        metrics.forgetWsProbe(name);
        this.probedNames.delete(name);
      }
    }
  }

  /** Probes every unmonitored chain once, one socket at a time. */
  runOnce(): Promise<void> {
    if (this.running) {
      return this.running;
    }
    const run = this.probeAll().finally(() => {
      this.running = null;
    });
    this.running = run;
    return run;
  }

  private async probeAll(): Promise<void> {
    const signal = this.abort?.signal;
    for (const chain of [...this.chains]) {
      for (const target of targetsFor(chain)) {
        if (signal?.aborted) {
          return;
        }
        await this.probeTarget(target, chain.chainId, signal);
      }
    }
  }

  private async probeTarget(
    target: ProbeTarget,
    chainId: number,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const result = await probeSubscription(target.url, {
      blocks: this.blocks,
      timeoutMs: this.timeoutMs,
      signal,
    });
    if (signal?.aborted || !this.isStillUnmonitored(chainId)) {
      return;
    }
    this.probedNames.add(target.chain);
    if (result.ok) {
      metrics.recordWsProbeSuccess(target.chain, target.provider);
      return;
    }
    metrics.recordWsProbeFailure(target.chain, target.provider, result.reason);
    console.warn(
      `[SubscriptionProbe] ${target.chain} ${target.provider} probe failed: ${result.reason} (${result.detail})`,
    );
  }

  private isStillUnmonitored(chainId: number): boolean {
    return this.chains.some((chain) => chain.chainId === chainId);
  }

  private forgetAll(): void {
    for (const name of this.probedNames) {
      metrics.forgetWsProbe(name);
    }
    this.probedNames.clear();
    this.chains = [];
  }
}
