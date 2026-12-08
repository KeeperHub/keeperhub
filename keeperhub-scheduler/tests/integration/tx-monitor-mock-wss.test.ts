/**
 * TxMonitor against real ethers v6 and a `ws` JSON-RPC server that serves a
 * small chain: blocks with transactions, linked by parent hash, and receipts.
 * Covers matching and dispatch, the receipt status, reads by hash only, and
 * the backfill after a restart (walking parent hashes back from the head).
 */

import { ethers } from "ethers";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { type WebSocket, WebSocketServer } from "ws";
import type { CallMessage, CallWorkflow } from "../../lib/types.js";
import { registry } from "../../tx-dispatcher/metrics.js";
import { TxMonitor } from "../../tx-dispatcher/tx-monitor.js";

const { createPhantomExecution, sendTriggerMessage } = vi.hoisted(() => ({
  createPhantomExecution: vi.fn(),
  sendTriggerMessage: vi.fn(),
}));
vi.mock("../../lib/phantom.js", () => ({
  createPhantomExecution,
  failPhantomExecution: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../lib/sqs-enqueue.js", () => ({ sendTriggerMessage }));

const CONTRACT = "0x1111111111111111111111111111111111111111";
const OWNER = "0x00000000000000000000000000000000000000aa";
const ABI = [
  "function setX(address owner, uint256 amount)",
  "function other(uint256 v)",
];
const iface = new ethers.Interface(ABI);
const setX = iface.getFunction("setX") as ethers.FunctionFragment;

const WORKFLOW: CallWorkflow = {
  id: "wf-call",
  name: "wf-call",
  userId: "user-1",
  organizationId: null,
  contractAddress: CONTRACT,
  selector: setX.selector,
  functionAbi: JSON.parse(setX.format("json")) as Record<string, unknown>,
  argFilters: null,
};

type Tx = { hash: string; to: string; input: string; status: "0x1" | "0x0" };
type Block = {
  number: number;
  hash: string;
  parentHash: string;
  timestamp: number;
  txs: Tx[];
};

const hex = (n: number): string => `0x${n.toString(16)}`;
const hashOf = (tag: string, n: number): string =>
  ethers.id(`${tag}:${n}`).toLowerCase();

function buildChain(
  from: number,
  to: number,
  txsAt: Record<number, Tx[]>,
  timestampAt: (n: number) => number,
): Block[] {
  const blocks: Block[] = [];
  for (let n = from; n <= to; n++) {
    blocks.push({
      number: n,
      hash: hashOf("block", n),
      parentHash: hashOf("block", n - 1),
      timestamp: timestampAt(n),
      txs: txsAt[n] ?? [],
    });
  }
  return blocks;
}

function rpcBlock(block: Block, full: boolean): Record<string, unknown> {
  return {
    number: hex(block.number),
    hash: block.hash,
    parentHash: block.parentHash,
    timestamp: hex(block.timestamp),
    transactions: block.txs.map((tx, index) =>
      full
        ? {
            hash: tx.hash,
            from: OWNER,
            to: tx.to,
            input: tx.input,
            value: "0x0",
            transactionIndex: hex(index),
          }
        : tx.hash,
    ),
  };
}

function startServer(blocks: Block[]): {
  server: WebSocketServer;
  port: Promise<number>;
  methods: string[];
  pushHead: (n: number) => void;
} {
  const byHash = new Map(blocks.map((b) => [b.hash, b]));
  const txByHash = new Map(
    blocks.flatMap((b) => b.txs.map((t) => [t.hash, t])),
  );
  const head = blocks[blocks.length - 1];
  const methods: string[] = [];
  const sockets: { ws: WebSocket; sub: string }[] = [];
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  const port = new Promise<number>((resolve) => {
    server.once("listening", () => {
      const address = server.address();
      resolve(typeof address === "object" && address ? address.port : 0);
    });
  });

  server.on("connection", (ws) => {
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString()) as {
        id: number;
        method: string;
        params: unknown[];
      };
      methods.push(msg.method);
      const reply = (result: unknown): void => {
        ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
      };
      switch (msg.method) {
        case "eth_chainId":
          return reply("0x1");
        case "eth_blockNumber":
          return reply(hex(head.number));
        case "eth_subscribe": {
          const sub = "0x1234";
          sockets.push({ ws, sub });
          return reply(sub);
        }
        case "eth_unsubscribe":
          return reply(true);
        case "eth_getBlockByHash": {
          const block = byHash.get(String(msg.params[0]));
          return reply(block ? rpcBlock(block, msg.params[1] === true) : null);
        }
        case "eth_getTransactionReceipt": {
          const tx = txByHash.get(String(msg.params[0]));
          return reply(
            tx ? { status: tx.status, gasUsed: "0x5208", logs: [{}] } : null,
          );
        }
        default:
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              error: { code: -32601, message: `${msg.method} not served` },
            }),
          );
      }
    });
  });

  const pushHead = (n: number): void => {
    const block = blocks.find((b) => b.number === n);
    if (!block) {
      throw new Error(`no block ${n}`);
    }
    for (const { ws, sub } of sockets) {
      ws.send(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "eth_subscription",
          params: { subscription: sub, result: rpcBlock(block, false) },
        }),
      );
    }
  };

  return { server, port, methods, pushHead };
}

function tx(n: number, input: string, status: "0x1" | "0x0" = "0x1"): Tx {
  return { hash: hashOf("tx", n), to: CONTRACT, input, status };
}

