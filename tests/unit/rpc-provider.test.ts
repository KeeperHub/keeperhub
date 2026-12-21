import { inspect } from "node:util";
import { captureException } from "@sentry/nextjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// `lib/rpc/providers` now transitively imports `lib/safe-fetch` via
// `lib/rpc/safe-ethers-fetch`, which declares `import "server-only"` and
// would otherwise throw under vitest.
vi.mock("server-only", () => ({}));
// The socket limit each provider's getUrlFunc was built with.
const socketLimits = vi.hoisted((): number[] => []);
vi.mock("@/lib/rpc/safe-ethers-fetch", () => ({
  safeEthersGetUrlWithin: (socketMs: number) => {
    socketLimits.push(socketMs);
    return () => Promise.reject(new Error("not used"));
  },
}));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
const recordErrorMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/metrics", () => ({
  getMetricsCollector: () => ({
    incrementCounter: vi.fn(),
    recordLatency: vi.fn(),
    recordError: recordErrorMock,
    setGauge: vi.fn(),
  }),
}));

import { MetricNames } from "@/lib/metrics/types";
import {
  clearRpcProviderManagerCache,
  consoleMetricsCollector,
  createRpcProviderManager,
  getAllFailoverStates,
  lastEndpointErrorOf,
  noopMetricsCollector,
  type RpcMetricsCollector,
  RpcProviderManager,
  RpcRelayTransportError,
} from "@/lib/rpc/providers";
import { getErrorMessage } from "@/lib/utils";

const providerOptions = vi.hoisted((): unknown[] => []);
const providerRequests = vi.hoisted((): { timeout: number }[] => []);

// Mock ethers
vi.mock("ethers", () => {
  const _mockProvider = {
    getBalance: vi.fn(),
    getBlock: vi.fn(),
    call: vi.fn(),
  };

  // Create a proper mock class for FetchRequest
  class MockFetchRequest {
    url: string;
    timeout = 5000;
    constructor(url: string) {
      this.url = url;
    }
  }

  // Create a proper mock class for JsonRpcProvider
  class MockJsonRpcProvider {
    getBalance = vi.fn();
    getBlock = vi.fn();
    call = vi.fn();
    constructor(
      request: { timeout: number },
      _network: unknown,
      options: unknown
    ) {
      providerOptions.push(options);
      providerRequests.push(request);
    }
  }

  return {
    ethers: {
      JsonRpcProvider: MockJsonRpcProvider,
      FetchRequest: MockFetchRequest,
      Network: { from: (_chainId: number) => ({}) },
    },
    isError: (error: unknown, code: string): boolean =>
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error as { code: string }).code === code,
  };
});

// ---------------------------------------------------------------------------
// Helpers for 429 / Retry-After tests
// ---------------------------------------------------------------------------

function makeEthersError(
  code: string,
  message: string
): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

function makeServerError(
  statusCode: number,
  headers: Record<string, string> = {}
): Error & {
  code: string;
  response: { statusCode: number; getHeader: (key: string) => string };
} {
  const err = new Error(`server responded with ${statusCode}`) as Error & {
    code: string;
    response: { statusCode: number; getHeader: (key: string) => string };
  };
  err.code = "SERVER_ERROR";
  err.response = {
    statusCode,
    getHeader(key: string): string {
      return headers[key.toLowerCase()] ?? "";
    },
  };
  return err;
}

