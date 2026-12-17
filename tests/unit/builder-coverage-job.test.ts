import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { mockSelect, mockClaim, mockFinish, mockStale, mockSafeFetch, logs } =
  vi.hoisted(() => ({
    mockSelect: vi.fn(),
    mockClaim: vi.fn(),
    mockFinish: vi.fn(),
    mockStale: vi.fn(),
    mockSafeFetch: vi.fn(),
    logs: {
      error: vi.fn(),
      warn: vi.fn(),
      info: vi.fn(),
      plainWarn: vi.fn(),
    },
  }));

vi.mock("@/lib/db", () => ({
  db: {
    select: () => ({
      from: () => ({ where: mockSelect }),
    }),
  },
}));

vi.mock("@/lib/web3/bundles/builder-coverage-store", () => ({
  claimBuilderCoverageRun: mockClaim,
  finishBuilderCoverageRun: mockFinish,
  takeStaleAlert: mockStale,
}));

vi.mock("@/lib/safe-fetch", () => ({ safeFetch: mockSafeFetch }));

vi.mock("@/lib/logging", () => ({
  ErrorCategory: {
    NETWORK_RPC: "network_rpc",
    EXTERNAL_SERVICE: "external_service",
  },
  logSystemError: logs.error,
  logSystemWarn: logs.warn,
  logInfo: logs.info,
  logWarn: logs.plainWarn,
}));

import {
  type BlockReader,
  chainBlockReader,
  measureChain,
  reportStaleMeasurement,
  reportTransition,
  runBuilderCoverage,
} from "@/lib/web3/bundles/builder-coverage-job";

const TITAN = "0x4838b106fce9647bdf1e7877bf73ce8b0bad5f97";
const OTHER = "0x1111111111111111111111111111111111111111";
const PRIMARY = "https://primary.example/v2/SECRET";
const CHAIN = {
  chainId: 1,
  name: "Ethereum",
  primaryRpcUrl: PRIMARY,
  fallbackRpcUrl: null,
  labels: ["titan", "custom"],
};
const FINAL = 1_000_000;

// Titan builds every other block.
const reader =
  (fail?: (block: number) => boolean, finalized = FINAL): BlockReader =>
  (block) => {
    if (block === "finalized") {
      return Promise.resolve({
        number: finalized,
        miner: OTHER,
        extraData: "0x",
      });
    }
    if (fail?.(block)) {
      return Promise.reject(new Error(`read failed at ${PRIMARY}`));
    }
    return Promise.resolve({
      number: block,
      miner: block % 24 === 4 ? TITAN : OTHER,
      extraData: "0x",
    });
  };

beforeEach(() => {
  vi.clearAllMocks();
  mockStale.mockResolvedValue(undefined);
});