async function waitFor(check: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) {
      throw new Error("timed out");
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function sentMessages(): CallMessage[] {
  return sendTriggerMessage.mock.calls.map((call) => call[0] as CallMessage);
}

// ethers' in-flight eth_unsubscribe rejects when the provider is destroyed.
function isBenignDestroyRace(reason: unknown): boolean {
  const error = reason as { code?: string; operation?: string };
  return (
    error?.code === "UNSUPPORTED_OPERATION" &&
    error?.operation === "eth_unsubscribe"
  );
}
const rejectionHandler = (reason: unknown): void => {
  if (!isBenignDestroyRace(reason)) {
    throw reason;
  }
};

describe("TxMonitor against a mock node", () => {
  let monitor: TxMonitor | null = null;
  let server: WebSocketServer | null = null;

  beforeAll(() => {
    process.on("unhandledRejection", rejectionHandler);
  });
  afterAll(() => {
    process.off("unhandledRejection", rejectionHandler);
  });
  afterEach(async () => {
    await monitor?.stop().catch(() => {});
    monitor = null;
    await new Promise<void>((resolve) => {
      if (server) {
        server.close(() => resolve());
      } else {
        resolve();
      }
    });
    server = null;
    createPhantomExecution.mockReset();
    sendTriggerMessage.mockReset();
  });

  async function startMonitor(
    blocks: Block[],
    resumeFromBlock: number | null,
  ): Promise<ReturnType<typeof startServer>> {
    createPhantomExecution.mockImplementation(
      (_wf: string, _src: string, _user: string, key: string) =>
        Promise.resolve({ executionId: `exec:${key}`, alreadyExisted: false }),
    );
    sendTriggerMessage.mockResolvedValue(undefined);
    const node = startServer(blocks);
    server = node.server;
    const port = await node.port;
    monitor = new TxMonitor({
      chain: {
        chainId: 1,
        name: "TestChain",
        defaultPrimaryWss: `ws://127.0.0.1:${port}`,
        defaultFallbackWss: null,
      },
      workflows: [WORKFLOW],
      resumeFromBlock,
    });
    await monitor.start();
    // The subscription is registered once the node has answered it.
    await waitFor(() => node.methods.includes("eth_subscribe"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    return node;
  }

  it("runs once per matching transaction, with decoded args and the receipt status", async () => {
    const now = Math.floor(Date.now() / 1000);
    const blocks = buildChain(
      100,
      100,
      {
        100: [
          tx(1, iface.encodeFunctionData("setX", [OWNER, 7n])),
          tx(2, iface.encodeFunctionData("other", [1n])),
          tx(3, iface.encodeFunctionData("setX", [OWNER, 9n]), "0x0"),
        ],
      },
      () => now,
    );
    const node = await startMonitor(blocks, null);
    node.pushHead(100);
    await waitFor(() => sendTriggerMessage.mock.calls.length === 2);

    const [first, second] = sentMessages();
    expect(first).toMatchObject({
      executionId: `exec:call:wf-call:1:${hashOf("tx", 1)}`,
      workflowId: "wf-call",
      triggerType: "event",
      triggerSource: "call",
      triggerData: {
        chainId: 1,
        blockNumber: 100,
        blockHash: hashOf("block", 100),
        transactionHash: hashOf("tx", 1),
        transactionIndex: 0,
        to: CONTRACT,
        functionName: "setX",
        functionSignature: "setX(address,uint256)",
        args: { amount: { value: "7", type: "uint256" } },
        status: "success",
        gasUsed: "21000",
        logsCount: 1,
      },
    });
    expect(first.triggerData.matches).toHaveLength(1);
    expect(second.triggerData).toMatchObject({
      transactionHash: hashOf("tx", 3),
      status: "reverted",
    });
    expect(node.methods).not.toContain("eth_getBlockByNumber");
  });

  it("after a restart, backfills the missed blocks by parent hash and dispatches each once", async () => {
    const now = Math.floor(Date.now() / 1000);
    const blocks = buildChain(
      200,
      205,
      { 202: [tx(10, iface.encodeFunctionData("setX", [OWNER, 1n]))] },
      () => now,
    );
    const node = await startMonitor(blocks, 200);
    node.pushHead(205);
    await waitFor(() => monitor?.getStatus().lastBlock === 205);

    expect(sentMessages().map((m) => m.triggerData.blockNumber)).toEqual([202]);
    expect(createPhantomExecution).toHaveBeenCalledWith(
      "wf-call",
      "event",
      "user-1",
      `call:wf-call:1:${hashOf("tx", 10)}`,
      { skipIfRunning: false },
    );
    expect(node.methods).not.toContain("eth_getBlockByNumber");
  });

  it("skips blocks older than the backfill bound", async () => {
    const now = Math.floor(Date.now() / 1000);
    const blocks = buildChain(
      300,
      304,
      { 301: [tx(20, iface.encodeFunctionData("setX", [OWNER, 1n]))] },
      (n) => (n <= 302 ? now - 3_600 : now),
    );
    const node = await startMonitor(blocks, 300);
    node.pushHead(304);
    await waitFor(() => monitor?.getStatus().lastBlock === 304);

    expect(sendTriggerMessage).not.toHaveBeenCalled();
    expect(await registry.metrics()).toContain(
      'keeperhub_tx_dispatcher_blocks_skipped_total{chain="TestChain",reason="gap_too_large"} 2',
    );
  });
});