describe("RpcProviderManager", () => {
  let metricsCollector: RpcMetricsCollector;

  beforeEach(() => {
    vi.clearAllMocks();
    clearRpcProviderManagerCache();

    metricsCollector = {
      recordPrimaryAttempt: vi.fn(),
      recordPrimaryFailure: vi.fn(),
      recordFallbackAttempt: vi.fn(),
      recordFallbackFailure: vi.fn(),
      recordFailoverEvent: vi.fn(),
      recordRecoveryEvent: vi.fn(),
      recordBothFailed: vi.fn(),
      recordSuccess: vi.fn(),
      recordLatency: vi.fn(),
      recordErrorType: vi.fn(),
    };
  });

  afterEach(() => {
    clearRpcProviderManagerCache();
  });

  describe("constructor", () => {
    it("should create manager with default config values", () => {
      const manager = new RpcProviderManager({
        config: {
          primaryRpcUrl: "https://primary.example.com",
        },
      });

      expect(manager.getChainName()).toBe("unknown");
      expect(manager.isCurrentlyUsingFallback()).toBe(false);
      expect(manager.getCurrentProviderType()).toBe("primary");
    });

    it("should create manager with custom config values", () => {
      const manager = new RpcProviderManager({
        config: {
          primaryRpcUrl: "https://primary.example.com",
          fallbackRpcUrl: "https://fallback.example.com",
          maxRetries: 5,
          timeoutMs: 60_000,
          chainName: "Ethereum",
        },
        metricsCollector,
      });

      expect(manager.getChainName()).toBe("Ethereum");
    });

    it("polls for new blocks every second so receipts are seen sooner", () => {
      providerOptions.length = 0;
      const manager = new RpcProviderManager({
        config: {
          primaryRpcUrl: "https://primary.example.com",
          fallbackRpcUrl: "https://fallback.example.com",
        },
      });

      manager.getProvider();
      manager.getFallbackProvider();

      expect(providerOptions).toHaveLength(2);
      for (const options of providerOptions) {
        expect(options).toMatchObject({ pollingInterval: 1000 });
      }
    });
  });

  describe("request timeout", () => {
    it("keeps ethers' 429 deadline at 5 s, apart from the socket limit", () => {
      providerRequests.length = 0;
      const manager = new RpcProviderManager({
        config: {
          primaryRpcUrl: "https://primary.example.com",
          fallbackRpcUrl: "https://fallback.example.com",
          timeoutMs: 12_345,
        },
      });
      manager.getProvider();
      manager.getFallbackProvider();
      // ethers' timeout is its 429 retry deadline; the socket limit is the manager's, in getUrlFunc.
      expect(providerRequests.map((request) => request.timeout)).toEqual([
        5000, 5000,
      ]);
      // A 6 s answer is not cut at ethers' 5 s: the socket lives as long as the manager waits.
      expect(socketLimits.slice(-2)).toEqual([12_345, 12_345]);
    });
  });

  describe("getMetrics", () => {
    it("should return initial metrics with zero values", () => {
      const manager = new RpcProviderManager({
        config: {
          primaryRpcUrl: "https://primary.example.com",
        },
      });

      const metrics = manager.getMetrics();

      expect(metrics).toEqual({
        primaryAttempts: 0,
        primaryFailures: 0,
        fallbackAttempts: 0,
        fallbackFailures: 0,
        totalRequests: 0,
        lastFailoverTime: null,
      });
    });
  });

  describe("executeWithFailover", () => {
    it("should execute operation successfully on primary", async () => {
      const manager = new RpcProviderManager({
        config: {
          primaryRpcUrl: "https://primary.example.com",
          chainName: "Ethereum",
        },
        metricsCollector,
      });

      const mockOperation = vi.fn().mockResolvedValue("success");

      const result = await manager.executeWithFailover(mockOperation);

      expect(result).toBe("success");
      expect(mockOperation).toHaveBeenCalledTimes(1);
      expect(metricsCollector.recordPrimaryAttempt).toHaveBeenCalledWith(
        "Ethereum",
        "read"
      );
      expect(manager.getMetrics().totalRequests).toBe(1);
      expect(manager.getMetrics().primaryAttempts).toBe(1);
    });

    it("should retry on primary failure before failing over", async () => {
      const manager = new RpcProviderManager({
        config: {
          primaryRpcUrl: "https://primary.example.com",
          fallbackRpcUrl: "https://fallback.example.com",
          maxRetries: 2,
          timeoutMs: 100,
          chainName: "Ethereum",
        },
        metricsCollector,
      });

      const mockOperation = vi
        .fn()
        .mockRejectedValueOnce(new Error("Primary failed"))
        .mockResolvedValue("success on retry");

      const result = await manager.executeWithFailover(mockOperation);

      expect(result).toBe("success on retry");
      expect(mockOperation).toHaveBeenCalledTimes(2);
      expect(metricsCollector.recordPrimaryAttempt).toHaveBeenCalledTimes(2);
      expect(metricsCollector.recordPrimaryFailure).toHaveBeenCalledTimes(1);
    });

    it("should failover to fallback when primary exhausts retries", async () => {
      const manager = new RpcProviderManager({
        config: {
          primaryRpcUrl: "https://primary.example.com",
          fallbackRpcUrl: "https://fallback.example.com",
          maxRetries: 2,
          timeoutMs: 100,
          chainName: "Ethereum",
        },
        metricsCollector,
      });

      const mockOperation = vi
        .fn()
        .mockRejectedValueOnce(new Error("Primary failed 1"))
        .mockRejectedValueOnce(new Error("Primary failed 2"))
        .mockResolvedValue("fallback success");

      const result = await manager.executeWithFailover(mockOperation);

      expect(result).toBe("fallback success");
      expect(manager.isCurrentlyUsingFallback()).toBe(true);
      expect(metricsCollector.recordFailoverEvent).toHaveBeenCalledWith(
        "Ethereum"
      );
    });

    it("should throw error when both primary and fallback fail", async () => {
      const manager = new RpcProviderManager({
        config: {
          primaryRpcUrl: "https://primary.example.com",
          fallbackRpcUrl: "https://fallback.example.com",
          maxRetries: 1,
          timeoutMs: 100,
          chainName: "Ethereum",
        },
        metricsCollector,
      });

      const mockOperation = vi.fn().mockRejectedValue(new Error("All failed"));

      await expect(manager.executeWithFailover(mockOperation)).rejects.toThrow(
        "RPC failed on both endpoints"
      );
    });

    it("reports an exhausted failover as a system error, not a user warning", async () => {
      const manager = new RpcProviderManager({
        config: {
          primaryRpcUrl: "https://primary.example.com",
          fallbackRpcUrl: "https://fallback.example.com",
          maxRetries: 1,
          timeoutMs: 100,
          chainName: "Ethereum",
        },
        metricsCollector,
      });

      await expect(
        manager.executeWithFailover(
          vi.fn().mockRejectedValue(new Error("down"))
        )
      ).rejects.toThrow("RPC failed on both endpoints");

      expect(recordErrorMock).toHaveBeenCalledTimes(1);
      expect(recordErrorMock).toHaveBeenCalledWith(
        MetricNames.NETWORK_RPC_ERRORS,
        expect.anything(),
        expect.objectContaining({
          error_type: "system",
          event: "RPC_BOTH_ENDPOINTS_FAILED",
          chain: "Ethereum",
        })
      );
      expect(captureException).toHaveBeenCalledTimes(1);
      const [reported, context] = vi.mocked(captureException).mock.calls[0];
      expect(reported).toBeInstanceOf(Error);
      expect(context).toEqual(
        expect.objectContaining({
          tags: expect.objectContaining({ error_category: "network_rpc" }),
          extra: expect.objectContaining({
            event: "RPC_BOTH_ENDPOINTS_FAILED",
          }),
        })
      );
      expect(context).not.toHaveProperty("level");
    });

    it("keeps the last endpoint error on the failover error, scrubbed, and off its message and JSON", async () => {
      const manager = new RpcProviderManager({
        config: {
          primaryRpcUrl: "https://primary.example.com",
          fallbackRpcUrl: "https://fallback.example.com",
          maxRetries: 1,
          timeoutMs: 100,
          chainName: "Ethereum",
        },
        metricsCollector,
      });
      // Like an ethers error: its message and request carry the endpoint key.
      const endpoint = "https://fallback.example.com/ethereum/endpoint-key";
      const last = Object.assign(
        new Error(`fallback down (info={ "requestUrl": "${endpoint}" })`, {
          cause: new Error(`socket closed for ${endpoint}`),
        }),
        { name: "FetchError", code: "SERVER_ERROR", request: { url: endpoint } }
      );
      const operation = vi
        .fn()
        .mockRejectedValueOnce(new Error("primary down"))
        .mockRejectedValueOnce(last);
      const thrown = await manager
        .executeWithFailover(operation)
        .catch((error: unknown) => error);

      const kept = lastEndpointErrorOf(thrown);
      expect(kept).toMatchObject({ name: "FetchError", code: "SERVER_ERROR" });
      expect(kept?.message).toContain("fallback down");
      expect(kept?.cause).toBeInstanceOf(Error);
      expect((thrown as Error).cause).toBeUndefined();
      expect(getErrorMessage(thrown)).toBe((thrown as Error).message);
      expect(JSON.stringify(thrown)).not.toContain("fallback down");
      // Test runners print every property, hidden ones too.
      expect(inspect(thrown, { showHidden: true, depth: 10 })).not.toContain(
        "endpoint-key"
      );
    });

    it("reports both endpoints behind the chain as lag (a warning), not an outage", async () => {
      const manager = new RpcProviderManager({
        config: {
          primaryRpcUrl: "https://primary.example.com",
          fallbackRpcUrl: "https://fallback.example.com",
          maxRetries: 1,
          timeoutMs: 100,
          chainName: "Ethereum",
        },
        metricsCollector,
      });
      const behind = () =>
        Object.assign(new Error("not at the trigger block"), {
          rpcLagging: true,
        });
      await expect(
        manager.executeWithFailover(
          vi
            .fn()
            .mockRejectedValueOnce(behind())
            .mockRejectedValueOnce(behind())
        )
      ).rejects.toThrow("RPC failed on both endpoints");
      expect(metricsCollector.recordBothFailed).not.toHaveBeenCalled();
      expect(recordErrorMock).not.toHaveBeenCalled();
      expect(captureException).toHaveBeenCalledTimes(1);
      expect(vi.mocked(captureException).mock.calls[0][1]).toEqual(
        expect.objectContaining({
          level: "warning",
          extra: expect.objectContaining({
            event: "RPC_BOTH_ENDPOINTS_LAGGING",
          }),
        })
      );
    });

    it("records a failover that served the call as a warning, not an error", async () => {
      const manager = new RpcProviderManager({
        config: {
          primaryRpcUrl: "https://primary.example.com",
          fallbackRpcUrl: "https://fallback.example.com",
          maxRetries: 1,
          timeoutMs: 100,
          chainName: "Ethereum",
        },
        metricsCollector,
      });

      const operation = vi
        .fn()
        .mockRejectedValueOnce(new Error("Primary failed"))
        .mockResolvedValue("fallback success");

      await expect(manager.executeWithFailover(operation)).resolves.toBe(
        "fallback success"
      );

      expect(recordErrorMock).not.toHaveBeenCalled();
      expect(captureException).toHaveBeenCalledTimes(1);
      expect(vi.mocked(captureException).mock.calls[0][1]).toEqual(
        expect.objectContaining({
          level: "warning",
          tags: expect.objectContaining({ error_category: "network_rpc" }),
          extra: expect.objectContaining({ event: "RPC_FAILOVER_ACTIVATED" }),
        })
      );
    });

    it("escalates from a warning to a system error when the sticky fallback and primary both fail", async () => {
      const manager = new RpcProviderManager({
        config: {
          primaryRpcUrl: "https://primary.example.com",
          fallbackRpcUrl: "https://fallback.example.com",
          maxRetries: 1,
          timeoutMs: 100,
          chainName: "Ethereum",
        },
        metricsCollector,
      });

      const enterFailover = vi
        .fn()
        .mockRejectedValueOnce(new Error("Primary failed"))
        .mockResolvedValue("fallback ok");
      await manager.executeWithFailover(enterFailover);
      expect(manager.isCurrentlyUsingFallback()).toBe(true);
      vi.mocked(captureException).mockClear();
      recordErrorMock.mockClear();

      await expect(
        manager.executeWithFailover(
          vi.fn().mockRejectedValue(new Error("down"))
        )
      ).rejects.toThrow("RPC failed on both endpoints");

      const contexts = vi
        .mocked(captureException)
        .mock.calls.map(([, context]) => context);
      expect(contexts).toHaveLength(2);
      expect(contexts[0]).toEqual(
        expect.objectContaining({
          level: "warning",
          extra: expect.objectContaining({ event: "RPC_FALLBACK_FAILED" }),
        })
      );
      expect(contexts[1]).toEqual(
        expect.objectContaining({
          extra: expect.objectContaining({
            event: "RPC_BOTH_ENDPOINTS_FAILED",
          }),
        })
      );
      expect(contexts[1]).not.toHaveProperty("level");
      expect(recordErrorMock).toHaveBeenCalledTimes(1);
      expect(recordErrorMock).toHaveBeenCalledWith(
        MetricNames.NETWORK_RPC_ERRORS,
        expect.anything(),
        expect.objectContaining({ error_type: "system" })
      );
    });

    it("masks keyed RPC URLs that provider errors inline into the thrown message", async () => {
      const manager = new RpcProviderManager({
        config: {
          primaryRpcUrl: "https://primary.example.com",
          fallbackRpcUrl: "https://fallback.example.com",
          maxRetries: 1,
          timeoutMs: 100,
          chainName: "Ethereum",
        },
        metricsCollector,
      });

      // Ethers v6 SERVER_ERROR shape: info.requestUrl (keyed URL) is inlined
      // into Error.message.
      const fakeDrpcKey = "FAKE_TEST_KEY_DO_NOT_USE_AAAAAAAAAAAAAAAAAAAA";
      const mockOperation = vi
        .fn()
        .mockRejectedValue(
          new Error(
            `server response 400 Bad Request (request={ }, response={ }, error=null, info={ "requestUrl": "https://lb.drpc.live/ethereum/${fakeDrpcKey}" }, code=SERVER_ERROR, version=6.16.0)`
          )
        );

      await expect(
        manager.executeWithFailover(mockOperation)
      ).rejects.toSatisfy((error: unknown) => {
        const message = (error as Error).message;
        expect(message).toContain("RPC failed on both endpoints");
        expect(message).not.toContain(fakeDrpcKey);
        // Provider identity must not reach users: the whole URL goes,
        // host included.
        expect(message).not.toContain("lb.drpc.live");
        expect(message).toContain("[REDACTED-URL]");
        return true;
      });
    });

    it("should throw error when primary fails and no fallback configured", async () => {
      const manager = new RpcProviderManager({
        config: {
          primaryRpcUrl: "https://primary.example.com",
          maxRetries: 1,
          timeoutMs: 100,
          chainName: "Ethereum",
        },
        metricsCollector,
      });

      const mockOperation = vi
        .fn()
        .mockRejectedValue(new Error("Primary failed"));

      await expect(manager.executeWithFailover(mockOperation)).rejects.toThrow(
        "RPC failed on primary endpoint"
      );
    });

    it("keeps trying the relay first after one call fell back (strict: false)", async () => {
      const manager = new RpcProviderManager({
        config: {
          primaryRpcUrl: "https://rpc.flashbots.example.com",
          fallbackRpcUrl: "https://public.example.com",
          maxRetries: 1,
          timeoutMs: 100,
          chainName: "Ethereum",
          primaryIsPrivateRelay: true,
        },
        metricsCollector,
      });
      const seen: unknown[] = [];
      const operation = vi.fn((provider: unknown) => {
        seen.push(provider);
        // The relay refuses the first call (a method it does not allow).
        return seen.length === 1
          ? Promise.reject(makeServerError(403))
          : Promise.resolve("ok");
      });

      await manager.executeWithFailover(operation);
      await manager.executeWithFailover(operation);

      expect(seen[1]).not.toBe(seen[0]);
      expect(seen[2]).toBe(seen[0]);
      expect(manager.isCurrentlyUsingFallback()).toBe(false);
    });

    it("never retries a revert on the relay elsewhere", async () => {
      const manager = new RpcProviderManager({
        config: {
          primaryRpcUrl: "https://rpc.flashbots.example.com",
          fallbackRpcUrl: "https://public.example.com",
          maxRetries: 3,
          timeoutMs: 100,
          chainName: "Ethereum",
          primaryIsPrivateRelay: true,
        },
        metricsCollector,
      });
      const operation = vi
        .fn()
        .mockRejectedValue(makeEthersError("CALL_EXCEPTION", "reverted"));

      await expect(manager.executeWithFailover(operation)).rejects.toThrow(
        "reverted"
      );
      expect(operation).toHaveBeenCalledTimes(1);
    });

    it("refuses a relay that serves another chain, checked once", async () => {
      const manager = new RpcProviderManager({
        config: {
          primaryRpcUrl: "https://rpc.flashbots.example.com",
          chainId: 11_155_111,
          chainName: "Sepolia",
          primaryIsPrivateRelay: true,
        },
        metricsCollector,
      });
      const send = vi.fn().mockResolvedValue("0x1");
      (
        manager as unknown as { getPrimaryProvider: () => unknown }
      ).getPrimaryProvider = () => ({ send });

      vi.mocked(captureException).mockClear();
      await expect(manager.assertPrivateRelayChain()).rejects.toThrow(
        'the private relay for Sepolia is misconfigured (it serves chain 1, not 11155111). Set Send as to Normal transaction (sendMode: "transaction") only if a public send is acceptable.'
      );
      // Our misconfiguration: alerted as a system error, the step fails as USER.
      expect(captureException).toHaveBeenCalledWith(
        expect.objectContaining({ name: "PrivateRelayUnavailableError" }),
        expect.objectContaining({
          tags: expect.objectContaining({ error_category: "configuration" }),
        })
      );
      // Refused on every run, alerted once per relay and chain.
      await expect(manager.assertPrivateRelayChain()).rejects.toThrow(
        "misconfigured"
      );
      expect(captureException).toHaveBeenCalledTimes(1);
      send.mockResolvedValue("0xaa36a7");
      await manager.assertPrivateRelayChain();
      await manager.assertPrivateRelayChain();
      expect(send).toHaveBeenCalledTimes(3);

      // A later manager for the same relay and chain does not ask again.
      const next = new RpcProviderManager({
        config: {
          primaryRpcUrl: "https://rpc.flashbots.example.com",
          chainId: 11_155_111,
          chainName: "Sepolia",
          primaryIsPrivateRelay: true,
        },
        metricsCollector,
      });
      (
        next as unknown as { getPrimaryProvider: () => unknown }
      ).getPrimaryProvider = () => ({ send });
      await next.assertPrivateRelayChain();
      expect(send).toHaveBeenCalledTimes(3);
    });

    it("skips the chain check when the relay takes the connection and never answers", async () => {
      vi.useFakeTimers();
      try {
        const manager = new RpcProviderManager({
          config: {
            primaryRpcUrl: "https://hung-relay.example.com",
            chainId: 11_155_111,
            chainName: "Sepolia",
            primaryIsPrivateRelay: true,
          },
          metricsCollector,
        });
        const send = vi.fn(() => new Promise<never>(() => undefined));
        (
          manager as unknown as { getPrimaryProvider: () => unknown }
        ).getPrimaryProvider = () => ({ send });
        let done = false;
        const check = manager.assertPrivateRelayChain().then(() => {
          done = true;
        });
        await vi.advanceTimersByTimeAsync(4999);
        expect(done).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        await check;
        expect(done).toBe(true);
        expect(send).toHaveBeenCalledWith("eth_chainId", []);
      } finally {
        vi.useRealTimers();
      }
    });

    it("attributes a private-mempool relay timeout to the relay, not the platform", async () => {
      const manager = new RpcProviderManager({
        config: {
          primaryRpcUrl: "https://rpc.flashbots.example.com",
          maxRetries: 1,
          timeoutMs: 100,
          chainName: "Sepolia",
          primaryIsPrivateRelay: true,
        },
        metricsCollector,
      });

      const mockOperation = vi
        .fn()
        .mockRejectedValue(makeEthersError("TIMEOUT", "timeout"));

      await expect(
        manager.executeWithFailover(mockOperation)
      ).rejects.toSatisfy((error: unknown) => {
        expect(error).toBeInstanceOf(RpcRelayTransportError);
        expect((error as RpcRelayTransportError).errorClass).toBe("external");
        expect((error as Error).message).toContain(
          "RPC failed on primary endpoint"
        );
        return true;
      });
    });

    it("leaves a relay failure unattributed when it answered rather than timed out", async () => {
      const manager = new RpcProviderManager({
        config: {
          primaryRpcUrl: "https://rpc.flashbots.example.com",
          maxRetries: 1,
          timeoutMs: 100,
          chainName: "Sepolia",
          primaryIsPrivateRelay: true,
        },
        metricsCollector,
      });

      // Every node answers this identically, so it says nothing about the relay.
      const mockOperation = vi.fn().mockRejectedValue(makeServerError(400));

      await expect(
        manager.executeWithFailover(mockOperation)
      ).rejects.toSatisfy((error: unknown) => {
        expect(error).not.toBeInstanceOf(RpcRelayTransportError);
        return true;
      });
    });

    it("keeps a timeout on our own endpoint unattributed", async () => {
      const manager = new RpcProviderManager({
        config: {
          primaryRpcUrl: "https://primary.example.com",
          maxRetries: 1,
          timeoutMs: 100,
          chainName: "Ethereum",
        },
        metricsCollector,
      });

      const mockOperation = vi
        .fn()
        .mockRejectedValue(makeEthersError("TIMEOUT", "timeout"));

      await expect(
        manager.executeWithFailover(mockOperation)
      ).rejects.toSatisfy((error: unknown) => {
        expect(error).not.toBeInstanceOf(RpcRelayTransportError);
        return true;
      });
    });

    it("keeps the failure ours when our fallback went down alongside the relay", async () => {
      const manager = new RpcProviderManager({
        config: {
          primaryRpcUrl: "https://rpc.flashbots.example.com",
          fallbackRpcUrl: "https://primary.example.com",
          maxRetries: 1,
          timeoutMs: 100,
          chainName: "Sepolia",
          primaryIsPrivateRelay: true,
        },
        metricsCollector,
      });

      const mockOperation = vi
        .fn()
        .mockRejectedValue(makeEthersError("TIMEOUT", "timeout"));

      await expect(
        manager.executeWithFailover(mockOperation)
      ).rejects.toSatisfy((error: unknown) => {
        expect(error).not.toBeInstanceOf(RpcRelayTransportError);
        expect((error as Error).message).toContain(
          "RPC failed on both endpoints"
        );
        return true;
      });
    });

    it("should call failover state change callback on failover", async () => {
      const onFailoverStateChange = vi.fn();

      const manager = new RpcProviderManager({
        config: {
          primaryRpcUrl: "https://primary.example.com",
          fallbackRpcUrl: "https://fallback.example.com",
          maxRetries: 1,
          timeoutMs: 100,
          chainName: "Ethereum",
        },
        onFailoverStateChange,
      });

      const mockOperation = vi
        .fn()
        .mockRejectedValueOnce(new Error("Primary failed"))
        .mockResolvedValue("fallback success");

      await manager.executeWithFailover(mockOperation);

      expect(onFailoverStateChange).toHaveBeenCalledWith(
        "Ethereum",
        true,
        "failover"
      );
    });

    it("should recover to primary when fallback fails and primary comes back online", async () => {
      const onFailoverStateChange = vi.fn();

      const manager = new RpcProviderManager({
        config: {
          primaryRpcUrl: "https://primary.example.com",
          fallbackRpcUrl: "https://fallback.example.com",
          maxRetries: 1,
          timeoutMs: 100,
          chainName: "Ethereum",
        },
        onFailoverStateChange,
      });

      // First call - primary fails, fallback succeeds -> enters failover state
      const failOperation = vi
        .fn()
        .mockRejectedValueOnce(new Error("Primary failed"))
        .mockResolvedValue("fallback success");

      await manager.executeWithFailover(failOperation);
      expect(manager.isCurrentlyUsingFallback()).toBe(true);

      // Second call - fallback fails, primary recovers -> exits failover state
      // Note: When in failover state, it tries fallback first. If fallback fails,
      // it tries primary, and if primary succeeds, it recovers.
      const recoverOperation = vi
        .fn()
        .mockRejectedValueOnce(new Error("Fallback failed"))
        .mockResolvedValue("primary recovered");

      await manager.executeWithFailover(recoverOperation);
      expect(manager.isCurrentlyUsingFallback()).toBe(false);
      expect(onFailoverStateChange).toHaveBeenCalledWith(
        "Ethereum",
        false,
        "recovery"
      );
    });

    it("should throw without redundant fallback retry when both fail in sticky fallback state", async () => {
      const manager = new RpcProviderManager({
        config: {
          primaryRpcUrl: "https://primary.example.com",
          fallbackRpcUrl: "https://fallback.example.com",
          maxRetries: 1,
          timeoutMs: 100,
          chainName: "Ethereum",
        },
        metricsCollector,
      });

      // First call: primary fails, fallback succeeds -> sticky fallback
      const firstOp = vi
        .fn()
        .mockRejectedValueOnce(new Error("Primary failed"))
        .mockResolvedValue("fallback ok");
      await manager.executeWithFailover(firstOp);
      expect(manager.isCurrentlyUsingFallback()).toBe(true);

      vi.mocked(metricsCollector.recordFallbackAttempt).mockClear();
      vi.mocked(metricsCollector.recordPrimaryAttempt).mockClear();

      // Second call: both fail. Fallback should be tried once, primary once.
      // No redundant third attempt on fallback.
      const secondOp = vi.fn().mockRejectedValue(new Error("down"));

      await expect(manager.executeWithFailover(secondOp)).rejects.toThrow(
        "RPC failed on both endpoints"
      );

      // Fallback attempted once, primary attempted once -- no double fallback
      expect(metricsCollector.recordFallbackAttempt).toHaveBeenCalledTimes(1);
      expect(metricsCollector.recordPrimaryAttempt).toHaveBeenCalledTimes(1);
    });

    describe("Retry-After handling on 429", () => {
      it("should respect Retry-After header within cap and retry", async () => {
        const manager = new RpcProviderManager({
          config: {
            primaryRpcUrl: "https://primary.example.com",
            maxRetries: 3,
            timeoutMs: 100,
            chainName: "Ethereum",
          },
          metricsCollector,
        });

        let callCount = 0;
        const result = await manager.executeWithFailover(() => {
          callCount++;
          if (callCount === 1) {
            throw makeServerError(429, { "retry-after": "1" });
          }
          return Promise.resolve("ok");
        });

        expect(result).toBe("ok");
        expect(callCount).toBe(2);
      });

      it("should bail immediately on 429 without Retry-After header", async () => {
        const manager = new RpcProviderManager({
          config: {
            primaryRpcUrl: "https://primary.example.com",
            fallbackRpcUrl: "https://fallback.example.com",
            maxRetries: 3,
            timeoutMs: 100,
            chainName: "Ethereum",
          },
          metricsCollector,
        });

        let totalCalls = 0;
        const result = await manager.executeWithFailover(() => {
          totalCalls++;
          if (totalCalls === 1) {
            throw makeServerError(429);
          }
          return Promise.resolve("fallback-ok");
        });

        expect(result).toBe("fallback-ok");
        // Primary called once (bailed on 429), fallback called once (success)
        expect(totalCalls).toBe(2);
        expect(metricsCollector.recordPrimaryFailure).toHaveBeenCalledTimes(1);
      });

      it("should bail immediately on 429 with Retry-After exceeding cap", async () => {
        const manager = new RpcProviderManager({
          config: {
            primaryRpcUrl: "https://primary.example.com",
            fallbackRpcUrl: "https://fallback.example.com",
            maxRetries: 3,
            timeoutMs: 100,
            chainName: "Ethereum",
          },
          metricsCollector,
        });

        let totalCalls = 0;
        const result = await manager.executeWithFailover(() => {
          totalCalls++;
          if (totalCalls === 1) {
            throw makeServerError(429, { "retry-after": "60" });
          }
          return Promise.resolve("fallback-ok");
        });

        expect(result).toBe("fallback-ok");
        expect(totalCalls).toBe(2);
        expect(metricsCollector.recordPrimaryFailure).toHaveBeenCalledTimes(1);
      });

      it("should throw when both providers return 429 without Retry-After", async () => {
        const manager = new RpcProviderManager({
          config: {
            primaryRpcUrl: "https://primary.example.com",
            fallbackRpcUrl: "https://fallback.example.com",
            maxRetries: 3,
            timeoutMs: 100,
            chainName: "Ethereum",
          },
          metricsCollector,
        });

        await expect(
          manager.executeWithFailover(() => {
            throw makeServerError(429);
          })
        ).rejects.toThrow("RPC failed on both endpoints");
      });

      it("should use exponential backoff for non-429 errors", async () => {
        const manager = new RpcProviderManager({
          config: {
            primaryRpcUrl: "https://primary.example.com",
            maxRetries: 2,
            timeoutMs: 100,
            chainName: "Ethereum",
          },
          metricsCollector,
        });

        let callCount = 0;
        const result = await manager.executeWithFailover(() => {
          callCount++;
          if (callCount === 1) {
            throw new Error("connection reset");
          }
          return Promise.resolve("ok");
        });

        expect(result).toBe("ok");
        expect(callCount).toBe(2);
        expect(metricsCollector.recordPrimaryAttempt).toHaveBeenCalledTimes(2);
      });
    });

    describe("non-retryable error handling", () => {
      it("should throw immediately on CALL_EXCEPTION without retrying or failing over", async () => {
        const manager = new RpcProviderManager({
          config: {
            primaryRpcUrl: "https://primary.example.com",
            fallbackRpcUrl: "https://fallback.example.com",
            maxRetries: 3,
            timeoutMs: 100,
            chainName: "Ethereum",
          },
          metricsCollector,
        });

        await expect(
          manager.executeWithFailover(() => {
            throw makeEthersError("CALL_EXCEPTION", "execution reverted");
          })
        ).rejects.toThrow("execution reverted");

        // Called once on primary, no retries, no fallback attempt
        expect(metricsCollector.recordPrimaryAttempt).toHaveBeenCalledTimes(1);
        expect(metricsCollector.recordPrimaryFailure).toHaveBeenCalledTimes(1);
        expect(metricsCollector.recordFallbackAttempt).not.toHaveBeenCalled();
        expect(metricsCollector.recordErrorType).toHaveBeenCalledWith(
          expect.anything(),
          expect.anything(),
          "revert",
          "read"
        );
      });

      it("should throw immediately on INVALID_ARGUMENT", async () => {
        const manager = new RpcProviderManager({
          config: {
            primaryRpcUrl: "https://primary.example.com",
            fallbackRpcUrl: "https://fallback.example.com",
            maxRetries: 3,
            timeoutMs: 100,
            chainName: "Ethereum",
          },
          metricsCollector,
        });

        await expect(
          manager.executeWithFailover(() => {
            throw makeEthersError("INVALID_ARGUMENT", "invalid address");
          })
        ).rejects.toThrow("invalid address");

        expect(metricsCollector.recordPrimaryAttempt).toHaveBeenCalledTimes(1);
        expect(metricsCollector.recordFallbackAttempt).not.toHaveBeenCalled();
      });

      it("should throw immediately on NUMERIC_FAULT", async () => {
        const manager = new RpcProviderManager({
          config: {
            primaryRpcUrl: "https://primary.example.com",
            fallbackRpcUrl: "https://fallback.example.com",
            maxRetries: 3,
            timeoutMs: 100,
            chainName: "Ethereum",
          },
          metricsCollector,
        });

        await expect(
          manager.executeWithFailover(() => {
            throw makeEthersError("NUMERIC_FAULT", "overflow");
          })
        ).rejects.toThrow("overflow");

        expect(metricsCollector.recordPrimaryAttempt).toHaveBeenCalledTimes(1);
        expect(metricsCollector.recordFallbackAttempt).not.toHaveBeenCalled();
      });

      it("should retry BAD_DATA with 'missing response for request' message", async () => {
        const manager = new RpcProviderManager({
          config: {
            primaryRpcUrl: "https://primary.example.com",
            fallbackRpcUrl: "https://fallback.example.com",
            maxRetries: 3,
            timeoutMs: 100,
            chainName: "Ethereum",
          },
          metricsCollector,
        });

        let callCount = 0;
        const result = await manager.executeWithFailover(() => {
          callCount++;
          if (callCount === 1) {
            throw makeEthersError(
              "BAD_DATA",
              "missing response for request (value=[...], info={ payload: { id: 7, method: 'eth_blockNumber' } })"
            );
          }
          return Promise.resolve("ok");
        });

        expect(result).toBe("ok");
        expect(callCount).toBe(2);
        expect(metricsCollector.recordPrimaryAttempt).toHaveBeenCalledTimes(2);
        expect(metricsCollector.recordFallbackAttempt).not.toHaveBeenCalled();
      });

      it("should throw immediately on BAD_DATA with non-batch error message", async () => {
        const manager = new RpcProviderManager({
          config: {
            primaryRpcUrl: "https://primary.example.com",
            fallbackRpcUrl: "https://fallback.example.com",
            maxRetries: 3,
            timeoutMs: 100,
            chainName: "Ethereum",
          },
          metricsCollector,
        });

        await expect(
          manager.executeWithFailover(() => {
            throw makeEthersError("BAD_DATA", "could not decode result data");
          })
        ).rejects.toThrow("could not decode result data");

        expect(metricsCollector.recordPrimaryAttempt).toHaveBeenCalledTimes(1);
        expect(metricsCollector.recordFallbackAttempt).not.toHaveBeenCalled();
      });

      it("should still retry transient SERVER_ERROR (non-429)", async () => {
        const manager = new RpcProviderManager({
          config: {
            primaryRpcUrl: "https://primary.example.com",
            maxRetries: 2,
            timeoutMs: 100,
            chainName: "Ethereum",
          },
          metricsCollector,
        });

        let callCount = 0;
        const result = await manager.executeWithFailover(() => {
          callCount++;
          if (callCount === 1) {
            throw makeServerError(503);
          }
          return Promise.resolve("ok");
        });

        expect(result).toBe("ok");
        expect(callCount).toBe(2);
        expect(metricsCollector.recordPrimaryAttempt).toHaveBeenCalledTimes(2);
      });
    });
  });

  describe("executeOnActive", () => {
    function twoEndpointManager(): RpcProviderManager {
      return new RpcProviderManager({
        config: {
          primaryRpcUrl: "https://primary.example.com",
          fallbackRpcUrl: "https://fallback.example.com",
          maxRetries: 3,
          timeoutMs: 100,
          chainName: "Ethereum",
        },
        metricsCollector,
      });
    }

    it("tries the serving endpoint once and never fails over", async () => {
      const manager = twoEndpointManager();
      const operation = vi.fn().mockRejectedValue(new Error("unsupported"));

      await expect(manager.executeOnActive(operation)).rejects.toThrow();

      expect(operation).toHaveBeenCalledTimes(1);
      expect(metricsCollector.recordPrimaryAttempt).toHaveBeenCalledTimes(1);
      expect(metricsCollector.recordFallbackAttempt).not.toHaveBeenCalled();
      expect(metricsCollector.recordFailoverEvent).not.toHaveBeenCalled();
      expect(manager.isCurrentlyUsingFallback()).toBe(false);
    });

    it("runs on the fallback while the route is on it", async () => {
      const manager = twoEndpointManager();
      let calls = 0;
      await manager.executeWithFailover(() => {
        calls += 1;
        return calls <= 3
          ? Promise.reject(new Error("primary down"))
          : Promise.resolve("ok");
      });
      expect(manager.isCurrentlyUsingFallback()).toBe(true);
      vi.mocked(metricsCollector.recordFallbackAttempt).mockClear();

      const result = await manager.executeOnActive(() =>
        Promise.resolve("traced")
      );

      expect(result).toBe("traced");
      expect(metricsCollector.recordFallbackAttempt).toHaveBeenCalledTimes(1);
      expect(manager.isCurrentlyUsingFallback()).toBe(true);
    });
  });

  describe("setFailoverStateChangeCallback", () => {
    it("should update the callback", async () => {
      const manager = new RpcProviderManager({
        config: {
          primaryRpcUrl: "https://primary.example.com",
          fallbackRpcUrl: "https://fallback.example.com",
          maxRetries: 1,
          timeoutMs: 100,
          chainName: "Ethereum",
        },
      });

      const newCallback = vi.fn();
      manager.setFailoverStateChangeCallback(newCallback);

      const mockOperation = vi
        .fn()
        .mockRejectedValueOnce(new Error("Primary failed"))
        .mockResolvedValue("fallback success");

      await manager.executeWithFailover(mockOperation);

      expect(newCallback).toHaveBeenCalledWith("Ethereum", true, "failover");
    });
  });
});