describe("measureChain", () => {
  it("measures the 7,200 blocks ending at the finalized one", async () => {
    const outcome = await measureChain(CHAIN, reader(), () => 0);
    expect(outcome).toMatchObject({
      status: "ok",
      toBlock: FINAL,
      fromBlock: FINAL - 7188,
      summary: { blocksRead: 600, shares: { titan: 0.5 }, coverage: 0.5 },
    });
    // The unmapped label is named once.
    expect(logs.plainWarn).toHaveBeenCalledTimes(1);
    expect(logs.plainWarn.mock.calls[0][0]).toContain("custom");
  });

  it("fails a run with too many failed reads, without the RPC URL", async () => {
    const outcome = await measureChain(
      CHAIN,
      reader((block) => block % 120 === 4),
      () => 0
    );
    expect(outcome).toEqual({
      status: "failed",
      error: "60 of 600 block reads failed; first error: read failed at [rpc]",
    });
  });

  it.each([
    [0, "read 1 of 600 blocks (only 1 in the window)"],
    [5, "read 1 of 600 blocks (only 1 in the window)"],
    [1000, "read 84 of 600 blocks (only 84 in the window)"],
  ])(
    "refuses a finalized block %i with too few blocks behind it",
    async (finalized, error) => {
      const outcome = await measureChain(
        CHAIN,
        reader(undefined, finalized),
        () => 0
      );
      expect(outcome).toEqual({ status: "failed", error });
    }
  );

  it("stops reading at the 180 s deadline and fails a run cut short", async () => {
    // Each clock read moves 10 s on: the deadline passes after a few reads.
    let clock = 0;
    const read = vi.fn(reader());
    const outcome = await measureChain(CHAIN, read, () => {
      clock += 10_000;
      return clock;
    });
    expect(outcome).toMatchObject({ status: "failed" });
    expect((outcome as { error: string }).error).toMatch(
      /^read \d+ of 600 blocks \(\d+ not reached before the deadline\)$/
    );
    expect(read.mock.calls.length).toBeLessThan(30);
  });

  it("counts the finalized read against the 180 s deadline", async () => {
    // The finalized read takes 179 s: about 1 s is left for the sample.
    let clock = 0;
    const read = vi.fn((block: number | "finalized") => {
      clock += block === "finalized" ? 179_000 : 600;
      return reader()(block);
    });
    const outcome = await measureChain(CHAIN, read, () => clock);
    expect(outcome).toMatchObject({ status: "failed" });
    expect(read.mock.calls.length).toBeLessThan(5);
  });

  it("fails a run whose finalized block cannot be read", async () => {
    const outcome = await measureChain(
      CHAIN,
      () => Promise.reject(new Error(`down ${PRIMARY}`)),
      () => 0
    );
    expect(outcome).toEqual({
      status: "failed",
      error: "finalized block: down [rpc]",
    });
  });
});

