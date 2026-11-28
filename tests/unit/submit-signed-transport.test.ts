import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { ethers } from "ethers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/sleep", () => ({ sleep: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/logging", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/logging")>()),
  logSystemError: vi.fn(),
  logSystemWarn: vi.fn(),
  logUserError: vi.fn(),
  logWarn: vi.fn(),
}));
// A load balancer in front of the real transport: it picks a backend per
// request, by JSON-RPC method. The SSRF guard would refuse 127.0.0.1.
const { balancer } = vi.hoisted(() => ({
  balancer: { pick: (_method: string, _url: string): string => "" },
}));
vi.mock("@/lib/safe-fetch", async () => {
  const { fetch } = await import("undici");
  return {
    safeFetch: (url: string, init: RequestInit & { plugin?: string }) => {
      const { plugin: _plugin, ...rest } = init;
      const body = new TextDecoder().decode(rest.body as Uint8Array);
      const { method } = JSON.parse(body) as { method: string };
      return fetch(
        balancer.pick(method, url),
        rest as Parameters<typeof fetch>[1]
      );
    },
  };
});

// A builder that took our hash, when a test passes builder URLs.
vi.mock("@/lib/web3/builder-broadcast", () => ({
  broadcastToBuilders: () =>
    Promise.resolve([{ name: "titan", accepted: true }]),
}));

import { logWarn } from "@/lib/logging";
import { RpcProviderManager } from "@/lib/rpc/providers";
import { isOnChainPendingError } from "@/lib/web3/onchain-revert";
import {
  type BroadcastResult,
  isPreBroadcastNetworkError,
  NonceConflictError,
  type SendReport,
  submitSignedTransactionWithFailover,
} from "@/lib/web3/submit-signed";

const TX_REQUEST: ethers.TransactionRequest = {
  to: "0x000000000000000000000000000000000000dEaD",
  nonce: 7,
  value: BigInt(0),
  gasLimit: BigInt(21_000),
  maxFeePerGas: BigInt(10_000_000_000),
  maxPriorityFeePerGas: BigInt(1_000_000_000),
  chainId: 1,
  type: 2,
};

let SIGNED_HEX: string;
let HASH: string;

beforeAll(async () => {
  const wallet = new ethers.Wallet(`0x${"3".repeat(64)}`);
  SIGNED_HEX = await wallet.signTransaction(TX_REQUEST);
  HASH = ethers.Transaction.from(SIGNED_HEX).hash as string;
});

const signer = {
  populateTransaction: () => Promise.resolve(TX_REQUEST),
  signTransaction: () => Promise.resolve(SIGNED_HEX),
} as unknown as ethers.Signer;

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    })
  );
});