describe("createRpcProviderManager", () => {
  beforeEach(() => {
    clearRpcProviderManagerCache();
  });

  afterEach(() => {
    clearRpcProviderManagerCache();
  });

  it("should create a new manager", () => {
    const manager = createRpcProviderManager({
      primaryRpcUrl: "https://primary.example.com",
      chainName: "Ethereum",
    });

    expect(manager).toBeInstanceOf(RpcProviderManager);
    expect(manager.getChainName()).toBe("Ethereum");
  });

  it("should cache managers by URL combination", () => {
    const manager1 = createRpcProviderManager({
      primaryRpcUrl: "https://primary.example.com",
      chainName: "Ethereum",
    });

    const manager2 = createRpcProviderManager({
      primaryRpcUrl: "https://primary.example.com",
      chainName: "Ethereum",
    });

    expect(manager1).toBe(manager2);
  });

  it("should create different managers for different URLs", () => {
    const manager1 = createRpcProviderManager({
      primaryRpcUrl: "https://primary1.example.com",
      chainName: "Ethereum",
    });

    const manager2 = createRpcProviderManager({
      primaryRpcUrl: "https://primary2.example.com",
      chainName: "Ethereum",
    });

    expect(manager1).not.toBe(manager2);
  });

  it("should update callback on cached manager", () => {
    const callback1 = vi.fn();
    const callback2 = vi.fn();

    createRpcProviderManager({
      primaryRpcUrl: "https://primary.example.com",
      chainName: "Ethereum",
      onFailoverStateChange: callback1,
    });

    const manager = createRpcProviderManager({
      primaryRpcUrl: "https://primary.example.com",
      chainName: "Ethereum",
      onFailoverStateChange: callback2,
    });

    // The callback should be updated to callback2
    expect(manager).toBeDefined();
  });
});