describe("reportTransition", () => {
  const ok = {
    status: "ok" as const,
    fromBlock: 10,
    toBlock: 7209,
    summary: {
      blocksRead: 600,
      shares: { titan: 0.5 },
      coverage: 0.5,
      unattributed: 300,
      tagOnly: { btcs: 4 },
      topUnattributed: [{ tag: "geth", count: 9 }],
      unmappedLabels: [],
    },
  };
  const state = { runState: "ok", coverageState: "ok", lowRuns: 0 } as const;

  it("pages once on a failed run, the error naming the chain", () => {
    reportTransition(
      CHAIN,
      { status: "failed", error: "boom" },
      { next: { ...state, runState: "failed" }, run: "failed" }
    );
    expect(logs.error).toHaveBeenCalledWith(
      "network_rpc",
      "[BuilderCoverage] Block share run failed on Ethereum",
      expect.any(Error),
      { chain_id: "1" }
    );
    expect(logs.error.mock.calls[0][2].message).toBe("Ethereum: boom");
  });

  it("warns on low coverage with the range, top tags and tag-only counts, also as the error", () => {
    const detail =
      'Low builder coverage on Ethereum, sampled blocks 10-7209: listed builders built 50%; top unattributed (untrusted extraData text): "geth" 9, "say \\"hi\\"" 2; tag-only (a tag anyone can copy): titan 4';
    reportTransition(
      CHAIN,
      {
        ...ok,
        summary: {
          ...ok.summary,
          tagOnly: { titan: 4 },
          topUnattributed: [
            { tag: "geth", count: 9 },
            { tag: 'say "hi"', count: 2 },
          ],
        },
      },
      { next: state, coverage: "low" }
    );
    expect(logs.warn).toHaveBeenCalledWith(
      "external_service",
      `[BuilderCoverage] ${detail}`,
      expect.any(Error),
      { chain_id: "1" }
    );
    expect(logs.warn.mock.calls[0][2].message).toBe(detail);
    expect(logs.error).not.toHaveBeenCalled();
  });

  it("says when a builder's tag sits beside an unknown fee recipient", () => {
    reportTransition(
      CHAIN,
      {
        ...ok,
        summary: { ...ok.summary, coverage: 0.8, tagOnly: { quasar: 78 } },
      },
      { next: state, coverage: "low" }
    );
    expect(logs.warn).toHaveBeenCalledTimes(1);
    expect(logs.warn.mock.calls[0][2].message).toBe(
      'Low builder coverage on Ethereum, sampled blocks 10-7209: "quasar" tag on 78 blocks with an unknown fee recipient; top unattributed (untrusted extraData text): "geth" 9; tag-only (a tag anyone can copy): quasar 78'
    );
  });

  it("names both conditions when both hold", () => {
    reportTransition(
      CHAIN,
      { ...ok, summary: { ...ok.summary, tagOnly: { quasar: 6, titan: 5 } } },
      { next: state, coverage: "low" }
    );
    expect(logs.warn.mock.calls[0][2].message).toContain(
      ': listed builders built 50%; "quasar" tag on 6 blocks with an unknown fee recipient; top'
    );
  });

  it("names only the tag-only builder when coverage is not below 75%", () => {
    reportTransition(
      CHAIN,
      {
        ...ok,
        summary: { ...ok.summary, coverage: 0.76, tagOnly: { quasar: 6 } },
      },
      { next: state, coverage: "low" }
    );
    const message = logs.warn.mock.calls[0][2].message as string;
    expect(message).toContain(
      'sampled blocks 10-7209: "quasar" tag on 6 blocks with an unknown fee recipient; top'
    );
    expect(message).not.toContain("listed builders built");
  });

  it("shows coverage with two decimals, so 74.95% never reads 75%", () => {
    reportTransition(
      CHAIN,
      { ...ok, summary: { ...ok.summary, coverage: 0.7495, tagOnly: {} } },
      { next: state, coverage: "low" }
    );
    expect(logs.warn.mock.calls[0][2].message).toContain(
      ": listed builders built 74.95%; top"
    );
    reportTransition(
      CHAIN,
      { ...ok, summary: { ...ok.summary, coverage: 0.7801 } },
      { next: state, coverage: "recovered" }
    );
    expect(logs.info).toHaveBeenCalledWith(
      "[BuilderCoverage] Listed builders are back to 78.01% of sampled blocks on Ethereum",
      { chain_id: "1" }
    );
  });

  it("logs recoveries as info only", () => {
    reportTransition(CHAIN, ok, {
      next: state,
      run: "recovered",
      coverage: "recovered",
    });
    expect(logs.info).toHaveBeenCalledTimes(2);
    expect(logs.error).not.toHaveBeenCalled();
    expect(logs.warn).not.toHaveBeenCalled();
  });

  it("stays silent without a change", () => {
    reportTransition(CHAIN, ok, { next: state });
    expect(logs.info).not.toHaveBeenCalled();
    expect(logs.warn).not.toHaveBeenCalled();
    expect(logs.error).not.toHaveBeenCalled();
  });
});

describe("reportStaleMeasurement", () => {
  const DAY = 86_400_000;
  const NOW = Date.parse("2026-11-29T12:00:00Z");

  it("alerts that the newest good measurement is over 2 days old, naming its time", () => {
    reportStaleMeasurement(CHAIN, {
      measuredAt: new Date(NOW - 3 * DAY),
      firstRunAt: new Date(NOW - 9 * DAY),
    });
    expect(logs.error).toHaveBeenCalledWith(
      "network_rpc",
      "[BuilderCoverage] Block shares on Ethereum are over 2 days old",
      expect.any(Error),
      { chain_id: "1" }
    );
    expect(logs.error.mock.calls[0][2].message).toBe(
      "Ethereum: the newest good block-share measurement is from 2026-11-26T12:00:00.000Z, over 2 days ago"
    );
  });

  it("alerts that a chain was never measured, naming the first run", () => {
    reportStaleMeasurement(CHAIN, {
      measuredAt: null,
      firstRunAt: new Date(NOW - 3 * DAY),
    });
    expect(logs.error).toHaveBeenCalledWith(
      "network_rpc",
      "[BuilderCoverage] Block shares on Ethereum were never measured",
      expect.any(Error),
      { chain_id: "1" }
    );
    expect(logs.error.mock.calls[0][2].message).toBe(
      "Ethereum: no good block-share measurement since the first run at 2026-11-26T12:00:00.000Z, over 2 days ago"
    );
  });
});