const urlOf = (server: Server): string =>
  `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

/** A backend that takes the send (or answers it with `sendError`) and has not seen the transaction yet. */
async function healthyBackend(
  sends: string[],
  answerHash: (signedHex: string) => string = ethers.keccak256,
  sendError?: unknown,
  chain: {
    count?: (block: number) => number;
    receipt?: (hash: string) => unknown;
  } = {}
): Promise<string> {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      const { id, method, params } = JSON.parse(body) as {
        id: number;
        method: string;
        params: string[];
      };
      let result: unknown = null;
      if (method === "eth_sendRawTransaction") {
        sends.push(params[0]);
        if (sendError !== undefined) {
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ jsonrpc: "2.0", id, error: sendError }));
          return;
        }
        result = answerHash(params[0]);
      } else if (method === "eth_blockNumber") {
        result = "0x10";
      } else if (
        method === "eth_getTransactionCount" &&
        chain.count !== undefined
      ) {
        // The count at the block named by its tag.
        result = ethers.toQuantity(chain.count(Number(params[1])));
      } else if (
        method === "eth_getTransactionReceipt" &&
        chain.receipt !== undefined
      ) {
        result = chain.receipt(params[0]);
      } else if (method === "eth_chainId") {
        result = "0x1";
      }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
    });
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve())
  );
  servers.push(server);
  return urlOf(server);
}

/** A backend that is down: every connection to it is refused. */
async function downBackend(): Promise<string> {
  const server = createServer();
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve())
  );
  const url = urlOf(server);
  await new Promise((resolve) => server.close(resolve));
  return url;
}

function manager(): RpcProviderManager {
  return new RpcProviderManager({
    config: {
      // Both endpoints sit behind the same balancer.
      primaryRpcUrl: "http://lb.example/primary",
      fallbackRpcUrl: "http://lb.example/fallback",
      maxRetries: 2,
      chainName: "transport-test",
      chainId: 1,
    },
  });
}

async function send(
  report: SendReport = {},
  options: Parameters<typeof submitSignedTransactionWithFailover>[4] = {}
): Promise<{ result?: BroadcastResult; error?: unknown }> {
  try {
    const result = await submitSignedTransactionWithFailover(
      signer,
      TX_REQUEST,
      manager(),
      report,
      options
    );
    return { result };
  } catch (error) {
    return { error };
  }
}

describe("submitSignedTransactionWithFailover over the real transport", () => {
  it("keeps a delivered send when the block read is refused (one backend down)", async () => {
    const sends: string[] = [];
    const healthy = await healthyBackend(sends);
    const down = await downBackend();
    balancer.pick = (method) => (method === "eth_blockNumber" ? down : healthy);
    const report: SendReport = {};

    const out = await send(report);

    expect(isPreBroadcastNetworkError(out.error)).toBe(false);
    expect(out.error).toBeUndefined();
    expect(out.result?.hash).toBe(HASH);
    // Sent once: the refused block read neither failed the send nor retried it.
    expect(sends).toEqual([SIGNED_HEX]);
    expect(report.route).toBe("public");
  });

  it("still reads a refused send as never sent", async () => {
    const sends: string[] = [];
    const healthy = await healthyBackend(sends);
    const down = await downBackend();
    balancer.pick = (method) =>
      method === "eth_sendRawTransaction" ? down : healthy;
    const report: SendReport = {};

    const out = await send(report);

    expect(isPreBroadcastNetworkError(out.error)).toBe(true);
    expect(isOnChainPendingError(out.error)).toBe(false);
    expect(sends).toEqual([]);
    expect(report.route).toBeUndefined();
  });

  it("returns a response wait() can use, watching for a replacement from the block read with the send", async () => {
    const sends: string[] = [];
    const healthy = await healthyBackend(sends);
    balancer.pick = () => healthy;
    const replaceable = vi.spyOn(
      ethers.TransactionResponse.prototype,
      "replaceableTransaction"
    );

    const out = await send();

    const response = out.result?.response;
    expect(response).toBeInstanceOf(ethers.TransactionResponse);
    expect(response?.hash).toBe(HASH);
    expect(response?.nonce).toBe(7);
    expect(sends).toEqual([SIGNED_HEX]);
    // The backend's block 0x10, read beside the send on the provider that took it.
    expect(replaceable).toHaveBeenCalledWith(16);
    replaceable.mockRestore();
  });

  it("keeps the hash when the send is answered with another transaction hash", async () => {
    const sends: string[] = [];
    const healthy = await healthyBackend(sends, () => `0x${"cd".repeat(32)}`);
    balancer.pick = () => healthy;
    const report: SendReport = {};

    const out = await send(report);

    // Not a clear acceptance, and not a refusal: the bytes may be out.
    expect(isPreBroadcastNetworkError(out.error)).toBe(false);
    expect(isOnChainPendingError(out.error)).toBe(true);
    expect((out.error as { transactionHash?: string }).transactionHash).toBe(
      HASH
    );
    expect(sends.length).toBeGreaterThan(0);
    expect(report.route).toBe("public");
    // The node's answer is logged, not put in the error.
    expect(logWarn).toHaveBeenCalledWith(
      "[Send] The send was answered with another transaction hash",
      expect.objectContaining({ answer: `0x${"cd".repeat(32)}` })
    );
    expect((out.error as Error).message).not.toContain("cd".repeat(32));
  });

  it("never reads a node's answer as a refused connection, even when it names one", async () => {
    const sends: string[] = [];
    const healthy = await healthyBackend(
      sends,
      () => "upstream connect error: ECONNREFUSED"
    );
    balancer.pick = () => healthy;
    const report: SendReport = {};

    const out = await send(report);

    // Both endpoints read the signed bytes: the key is kept, with the hash.
    expect(isPreBroadcastNetworkError(out.error)).toBe(false);
    expect(isOnChainPendingError(out.error)).toBe(true);
    expect((out.error as { transactionHash?: string }).transactionHash).toBe(
      HASH
    );
    expect(sends).toHaveLength(4);
    expect(report.route).toBe("public");
  });

  /** A mined receipt of ours at `block`, as a node serves it. */
  const receiptAt = (hash: string, block: number) => ({
    transactionHash: hash,
    transactionIndex: "0x0",
    blockHash: `0x${"ab".repeat(32)}`,
    blockNumber: ethers.toQuantity(block),
    from: ethers.Transaction.from(SIGNED_HEX).from,
    to: TX_REQUEST.to,
    contractAddress: null,
    cumulativeGasUsed: "0x5208",
    gasUsed: "0x5208",
    effectiveGasPrice: "0x1",
    logs: [],
    logsBloom: `0x${"00".repeat(256)}`,
    status: "0x1",
    type: "0x2",
  });

  it("keeps the hash when the lagged count sees our use on the node ahead and our receipt is found there, every proof read on one endpoint", async () => {
    // Head 16, lagged count at 13: the node ahead counts ours from block 12 and serves its receipt; the one behind has none.
    const sends: string[] = [];
    const nonceTooLow = { code: -32_000, message: "nonce too low" };
    const ahead = await healthyBackend(sends, undefined, nonceTooLow, {
      count: (block) => (block >= 12 ? 8 : 7),
      receipt: (hash) => (hash === HASH ? receiptAt(HASH, 12) : null),
    });
    const behind = await healthyBackend(sends, undefined, nonceTooLow, {
      count: () => 7,
    });
    const reads: [string, string][] = [];
    balancer.pick = (method, url) => {
      reads.push([method, url]);
      return method === "eth_getTransactionCount" ||
        method === "eth_getTransactionReceipt"
        ? ahead
        : behind;
    };

    const out = await send(
      {},
      { builderRpcUrls: { titan: "http://builder.example" } }
    );

    expect(out.error).not.toBeInstanceOf(NonceConflictError);
    expect(isOnChainPendingError(out.error)).toBe(true);
    expect((out.error as { transactionHash?: string }).transactionHash).toBe(
      HASH
    );
    // The proof reached our receipt and stopped there: no block was scanned.
    const proof = reads.filter(
      ([method]) =>
        method === "eth_getTransactionCount" ||
        method === "eth_getTransactionReceipt" ||
        method === "eth_getBlockByNumber"
    );
    expect(proof.map(([method]) => method)).toEqual([
      "eth_getTransactionCount",
      "eth_getTransactionReceipt",
    ]);
    expect(new Set(proof.map(([, url]) => url)).size).toBe(1);
  });

  it("a use within the last 3 blocks stays pending: the lagged count does not see it, so no receipt is read", async () => {
    // Head 16: the node ahead counts ours from block 16, the one behind never.
    const sends: string[] = [];
    const nonceTooLow = { code: -32_000, message: "nonce too low" };
    const ahead = await healthyBackend(sends, undefined, nonceTooLow, {
      count: (block) => (block >= 16 ? 8 : 7),
    });
    const behind = await healthyBackend(sends, undefined, nonceTooLow, {
      count: () => 7,
    });
    const methods: string[] = [];
    balancer.pick = (method) => {
      methods.push(method);
      return method === "eth_getTransactionCount" ? ahead : behind;
    };

    const out = await send(
      {},
      { builderRpcUrls: { titan: "http://builder.example" } }
    );

    expect(out.error).not.toBeInstanceOf(NonceConflictError);
    expect(isOnChainPendingError(out.error)).toBe(true);
    expect((out.error as { transactionHash?: string }).transactionHash).toBe(
      HASH
    );
    expect(methods).toContain("eth_getTransactionCount");
    expect(methods).not.toContain("eth_getTransactionReceipt");
  });

  it.each([
    [
      "an error with no code",
      { message: "upstream connect error: ECONNREFUSED" },
    ],
    ["a string error", "connection refused"],
    ["an error with a string code", { code: "ECONNREFUSED", message: "x" }],
  ])(
    "never reads a node's JSON-RPC error answer (%s, HTTP 200) as a refused connection",
    async (_name, error) => {
      const sends: string[] = [];
      const answering = await healthyBackend(sends, () => "", error);
      balancer.pick = () => answering;
      const report: SendReport = {};

      const out = await send(report);

      // Each node read the signed bytes: the key is kept.
      expect(sends.length).toBeGreaterThan(0);
      expect(out.error).toBeDefined();
      expect(isPreBroadcastNetworkError(out.error)).toBe(false);
      expect(isOnChainPendingError(out.error)).toBe(true);
      expect((out.error as { transactionHash?: string }).transactionHash).toBe(
        HASH
      );
    }
  );
});