describe("getAllFailoverStates", () => {
  beforeEach(() => {
    clearRpcProviderManagerCache();
  });

  afterEach(() => {
    clearRpcProviderManagerCache();
  });

  it("should return empty map when no managers exist", () => {
    const states = getAllFailoverStates();
    expect(states.size).toBe(0);
  });

  it("should return states for all cached managers", () => {
    createRpcProviderManager({
      primaryRpcUrl: "https://eth.example.com",
      chainName: "Ethereum",
    });

    createRpcProviderManager({
      primaryRpcUrl: "https://base.example.com",
      chainName: "Base",
    });

    const states = getAllFailoverStates();

    expect(states.size).toBe(2);

    const values = Array.from(states.values());
    expect(values).toContainEqual({
      chainName: "Ethereum",
      isUsingFallback: false,
    });
    expect(values).toContainEqual({
      chainName: "Base",
      isUsingFallback: false,
    });
  });
});

describe("noopMetricsCollector", () => {
  it("should not throw when called", () => {
    expect(() =>
      noopMetricsCollector.recordPrimaryAttempt("test")
    ).not.toThrow();
    expect(() =>
      noopMetricsCollector.recordPrimaryFailure("test")
    ).not.toThrow();
    expect(() =>
      noopMetricsCollector.recordFallbackAttempt("test")
    ).not.toThrow();
    expect(() =>
      noopMetricsCollector.recordFallbackFailure("test")
    ).not.toThrow();
    expect(() =>
      noopMetricsCollector.recordFailoverEvent("test")
    ).not.toThrow();
  });
});

describe("consoleMetricsCollector", () => {
  it("should log to console.debug", () => {
    const debugSpy = vi.spyOn(console, "debug").mockImplementation(() => {
      // Intentionally empty - suppress console output during tests
    });

    consoleMetricsCollector.recordPrimaryAttempt("Ethereum");
    expect(debugSpy).toHaveBeenCalledWith(
      "[RPC Metrics] Primary attempt: Ethereum [read]"
    );

    consoleMetricsCollector.recordPrimaryFailure("Ethereum");
    expect(debugSpy).toHaveBeenCalledWith(
      "[RPC Metrics] Primary failure: Ethereum [read]"
    );

    debugSpy.mockRestore();
  });
});