describe("runBuilderCoverage", () => {
  const builders = [
    { label: "titan", url: "https://rpc.titan.example", methods: ["bundle"] },
  ];

  it("measures only chains with bundle builders and known tags, once claimed", async () => {
    mockSelect.mockResolvedValue([
      {
        chainId: 1,
        name: "Ethereum",
        primaryRpcUrl: PRIMARY,
        fallbackRpcUrl: null,
        builderRpcUrls: builders,
      },
      // No tags for this chain.
      {
        chainId: 8453,
        name: "Base",
        primaryRpcUrl: PRIMARY,
        fallbackRpcUrl: null,
        builderRpcUrls: builders,
      },
      // No builders.
      {
        chainId: 1,
        name: "Ethereum copy",
        primaryRpcUrl: PRIMARY,
        fallbackRpcUrl: null,
        builderRpcUrls: [],
      },
    ]);
    mockClaim.mockResolvedValue({ claimed: true });
    mockFinish.mockResolvedValue({
      next: { runState: "ok", coverageState: "ok", lowRuns: 0 },
    });
    const readerFor = vi.fn(() => reader());
    const result = await runBuilderCoverage({ now: () => 0, readerFor });
    expect(result).toEqual([{ chainId: 1, status: "ok" }]);
    expect(readerFor).toHaveBeenCalledTimes(1);
    expect(mockFinish).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ status: "ok", toBlock: FINAL }),
      new Date(0)
    );
  });

  it("skips a chain it cannot claim, without reading a block", async () => {
    mockSelect.mockResolvedValue([
      {
        chainId: 1,
        name: "Ethereum",
        primaryRpcUrl: PRIMARY,
        fallbackRpcUrl: null,
        builderRpcUrls: builders,
      },
    ]);
    mockClaim.mockResolvedValue({ claimed: false });
    const readerFor = vi.fn(() => reader());
    const result = await runBuilderCoverage({ now: () => 0, readerFor });
    expect(result).toEqual([{ chainId: 1, status: "skipped" }]);
    expect(readerFor).not.toHaveBeenCalled();
    expect(mockFinish).not.toHaveBeenCalled();
  });

  it("reports a failed run as failed, and lets a database error throw", async () => {
    mockSelect.mockResolvedValue([
      {
        chainId: 1,
        name: "Ethereum",
        primaryRpcUrl: PRIMARY,
        fallbackRpcUrl: null,
        builderRpcUrls: builders,
      },
    ]);
    mockClaim.mockResolvedValue({ claimed: true });
    mockFinish.mockResolvedValueOnce({
      next: { runState: "failed", coverageState: "ok", lowRuns: 0 },
      run: "failed",
    });
    const failing = () => () => Promise.reject(new Error("down"));
    await expect(
      runBuilderCoverage({ now: () => 0, readerFor: failing })
    ).resolves.toEqual([{ chainId: 1, status: "failed" }]);
    expect(logs.error).toHaveBeenCalledTimes(1);
    expect(mockStale).toHaveBeenCalledWith(1, new Date(0));

    // A failed run the store says is due a stale alert sends that too.
    mockFinish.mockResolvedValueOnce({
      next: { runState: "failed", coverageState: "ok", lowRuns: 0 },
    });
    mockStale.mockResolvedValueOnce({
      measuredAt: new Date(-3 * 86_400_000),
      firstRunAt: new Date(-9 * 86_400_000),
    });
    await runBuilderCoverage({ now: () => 0, readerFor: failing });
    expect(logs.error).toHaveBeenCalledTimes(2);
    expect(logs.error.mock.calls[1][1]).toBe(
      "[BuilderCoverage] Block shares on Ethereum are over 2 days old"
    );

    mockFinish.mockRejectedValueOnce(new Error("db down"));
    await expect(
      runBuilderCoverage({ now: () => 0, readerFor: failing })
    ).rejects.toThrow("db down");
  });

  it("pages for a crashed run the claim found, before measuring", async () => {
    mockSelect.mockResolvedValue([
      {
        chainId: 1,
        name: "Ethereum",
        primaryRpcUrl: PRIMARY,
        fallbackRpcUrl: null,
        builderRpcUrls: builders,
      },
    ]);
    mockClaim.mockResolvedValue({
      claimed: true,
      crashed: {
        error: "the run started at 2026-11-27T03:17:00.000Z never finished",
        transition: {
          next: { runState: "failed", coverageState: "ok", lowRuns: 0 },
          run: "failed",
        },
      },
    });
    mockFinish.mockResolvedValue({
      next: { runState: "ok", coverageState: "ok", lowRuns: 0 },
      run: "recovered",
    });
    const read = vi.fn(reader());
    await runBuilderCoverage({ now: () => 0, readerFor: () => read });
    expect(logs.error).toHaveBeenCalledTimes(1);
    // The page goes out before any block is read or the run is finished.
    const paged = logs.error.mock.invocationCallOrder[0];
    expect(paged).toBeLessThan(read.mock.invocationCallOrder[0]);
    expect(paged).toBeLessThan(mockFinish.mock.invocationCallOrder[0]);
    expect(logs.error.mock.calls[0][2].message).toBe(
      "Ethereum: the run started at 2026-11-27T03:17:00.000Z never finished"
    );
    expect(logs.info).toHaveBeenCalledWith(
      "[BuilderCoverage] Block share runs recovered on Ethereum",
      { chain_id: "1" }
    );
  });
});

describe("chainBlockReader", () => {
  const FALLBACK = "https://fallback.example/v2/KEY";
  const two = { ...CHAIN, fallbackRpcUrl: FALLBACK };
  const NOW = Date.parse("2026-11-28T03:17:00Z");
  const answer = { number: "0x5", miner: TITAN, extraData: "0x01" };
  type Init = RequestInit & { plugin?: string };
  const timeouts: number[] = [];

  const json = (body: unknown, status = 200): Promise<Response> =>
    Promise.resolve(new Response(JSON.stringify(body), { status }));
  const result = (value: unknown): Promise<Response> =>
    json({ jsonrpc: "2.0", id: 1, result: value });
  const seconds = (ms: number): string =>
    `0x${Math.floor(ms / 1000).toString(16)}`;
  const tagOf = (init: Init): string =>
    (JSON.parse(String(init.body)).params as string[])[0];
  // The block asked for; the finalized one is FINAL, made just now.
  const blockFor = (init: Init): Record<string, string> => {
    const tag = tagOf(init);
    return tag === "finalized"
      ? {
          ...answer,
          number: `0x${FINAL.toString(16)}`,
          timestamp: seconds(Date.now()),
        }
      : { ...answer, number: tag };
  };
  const echo = (_url: string, init: Init): Promise<Response> =>
    result(blockFor(init));
  // Never answers; rejects as fetch does when its signal aborts.
  const hang = (init: Init): Promise<Response> =>
    new Promise((_, reject) => {
      init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    });

  function stubFetch(
    byUrl: (url: string, init: Init) => Promise<Response>
  ): void {
    mockSafeFetch.mockImplementation((url: string, init: Init) =>
      byUrl(url, init)
    );
  }

  const urls = (): string[] =>
    mockSafeFetch.mock.calls.map(([url]) => url as string);

  beforeEach(() => {
    timeouts.length = 0;
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    // AbortSignal.timeout runs on real timers; this one follows the fake clock.
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
      timeouts.push(ms);
      const controller = new AbortController();
      setTimeout(
        () => controller.abort(new DOMException("timed out", "TimeoutError")),
        ms
      );
      return controller.signal;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("posts eth_getBlockByNumber through safeFetch, cut at 5 s, no redirects", async () => {
    stubFetch(echo);
    const read = chainBlockReader(CHAIN);
    await read("finalized");
    await read(26_513_301);
    const [[url, init]] = mockSafeFetch.mock.calls as [string, Init][];
    expect(url).toBe(PRIMARY);
    expect(init).toMatchObject({
      method: "POST",
      headers: { "content-type": "application/json" },
      redirect: "error",
      plugin: "rpc-evm",
    });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(timeouts).toEqual([5000, 5000]);
    const bodies = (mockSafeFetch.mock.calls as [string, Init][]).map(
      ([, sent]) => JSON.parse(String(sent.body))
    );
    expect(bodies).toEqual([
      {
        jsonrpc: "2.0",
        id: 1,
        method: "eth_getBlockByNumber",
        params: ["finalized", false],
      },
      {
        jsonrpc: "2.0",
        id: 1,
        method: "eth_getBlockByNumber",
        params: ["0x1948f95", false],
      },
    ]);
  });

  it("moves to the fallback when the primary hangs, at 5 s", async () => {
    stubFetch((url, init) => (url === PRIMARY ? hang(init) : echo(url, init)));
    let settled = false;
    const read = chainBlockReader(two)(5).then((value) => {
      settled = true;
      return value;
    });
    await vi.advanceTimersByTimeAsync(4999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(read).resolves.toEqual({
      number: 5,
      miner: TITAN,
      extraData: "0x01",
    });
    expect(urls()).toEqual([PRIMARY, FALLBACK]);
  });

  // Success moving the start is pinned by the "fails once and the fallback always hangs" test below.
  it("starts each read on the URL that last answered", async () => {
    let fallbackDown = false;
    stubFetch((url, init) => {
      if (url === PRIMARY) {
        return mockSafeFetch.mock.calls.length === 1
          ? Promise.reject(new Error("primary down"))
          : echo(url, init);
      }
      return fallbackDown ? json({}, 503) : echo(url, init);
    });
    const read = chainBlockReader(two);
    // The primary fails, the fallback answers.
    await read(5);
    expect(urls()).toEqual([PRIMARY, FALLBACK]);
    // The fallback goes first.
    await read(6);
    expect(urls().slice(2)).toEqual([FALLBACK]);
    // The fallback fails, the primary answers.
    fallbackDown = true;
    await expect(read(7)).resolves.toMatchObject({ number: 7 });
    expect(urls().slice(3)).toEqual([FALLBACK, PRIMARY]);
    // The primary goes first again.
    await expect(read(8)).resolves.toMatchObject({ number: 8 });
    expect(urls().slice(5)).toEqual([PRIMARY]);
  });

  it("finishes a run on the fallback when the primary always hangs", async () => {
    stubFetch((url, init) => (url === PRIMARY ? hang(init) : echo(url, init)));
    const outcome = measureChain(two, chainBlockReader(two), Date.now);
    await vi.advanceTimersByTimeAsync(200_000);
    await expect(outcome).resolves.toMatchObject({
      status: "ok",
      toBlock: FINAL,
      summary: { blocksRead: 600 },
    });
    // Only the first read waited on the primary.
    expect(urls().filter((url) => url === PRIMARY)).toHaveLength(1);
  });

  it("stays on the primary when it fails once and the fallback always hangs", async () => {
    let primaryCalls = 0;
    stubFetch((url, init) => {
      if (url === FALLBACK) {
        return hang(init);
      }
      primaryCalls += 1;
      // The first block read after the finalized one fails.
      return primaryCalls === 2
        ? Promise.reject(new Error("primary blip"))
        : echo(url, init);
    });
    const outcome = measureChain(two, chainBlockReader(two), Date.now);
    await vi.advanceTimersByTimeAsync(200_000);
    await expect(outcome).resolves.toMatchObject({
      status: "ok",
      summary: { blocksRead: 599 },
    });
    // Only the failed read waited on the fallback: the other worker's answer kept the primary first.
    expect(urls().filter((url) => url === FALLBACK)).toHaveLength(1);
  });

  it("fails a read of another block than asked for, and tries the fallback", async () => {
    stubFetch(() => result(answer));
    await expect(chainBlockReader(CHAIN)(7)).rejects.toThrow(
      "asked for block 0x7, got 5"
    );
    stubFetch((url, init) =>
      url === PRIMARY ? result(answer) : echo(url, init)
    );
    await expect(chainBlockReader(two)(7)).resolves.toMatchObject({
      number: 7,
    });
  });

  it("fails a finalized read over an hour old, over 5 minutes ahead or without a timestamp", async () => {
    const finalizedAt = (timestamp?: string) => () =>
      result({ ...answer, number: "0xf4240", timestamp });
    stubFetch(finalizedAt(seconds(NOW - 60 * 60 * 1000)));
    await expect(chainBlockReader(CHAIN)("finalized")).resolves.toMatchObject({
      number: FINAL,
    });
    stubFetch(finalizedAt(seconds(NOW - 60 * 60 * 1000 - 1000)));
    await expect(chainBlockReader(CHAIN)("finalized")).rejects.toThrow(
      "finalized block 1000000 is over an hour old (chain not finalizing, or the node is stuck)"
    );
    stubFetch(finalizedAt(seconds(NOW + 5 * 60 * 1000)));
    await expect(chainBlockReader(CHAIN)("finalized")).resolves.toMatchObject({
      number: FINAL,
    });
    stubFetch(finalizedAt(seconds(NOW + 5 * 60 * 1000 + 1000)));
    await expect(chainBlockReader(CHAIN)("finalized")).rejects.toThrow(
      "finalized block 1000000 is dated over 5 minutes ahead"
    );
    stubFetch(finalizedAt());
    await expect(chainBlockReader(CHAIN)("finalized")).rejects.toThrow(
      "no timestamp on finalized block 1000000"
    );
    // A stuck primary hands the read to the fallback.
    stubFetch((url, init) =>
      url === PRIMARY
        ? finalizedAt(seconds(NOW - 2 * 60 * 60 * 1000))()
        : echo(url, init)
    );
    await expect(chainBlockReader(two)("finalized")).resolves.toMatchObject({
      number: FINAL,
    });
  });

  it("fails a read on an HTTP error, a JSON-RPC error, bad JSON or no block", async () => {
    // A block in the body does not save a non-2xx status or a JSON-RPC error.
    const faults: [() => Promise<Response>, string][] = [
      [
        () => json({ jsonrpc: "2.0", id: 1, result: answer }, 503),
        "HTTP 503 for block 0x5",
      ],
      [
        () => json({ jsonrpc: "2.0", id: 1, result: answer }, 429),
        "HTTP 429 for block 0x5",
      ],
      [
        () =>
          json({
            jsonrpc: "2.0",
            id: 1,
            result: answer,
            error: { message: "limit" },
          }),
        "RPC error for block 0x5: limit",
      ],
      [
        () =>
          json({
            jsonrpc: "2.0",
            id: 1,
            result: answer,
            error: { code: -32_000 },
          }),
        "RPC error for block 0x5: unknown",
      ],
      [
        () => Promise.resolve(new Response("not json at SECRET")),
        "invalid JSON for block 0x5",
      ],
      [() => result(null), "no valid block 0x5"],
    ];
    for (const [fault, message] of faults) {
      mockSafeFetch.mockReset();
      stubFetch(fault);
      await expect(chainBlockReader(CHAIN)(5)).rejects.toThrow(message);
    }
    // The body text of bad JSON stays out of the error.
    stubFetch(() => Promise.resolve(new Response("not json at SECRET")));
    await expect(chainBlockReader(CHAIN)(5)).rejects.toThrow(
      /^invalid JSON for block 0x5$/
    );
    stubFetch(() => result(null));
    await expect(chainBlockReader(two)(5)).rejects.toThrow(
      "no valid block 0x5"
    );
  });

  it("cancels the body of a non-2xx answer", async () => {
    const cancel = vi.fn();
    const body = new ReadableStream({ cancel });
    stubFetch(() => Promise.resolve(new Response(body, { status: 429 })));
    await expect(chainBlockReader(CHAIN)(5)).rejects.toThrow("HTTP 429");
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("fails a read whose body is over 512 KB, declared or streamed", async () => {
    const LIMIT = 512 * 1024;
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, result: answer });
    const padded = (size: number): string =>
      `${body}${" ".repeat(size - body.length)}`;
    const streamed = (text: string) =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(text));
            controller.close();
          },
        })
      );
    // One byte over is refused, streamed.
    stubFetch(() => Promise.resolve(streamed(padded(LIMIT + 1))));
    await expect(chainBlockReader(CHAIN)(5)).rejects.toThrow(
      "response over 512 KB or unreadable for block 0x5"
    );
    const cancel = vi.fn();
    stubFetch(() =>
      Promise.resolve(
        new Response(new ReadableStream({ cancel }), {
          headers: { "content-length": String(LIMIT + 1) },
        })
      )
    );
    await expect(chainBlockReader(CHAIN)(5)).rejects.toThrow(
      "response over 512 KB"
    );
    expect(cancel).toHaveBeenCalledTimes(1);
    // Exactly 512 KB is read, streamed or not.
    stubFetch(() => Promise.resolve(streamed(padded(LIMIT))));
    await expect(chainBlockReader(CHAIN)(5)).resolves.toMatchObject({
      number: 5,
    });
    stubFetch(() => Promise.resolve(new Response(padded(LIMIT))));
    await expect(chainBlockReader(CHAIN)(5)).resolves.toMatchObject({
      number: 5,
    });
  });

  it("names a timeout while reading the body as a timeout", async () => {
    // Headers arrive, then the body stalls until the 5 s signal errors it, as fetch does.
    stubFetch((_url, init) =>
      Promise.resolve(
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("{"));
              init.signal?.addEventListener("abort", () =>
                controller.error(init.signal?.reason)
              );
            },
          })
        )
      )
    );
    const read = chainBlockReader(CHAIN)(5);
    const settled = expect(read).rejects.toMatchObject({
      name: "TimeoutError",
      message: "timed out reading the body for block 0x5",
    });
    await vi.advanceTimersByTimeAsync(5000);
    await settled;
    const run = measureChain(CHAIN, chainBlockReader(CHAIN), Date.now);
    await vi.advanceTimersByTimeAsync(5000);
    await expect(run).resolves.toEqual({
      status: "failed",
      error:
        "finalized block: TimeoutError: timed out reading the body for block finalized",
    });
  });

  it("fails a read whose fields have the wrong form", async () => {
    const bad = [
      { ...answer, number: "0x1000000000000000" },
      { ...answer, number: "5" },
      { ...answer, number: "0x" },
      { ...answer, miner: 1 },
      { ...answer, miner: `${TITAN}00` },
      { ...answer, extraData: "0x123" },
      { ...answer, extraData: `0x${"ab".repeat(257)}` },
      { number: "0x10", miner: 1, extraData: "0x" },
    ];
    for (const block of bad) {
      stubFetch(() => result(block));
      await expect(chainBlockReader(CHAIN)(5)).rejects.toThrow(
        "no valid block"
      );
    }
    stubFetch(() =>
      result({
        ...answer,
        number: "0x1700000",
        extraData: `0x${"ab".repeat(256)}`,
      })
    );
    await expect(chainBlockReader(CHAIN)(0x1_70_00_00)).resolves.toMatchObject({
      number: 0x1_70_00_00,
    });
  });

  it("fails the run, without throwing, on a block of the wrong form", async () => {
    stubFetch((_url, init) =>
      result(
        tagOf(init) === "finalized"
          ? blockFor(init)
          : { number: "0x10", miner: 1, extraData: "0x" }
      )
    );
    await expect(
      measureChain(CHAIN, chainBlockReader(CHAIN), Date.now)
    ).resolves.toEqual({
      status: "failed",
      error:
        "600 of 600 block reads failed; first error: no valid block 0xf4240",
    });
  });

  it("rejects a finalized number past 2^53, failing the run", async () => {
    stubFetch(() => result({ ...answer, number: "0x1000000000000000" }));
    await expect(
      measureChain(CHAIN, chainBlockReader(CHAIN), Date.now)
    ).resolves.toEqual({
      status: "failed",
      error: "finalized block: no valid block finalized",
    });
  });
});
