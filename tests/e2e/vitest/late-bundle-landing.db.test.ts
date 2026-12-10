import "dotenv/config";
import { and, asc, eq } from "drizzle-orm";
import postgres from "postgres";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { WorkflowExecutionStatus } from "../../../lib/errors/execution-status";
import {
  stepOutcomeOf,
  stepPassesOf,
} from "../../../lib/workflow/executor/run-outcome-keys";

vi.mock("server-only", () => ({}));
// tests/setup.ts stubs @/lib/db; these tests must read Postgres.
vi.unmock("@/lib/db");
// The real logger, spied on so a warning can be pinned.
vi.mock("@/lib/logging", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/logging")>();
  return { ...actual, logWarn: vi.fn(actual.logWarn) };
});
// With `unread` on, the reconciler finds no receipt for any hash (no RPC); off, the real lookup.
const receiptLookup = vi.hoisted(() => ({ unread: false }));
vi.mock("@/lib/web3/verify-receipt", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/web3/verify-receipt")>();
  return {
    ...actual,
    verifyExecutionReceipts: (
      ...args: Parameters<typeof actual.verifyExecutionReceipts>
    ) => {
      if (!receiptLookup.unread) {
        return actual.verifyExecutionReceipts(...args);
      }
      const results = args[0].map((entry) => ({
        ...entry,
        verified: false,
        status: "not_found" as const,
        verifiedAt: new Date().toISOString(),
      }));
      return Promise.resolve({ allVerified: false, results });
    },
  };
});

type Receipt = {
  hash: string;
  status: number;
  blockNumber: number;
  gasUsed: bigint;
  gasPrice: bigint;
} | null;

type ChainView = {
  // The pending count; `minedCount` is the mined one, when it differs.
  transactionCount: number;
  minedCount?: number;
  // The mined count at a block, when it depends on the block.
  countAt?: (block: number) => number;
  latestBlock: number;
  mined?: Record<string, number>;
  // The latest block's base fee, when set.
  baseFee?: bigint;
};

// The count at a block tag: the pending count, or the mined count at a block.
const countOf = (view: ChainView, tag?: string | number): number =>
  typeof tag === "number"
    ? (view.countAt?.(tag) ?? view.minedCount ?? view.transactionCount)
    : view.transactionCount;

// Every mined test transaction used 21000 gas at 2 wei.
const GAS_UNITS = BigInt(21_000);
const GAS_PRICE = BigInt(2);
const FEE_WEI = 42_000;

// The sweep's chain: one view behind getRpcProvider, counting receipt reads.
// The coinbase of a block the sweep reads for a paid-revert warning.
const SWEEP_MINER = `0x${"c0".repeat(20)}`;
const sweepChain = vi.hoisted(() => {
  const state = {
    view: { transactionCount: 0, latestBlock: 0 } as {
      transactionCount: number;
      countAt?: (block: number) => number;
      latestBlock: number;
      baseFee?: bigint;
      mined?: Record<string, number>;
    },
    receiptReads: 0,
    nonceReads: 0,
    countTags: [] as unknown[],
    // Runs once inside the next receipt read: a write racing the sweep.
    onReceipt: undefined as undefined | (() => Promise<void>),
    // The first node fails receipt reads, so failover answers them elsewhere.
    receiptsElsewhere: false,
    node: {} as Record<string, unknown>,
    otherNode: {} as Record<string, unknown>,
    // What each endpoint says of a public copy: known, unknown, or an error.
    seen: { primary: false, fallback: false, extra: false } as Record<
      "primary" | "fallback" | "extra",
      boolean | "error"
    >,
    extras: ["https://extra.example"] as string[],
    // The manager failed over to its fallback; or the chain has none.
    failedOver: false,
    noFallback: false,
    // getTransaction reads of a public copy, per endpoint.
    copyReads: { primary: 0, fallback: 0 },
    // Sessions' getTransaction reads on the platform (through failover), and getRpcProvider calls.
    sessionCopyReads: 0,
    platformBuilds: 0,
    // getRpcProvider throws (the chain cannot be set up on the platform), or never answers.
    platformFails: false,
    platformHangs: false,
  };
  const seenOn =
    (endpoint: "primary" | "fallback") =>
    async (h: string): Promise<{ hash: string } | null> => {
      state.copyReads[endpoint] += 1;
      const answer = state.seen[endpoint];
      if (answer === "error") {
        throw new Error("node down");
      }
      return answer ? { hash: h } : null;
    };
  const receipt = async (h: string) => {
    state.receiptReads += 1;
    const race = state.onReceipt;
    state.onReceipt = undefined;
    await race?.();
    const status = state.view.mined?.[h];
    return status === undefined
      ? null
      : {
          hash: h,
          status,
          blockNumber: 500,
          gasUsed: BigInt(21_000),
          gasPrice: BigInt(2),
        };
  };
  state.node = {
    getTransactionCount: async (_address: string, tag?: string | number) => {
      state.nonceReads += 1;
      state.countTags.push(tag);
      return typeof tag === "number" && state.view.countAt
        ? state.view.countAt(tag)
        : state.view.transactionCount;
    },
    getBlockNumber: async () => state.view.latestBlock,
    getBlock: async (tag?: unknown) =>
      typeof tag === "number"
        ? { number: tag, miner: SWEEP_MINER, extraData: "0x6275696c646572" }
        : {
            number: state.view.latestBlock,
            baseFeePerGas: state.view.baseFee ?? null,
          },
    getTransaction: async (h: string) => {
      state.sessionCopyReads += 1;
      const answer = state.seen.primary;
      if (answer === "error") {
        throw new Error("node down");
      }
      return answer ? { hash: h } : null;
    },
    getTransactionReceipt: async (h: string) => {
      if (state.receiptsElsewhere) {
        throw new Error("node down");
      }
      return receipt(h);
    },
  };
  state.otherNode = { getTransactionReceipt: receipt };
  Object.assign(state, {
    primaryNode: { getTransaction: seenOn("primary") },
    fallbackNode: { getTransaction: seenOn("fallback") },
  });
  return state as typeof state & {
    primaryNode: unknown;
    fallbackNode: unknown;
  };
});
// KeeperHub's endpoints for the sweep and the nonce verdicts (the SEND_CHECK scope).
vi.mock("@/lib/rpc/engine", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/rpc/engine")>();
  return {
    ...actual,
    rpc: {
      ...actual.rpc,
      evm: async () => {
        sweepChain.platformBuilds += 1;
        if (sweepChain.platformFails) {
          throw new Error("Chain not found or not enabled");
        }
        if (sweepChain.platformHangs) {
          return await new Promise<never>(() => undefined);
        }
        return { manager: sweepManager() };
      },
    },
  };
});
// The platform's failover manager over sweepChain.
const sweepManager = () => ({
  executeWithFailover: async (
    operation: (provider: unknown) => Promise<unknown>
  ) => {
    try {
      return await operation(sweepChain.node);
    } catch {
      return operation(sweepChain.otherNode);
    }
  },
  // Failed over, the current provider is the fallback.
  getProvider: () =>
    sweepChain.failedOver ? sweepChain.fallbackNode : sweepChain.primaryNode,
  getFallbackProvider: () =>
    sweepChain.noFallback ? null : sweepChain.fallbackNode,
  isCurrentlyUsingFallback: () => sweepChain.failedOver,
  getBroadcastRpcUrls: () => sweepChain.extras,
});
vi.mock("@/lib/web3/extra-broadcast", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/web3/extra-broadcast")>()),
  extraRpcHasTransaction: async () => {
    const answer = sweepChain.seen.extra;
    return answer === "error" ? undefined : answer;
  },
}));

const SKIP =
  !process.env.DATABASE_URL || process.env.SKIP_INFRA_TESTS === "true";
const DATABASE_URL = process.env.DATABASE_URL ?? "";
const PREFIX = `lbl_${Date.now().toString(36)}_`;
const USER_ID = `${PREFIX}user`;
const ORG_ID = `${PREFIX}org`;
const WORKFLOW_ID = `${PREFIX}wf`;
const WALLET = `0x${"ab".repeat(20)}`;
const CHAIN_ID = 1;
const HOUR_MS = 60 * 60 * 1000;

type Db = typeof import("@/lib/db").db;
type Schema = typeof import("@/lib/db/schema");
type Extensions = typeof import("@/lib/db/schema-extensions");
type Nonces = typeof import("@/lib/web3/nonce-manager");
type Late = typeof import("@/lib/web3/bundles/late-landing-sweep");
type InFlightModule = typeof import("@/lib/web3/bundles/in-flight");
let db: Db;
let schema: Schema;
let ext: Extensions;
let nonces: Nonces;
let late: Late;
let history: typeof import("@/lib/web3/bundles/bundle-history");
let inFlight: InFlightModule;
let seq = 0;

const hash = (c: string): string => `0x${c.repeat(64)}`;
const hashOf = (n: number): string => `0x${n.toString(16).padStart(64, "0")}`;

async function cleanup(): Promise<void> {
  const client = postgres(DATABASE_URL, { max: 1 });
  try {
    await client`DELETE FROM pending_transactions WHERE wallet_address = ${WALLET}`;
    await client`DELETE FROM wallet_locks WHERE wallet_address = ${WALLET}`;
    await client`DELETE FROM workflow_execution_logs WHERE execution_id LIKE ${`${PREFIX}%`}`;
    await client`DELETE FROM workflow_executions WHERE workflow_id LIKE ${`${PREFIX}%`}`;
    await client`DELETE FROM workflows WHERE id LIKE ${`${PREFIX}%`}`;
    await client`DELETE FROM org_value_reservations WHERE organization_id LIKE ${`${PREFIX}%`}`;
    await client`DELETE FROM organization_spend_caps WHERE organization_id LIKE ${`${PREFIX}%`}`;
    await client`DELETE FROM organization WHERE id LIKE ${`${PREFIX}%`}`;
    await client`DELETE FROM users WHERE id LIKE ${`${PREFIX}%`}`;
  } finally {
    await client.end();
  }
}

async function run(status: WorkflowExecutionStatus): Promise<string> {
  seq += 1;
  const id = `${PREFIX}run${seq}`;
  await db.insert(schema.workflowExecutions).values({
    id,
    workflowId: WORKFLOW_ID,
    userId: USER_ID,
    status,
    completedAt: new Date(),
  });
  return id;
}

async function executionOf(executionId: string) {
  const [row] = await db
    .select()
    .from(schema.workflowExecutions)
    .where(eq(schema.workflowExecutions.id, executionId));
  return row;
}

async function statusOf(executionId: string): Promise<string | undefined> {
  return (await executionOf(executionId))?.status;
}

async function rowAt(nonce: number) {
  const [row] = await db
    .select()
    .from(ext.pendingTransactions)
    .where(
      and(
        eq(ext.pendingTransactions.walletAddress, WALLET),
        eq(ext.pendingTransactions.chainId, CHAIN_ID),
        eq(ext.pendingTransactions.nonce, nonce)
      )
    );
  return row;
}

async function setRow(
  nonce: number,
  fields: Partial<typeof ext.pendingTransactions.$inferInsert>
): Promise<void> {
  await db
    .update(ext.pendingTransactions)
    .set(fields)
    .where(
      and(
        eq(ext.pendingTransactions.walletAddress, WALLET),
        eq(ext.pendingTransactions.chainId, CHAIN_ID),
        eq(ext.pendingTransactions.nonce, nonce)
      )
    );
}

async function setRun(
  executionId: string,
  fields: Partial<typeof schema.workflowExecutions.$inferInsert>
): Promise<void> {
  await db
    .update(schema.workflowExecutions)
    .set(fields)
    .where(eq(schema.workflowExecutions.id, executionId));
}

async function sweep() {
  return await late.sweepLateBundles(new Date(), Date.now() + 10_000);
}

/** A sweep whose deadline passes after `rows` reads of `method`: each read takes 1 s of a fake clock. */
async function cutSweep(
  rows: number,
  method: "getTransactionCount" | "getTransactionReceipt"
) {
  const realNow = Date.now.bind(Date);
  let skew = 0;
  const clock = vi
    .spyOn(Date, "now")
    .mockImplementation(() => realNow() + skew);
  const node = sweepChain.node as Record<
    string,
    (...args: unknown[]) => Promise<unknown>
  >;
  const original = node[method];
  node[method] = (...args) => {
    skew += 1000;
    return original(...args);
  };
  try {
    return await late.sweepLateBundles(
      new Date(),
      realNow() + rows * 1000 - 500
    );
  } finally {
    node[method] = original;
    clock.mockRestore();
  }
}

/** A session whose receipt reads each take 6 s of a fake clock. */
async function slowSession(executionId: string, view: ChainView) {
  const realNow = Date.now.bind(Date);
  let skew = 0;
  const clock = vi
    .spyOn(Date, "now")
    .mockImplementation(() => realNow() + skew);
  const chain = provider(view);
  const read = chain.getTransactionReceipt;
  chain.getTransactionReceipt = (h: string) => {
    skew += 6000;
    return read(h);
  };
  const manager = new nonces.NonceManager();
  try {
    const { session } = await manager.startSession(
      WALLET,
      CHAIN_ID,
      executionId,
      chain as never
    );
    await manager.endSession(session);
  } finally {
    clock.mockRestore();
  }
  return chain.calls;
}

function provider(view: ChainView, failReceiptRead?: number) {
  const calls = { receipts: 0, getTransaction: 0 };
  return {
    calls,
    getTransactionCount: async (_address: string, tag?: string | number) =>
      countOf(view, tag),
    getBlockNumber: async () => view.latestBlock,
    getBlock: async () => ({
      number: view.latestBlock,
      baseFeePerGas: view.baseFee ?? null,
    }),
    getTransactionReceipt: async (h: string): Promise<Receipt> => {
      calls.receipts += 1;
      if (calls.receipts === failReceiptRead) {
        throw new Error("receipt read failed");
      }
      const status = view.mined?.[h];
      return status === undefined
        ? null
        : {
            hash: h,
            status,
            blockNumber: 500,
            gasUsed: GAS_UNITS,
            gasPrice: GAS_PRICE,
          };
    },
    getTransaction: async () => {
      calls.getTransaction += 1;
      return null;
    },
  };
}

/** A failover manager whose first read (the nonce) is answered by one node and the rest by another. */
function failoverAfterNonce(view: ChainView) {
  const nonceNode = provider(view);
  const otherNode = provider(view);
  let reads = 0;
  return {
    otherNode,
    rpc: {
      executeWithFailover: (operation: (p: unknown) => Promise<unknown>) => {
        reads += 1;
        return operation(reads === 1 ? nonceNode : otherNode);
      },
    },
  };
}

/** A bundle the run recorded at `nonce`, then gave up on (not landed). */
type BundleRunNode = NonNullable<
  import("@/lib/db/schema-extensions").BundleRun["node"]
>;

async function droppedBundle(
  executionId: string,
  nonce: number,
  hashes: string[],
  node?: BundleRunNode
): Promise<void> {
  const manager = new nonces.NonceManager();
  const { session } = await manager.startSession(
    WALLET,
    CHAIN_ID,
    executionId,
    provider({ transactionCount: nonce, latestBlock: 100 }) as never
  );
  await manager.recordBundle(session, nonce, {
    hashes,
    lastTargetBlock: 102,
    ...(node && { node }),
  });
  await manager.markNonceDropped(session, nonce);
  await manager.endSession(session);
}

async function startSession(
  executionId: string,
  view: ChainView,
  failReceiptRead?: number
) {
  const manager = new nonces.NonceManager();
  const chain = provider(view, failReceiptRead);
  const started = await manager.startSession(
    WALLET,
    CHAIN_ID,
    executionId,
    chain as never
  );
  return { manager, chain, ...started };
}

async function settleAt(
  view: ChainView,
  failReceiptRead?: number
): Promise<void> {
  seq += 1;
  const { manager, session } = await startSession(
    `${PREFIX}next${seq}`,
    view,
    failReceiptRead
  );
  await manager.endSession(session);
}

async function logStep(
  executionId: string,
  nodeId: string,
  outputRaw: object,
  extra: {
    nodeType?: string;
    status?: "success" | "error" | "running";
    output?: object;
  } = {}
) {
  await db.insert(schema.workflowExecutionLogs).values({
    executionId,
    nodeId,
    nodeName: "Write Contract",
    nodeType: extra.nodeType ?? "web3/write-contract",
    status: extra.status ?? "success",
    outputRaw,
    ...(extra.output && { output: extra.output }),
  });
}

const NOT_INCLUDED = { route: "bundle", notIncludedReason: "not-picked" };

/** A Write Contract step whose bundle was not included, and its dropped row at `nonce`. */
async function missedStep(
  executionId: string,
  nonce: number,
  hashes: string[],
  nodeId = "write-1"
): Promise<void> {
  await droppedBundle(executionId, nonce, hashes, {
    id: nodeId,
    name: "Write Contract",
  });
  await logStep(executionId, nodeId, NOT_INCLUDED);
}

/** Each log row's shown outcome in log order, as the Runs panel reads it: passes from all the run's rows. */
async function labelsOf(executionId: string): Promise<(string | undefined)[]> {
  const execution = await executionOf(executionId);
  const rows = await db
    .select()
    .from(schema.workflowExecutionLogs)
    .where(eq(schema.workflowExecutionLogs.executionId, executionId))
    .orderBy(asc(schema.workflowExecutionLogs.startedAt));
  const passesOf = stepPassesOf(rows);
  return rows.map((row) =>
    stepOutcomeOf(
      {
        nodeId: row.nodeId,
        nodeType: row.nodeType,
        status: row.status,
        output: row.outputRaw,
        iterationIndex: row.iterationIndex,
        passes: passesOf(row),
      },
      execution
    )
  );
}

describe.skipIf(SKIP)("late landing of a not landed bundle", () => {
  beforeAll(async () => {
    await cleanup();
    vi.resetModules();
    ({ db } = await import("@/lib/db"));
    schema = await import("@/lib/db/schema");
    ext = await import("@/lib/db/schema-extensions");
    nonces = await import("@/lib/web3/nonce-manager");
    late = await import("@/lib/web3/bundles/late-landing-sweep");
    history = await import("@/lib/web3/bundles/bundle-history");
    inFlight = await import("@/lib/web3/bundles/in-flight");
    await db.insert(schema.users).values({
      id: USER_ID,
      name: "late bundle owner",
      email: `${PREFIX}@late.test`,
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(schema.organization).values({
      id: ORG_ID,
      name: "Late",
      slug: ORG_ID.replaceAll("_", "-"),
      createdAt: new Date(),
    });
    await db.insert(schema.workflows).values({
      id: WORKFLOW_ID,
      name: WORKFLOW_ID,
      userId: USER_ID,
      organizationId: ORG_ID,
      nodes: [],
      edges: [],
    });
  }, 60_000);

  beforeEach(async () => {
    sweepChain.view = { transactionCount: 0, latestBlock: 0 };
    sweepChain.receiptReads = 0;
    sweepChain.nonceReads = 0;
    sweepChain.countTags = [];
    sweepChain.onReceipt = undefined;
    sweepChain.receiptsElsewhere = false;
    sweepChain.seen = { primary: false, fallback: false, extra: false };
    sweepChain.extras = ["https://extra.example"];
    sweepChain.failedOver = false;
    sweepChain.noFallback = false;
    sweepChain.copyReads = { primary: 0, fallback: 0 };
    sweepChain.sessionCopyReads = 0;
    sweepChain.platformBuilds = 0;
    sweepChain.platformFails = false;
    sweepChain.platformHangs = false;
    receiptLookup.unread = false;
    await db
      .delete(ext.pendingTransactions)
      .where(eq(ext.pendingTransactions.walletAddress, WALLET));
  });

  afterAll(async () => {
    await cleanup();
  });

  describe("session start", () => {
    it("confirms a dropped bundle mined later, re-settles its run and names the hash on it", async () => {
      const bundleRun = await run("not_landed");
      await missedStep(bundleRun, 7, [hash("1"), hash("2")]);

      await settleAt({
        transactionCount: 8,
        latestBlock: 600,
        mined: { [hash("2")]: 1 },
      });

      expect(await rowAt(7)).toMatchObject({
        status: "confirmed",
        txHash: hash("2"),
      });
      const execution = await executionOf(bundleRun);
      expect(execution?.status).toBe("success");
      expect(execution?.transactionHashes).toEqual([
        expect.objectContaining({
          hash: hash("2"),
          nodeId: "write-1",
          nodeName: "Write Contract",
          chainId: CHAIN_ID,
          verified: true,
          receiptStatus: "success",
          blockNumber: 500,
          gasUsed: "21000",
        }),
      ]);
      expect(execution?.gasUsedWei).toBe(String(FEE_WEI));
    });

    it("confirms a bundle left pending as not-checked straight from pending, and re-settles its run", async () => {
      const bundleRun = await run("not_landed");
      // The step could not decide: the row stays pending, never dropped.
      const manager = new nonces.NonceManager();
      const { session } = await manager.startSession(
        WALLET,
        CHAIN_ID,
        bundleRun,
        provider({ transactionCount: 7, latestBlock: 100 }) as never
      );
      await manager.recordBundle(session, 7, {
        hashes: [hash("1"), hash("2")],
        lastTargetBlock: 102,
        node: { id: "write-1", name: "Write Contract" },
      });
      await manager.endSession(session);
      await logStep(bundleRun, "write-1", {
        route: "bundle",
        notIncludedReason: "not-checked",
      });
      expect((await rowAt(7))?.status).toBe("pending");

      await settleAt({
        transactionCount: 8,
        latestBlock: 600,
        mined: { [hash("1")]: 1 },
      });

      expect(await rowAt(7)).toMatchObject({
        status: "confirmed",
        txHash: hash("1"),
      });
      const execution = await executionOf(bundleRun);
      expect(execution?.status).toBe("success");
      expect(execution?.error).toBeNull();
    });

    it("marks a dropped bundle replaced when the nonce's own endpoint finds no hash; the run stays not landed", async () => {
      const bundleRun = await run("not_landed");
      await droppedBundle(bundleRun, 7, [hash("1")]);
      await setRow(7, { submittedAt: new Date(Date.now() - 11 * 60_000) });

      await settleAt({ transactionCount: 8, latestBlock: 600 });

      expect((await rowAt(7))?.status).toBe("replaced");
      expect(await statusOf(bundleRun)).toBe("not_landed");
    });

    /** A session whose reads go through the user's own RPC showing `view`; verdicts read the platform (sweepChain). */
    async function settleThroughUserRpc(view: ChainView): Promise<void> {
      const node = provider(view);
      const manager = new nonces.NonceManager();
      seq += 1;
      const { session } = await manager.startSession(
        WALLET,
        CHAIN_ID,
        `${PREFIX}user${seq}`,
        {
          executeWithFailover: (operation: (p: unknown) => Promise<unknown>) =>
            operation(node),
          usesUserRpc: () => true,
        } as never
      );
      await manager.endSession(session);
    }

    it("under own RPC only, the verdicts read the organization's endpoints and never build KeeperHub's", async () => {
      const bundleRun = await run("not_landed");
      await droppedBundle(bundleRun, 7, [hash("1")]);
      await setRow(7, { submittedAt: new Date(Date.now() - 11 * 60_000) });
      const node = provider({
        transactionCount: 8,
        latestBlock: 600,
        mined: { [hash("1")]: 1 },
      });
      const manager = new nonces.NonceManager();
      seq += 1;
      const builds = sweepChain.platformBuilds;
      const { session } = await manager.startSession(
        WALLET,
        CHAIN_ID,
        `${PREFIX}own${seq}`,
        {
          executeWithFailover: (operation: (p: unknown) => Promise<unknown>) =>
            operation(node),
          usesUserRpc: () => true,
          ownRpcOnly: () => true,
        } as never
      );
      await manager.endSession(session);
      expect(sweepChain.platformBuilds).toBe(builds);
      expect(await rowAt(7)).toMatchObject({
        status: "confirmed",
        txHash: hash("1"),
      });
    });

    it("a user's RPC that hides a landing cannot mark the bundle replaced: the platform's receipt confirms it", async () => {
      const bundleRun = await run("not_landed");
      await droppedBundle(bundleRun, 7, [hash("1")]);
      await setRow(7, { submittedAt: new Date(Date.now() - 11 * 60_000) });
      // The platform sees the landing; the user's RPC shows the nonce used and no receipt.
      sweepChain.view = {
        transactionCount: 8,
        latestBlock: 600,
        mined: { [hash("1")]: 1 },
      };
      await settleThroughUserRpc({ transactionCount: 8, latestBlock: 600 });
      expect(await rowAt(7)).toMatchObject({
        status: "confirmed",
        txHash: hash("1"),
      });
    });

    it("when the platform's endpoints cannot be set up, a bundle row needing a verdict waits and the session goes on", async () => {
      const bundleRun = await run("not_landed");
      const manager = new nonces.NonceManager();
      const { session } = await manager.startSession(
        WALLET,
        CHAIN_ID,
        bundleRun,
        provider({ transactionCount: 7, latestBlock: 100 }) as never
      );
      await manager.recordBundle(session, 7, {
        hashes: [hash("1")],
        lastTargetBlock: 102,
        node: { id: "write-1", name: "Write Contract" },
      });
      await manager.endSession(session);
      sweepChain.platformFails = true;
      await settleThroughUserRpc({ transactionCount: 8, latestBlock: 600 });
      expect(sweepChain.platformBuilds).toBeGreaterThan(0);
      expect((await rowAt(7))?.status).toBe("pending");
    });

    it("a user's RPC that reports the nonce used cannot mark the bundle replaced while the platform's count has not passed it", async () => {
      const bundleRun = await run("not_landed");
      await droppedBundle(bundleRun, 7, [hash("1")]);
      await setRow(7, { submittedAt: new Date(Date.now() - 11 * 60_000) });
      sweepChain.view = { transactionCount: 7, latestBlock: 600 };
      await settleThroughUserRpc({ transactionCount: 9, latestBlock: 600 });
      expect((await rowAt(7))?.status).toBe("dropped");
      // Its own receipts were read on the platform, never on the user's RPC alone.
      expect(sweepChain.nonceReads).toBeGreaterThan(0);
    });

    it("a user's RPC that shows a landing the platform does not see cannot confirm the bundle with it", async () => {
      const bundleRun = await run("not_landed");
      await droppedBundle(bundleRun, 7, [hash("1")]);
      sweepChain.view = { transactionCount: 7, latestBlock: 600 };
      await settleThroughUserRpc({
        transactionCount: 8,
        latestBlock: 600,
        mined: { [hash("1")]: 1 },
      });
      expect((await rowAt(7))?.status).toBe("dropped");
      expect(await statusOf(bundleRun)).toBe("not_landed");
    });

    it("leaves a dropped bundle dropped when its nonce passed only in the last few blocks", async () => {
      const bundleRun = await run("not_landed");
      await missedStep(bundleRun, 7, [hash("1")]);

      // Mined at the head; a node a block behind answers the receipt read with none.
      await settleAt({
        transactionCount: 8,
        countAt: (block) => (block >= 598 ? 8 : 7),
        latestBlock: 600,
      });

      expect((await rowAt(7))?.status).toBe("dropped");
      expect(await statusOf(bundleRun)).toBe("not_landed");
    });

    it("leaves a dropped bundle dropped when another endpoint answered the receipt reads", async () => {
      const bundleRun = await run("not_landed");
      await droppedBundle(bundleRun, 7, [hash("1")]);

      const { rpc } = failoverAfterNonce({
        transactionCount: 8,
        latestBlock: 600,
      });
      const manager = new nonces.NonceManager();
      const { session } = await manager.startSession(
        WALLET,
        CHAIN_ID,
        `${PREFIX}lagging`,
        rpc as never
      );
      await manager.endSession(session);

      expect((await rowAt(7))?.status).toBe("dropped");
      expect(await statusOf(bundleRun)).toBe("not_landed");
    });

    it("ends the run as error when the late landing reverted", async () => {
      const bundleRun = await run("not_landed");
      await droppedBundle(bundleRun, 7, [hash("1")]);

      await settleAt({
        transactionCount: 8,
        latestBlock: 600,
        mined: { [hash("1")]: 0 },
      });

      expect((await rowAt(7))?.status).toBe("confirmed");
      const execution = await executionOf(bundleRun);
      expect(execution).toMatchObject({
        status: "error",
        errorType: "user",
        errorCategory: "transaction",
      });
      expect(execution?.error).toContain("mined later and reverted");
      expect(execution?.error).toContain(hash("1"));
    });

    it("a late landing of a reverted bundle transaction counts a paid revert and logs the block's miner, once", async () => {
      const { logWarn } = await import("@/lib/logging");
      const { bundlePaidRevertsTotal } = await import(
        "@/lib/metrics/collectors/prometheus"
      );
      const counted = async (): Promise<number> =>
        (await bundlePaidRevertsTotal.get()).values.find(
          (value) => value.labels.chain_id === String(CHAIN_ID)
        )?.value ?? 0;
      const warned = () =>
        vi
          .mocked(logWarn)
          .mock.calls.filter(
            ([message, labels]) =>
              message ===
                "[Bundle] A bundle transaction was mined although it reverts" &&
              (labels as Record<string, string>)?.tx_hash === hash("1")
          );
      const before = await counted();
      // Other tests log for the same hash: only this test's warnings count.
      const warnedBefore = warned().length;
      const bundleRun = await run("not_landed");
      await droppedBundle(bundleRun, 7, [hash("1")]);
      sweepChain.view = {
        transactionCount: 8,
        latestBlock: 600,
        mined: { [hash("1")]: 0 },
      };
      await sweep();
      await sweep();
      expect((await rowAt(7))?.status).toBe("confirmed");
      expect(await counted()).toBe(before + 1);
      expect(warned()).toHaveLength(warnedBefore + 1);
      expect(warned().at(-1)?.[1]).toMatchObject({
        block_number: "500",
        miner: SWEEP_MINER,
        extra_data: "0x6275696c646572",
      });
    });

    it("a late landing of a reverted public copy is no builder's paid revert", async () => {
      const { bundlePaidRevertsTotal } = await import(
        "@/lib/metrics/collectors/prometheus"
      );
      const counted = async (): Promise<number> =>
        (await bundlePaidRevertsTotal.get()).values.find(
          (value) => value.labels.chain_id === String(CHAIN_ID)
        )?.value ?? 0;
      const before = await counted();
      const bundleRun = await run("not_landed");
      await droppedBundle(bundleRun, 7, [hash("1"), hash("2")]);
      await setRow(7, {
        bundleRuns: (await rowAt(7))?.bundleRuns.map((entry) => ({
          ...entry,
          public: {
            hash: hash("1").toUpperCase().replace("0X", "0x"),
            kind: "fallback" as const,
            at: Date.now(),
          },
        })),
      });
      sweepChain.view = {
        transactionCount: 8,
        latestBlock: 600,
        mined: { [hash("1")]: 0 },
      };
      await sweep();
      expect((await rowAt(7))?.status).toBe("confirmed");
      expect(await counted()).toBe(before);
    });

    it("drops a closed-window bundle row without a mempool read, even when a fallback endpoint answered", async () => {
      const bundleRun = await run("running");
      const manager = new nonces.NonceManager();
      const first = await manager.startSession(
        WALLET,
        CHAIN_ID,
        bundleRun,
        provider({ transactionCount: 7, latestBlock: 100 }) as never
      );
      await manager.recordBundle(first.session, 7, {
        hashes: [hash("1"), hash("2")],
        lastTargetBlock: 102,
      });
      await manager.endSession(first.session);

      const { rpc, otherNode } = failoverAfterNonce({
        transactionCount: 7,
        latestBlock: 110,
      });
      const next = await manager.startSession(
        WALLET,
        CHAIN_ID,
        `${PREFIX}after_window`,
        rpc as never
      );

      expect((await rowAt(7))?.status).toBe("dropped");
      expect(otherNode.calls.getTransaction).toBe(0);
      expect(next.session.currentNonce).toBe(7);
      await manager.endSession(next.session);
    });
  });

  describe("history across reuse", () => {
    it("keeps the bundle's hashes on reuse; its late landing re-settles the bundle run, not the new one", async () => {
      const bundleRun = await run("not_landed");
      await missedStep(bundleRun, 7, [hash("1"), hash("2")]);

      const nextRun = await run("running");
      const next = await startSession(nextRun, {
        transactionCount: 7,
        latestBlock: 600,
      });
      expect(next.session.currentNonce).toBe(7);
      await next.manager.recordTransaction(next.session, 7, hash("9"));
      expect(await rowAt(7)).toMatchObject({
        txHash: hash("9"),
        lastTargetBlock: null,
        bundleRuns: [
          {
            executionId: bundleRun,
            hashes: [hash("1"), hash("2")],
            signedAt: expect.any(Number),
            node: { id: "write-1", name: "Write Contract" },
          },
        ],
        executionId: nextRun,
      });
      await next.manager.endSession(next.session);

      await settleAt({
        transactionCount: 8,
        latestBlock: 700,
        mined: { [hash("1")]: 1 },
      });

      expect(await rowAt(7)).toMatchObject({
        status: "confirmed",
        txHash: hash("1"),
      });
      expect(await statusOf(bundleRun)).toBe("success");
      expect(await statusOf(nextRun)).toBe("running");
    });

    it("a normal send that reused a dropped bundle's nonce and reverted is no bundle's paid revert", async () => {
      const { logWarn } = await import("@/lib/logging");
      const { bundlePaidRevertsTotal } = await import(
        "@/lib/metrics/collectors/prometheus"
      );
      const counted = async (): Promise<number> =>
        (await bundlePaidRevertsTotal.get()).values.find(
          (value) => value.labels.chain_id === String(CHAIN_ID)
        )?.value ?? 0;
      const warned = () =>
        vi
          .mocked(logWarn)
          .mock.calls.filter(
            ([message, labels]) =>
              message ===
                "[Bundle] A bundle transaction was mined although it reverts" &&
              (labels as Record<string, string>)?.tx_hash === hash("9")
          ).length;
      const before = await counted();
      const warnedBefore = warned();
      const bundleRun = await run("not_landed");
      await missedStep(bundleRun, 7, [hash("1"), hash("2")]);
      const nextRun = await run("running");
      const next = await startSession(nextRun, {
        transactionCount: 7,
        latestBlock: 600,
      });
      await next.manager.recordTransaction(next.session, 7, hash("9"));
      await next.manager.endSession(next.session);

      // The normal send is mined and reverts (its step threw before confirming the row).
      await settleAt({
        transactionCount: 8,
        latestBlock: 700,
        mined: { [hash("9")]: 0 },
      });

      expect(await rowAt(7)).toMatchObject({
        status: "confirmed",
        txHash: hash("9"),
      });
      expect(await counted()).toBe(before);
      expect(warned()).toBe(warnedBefore);
      expect(await statusOf(bundleRun)).toBe("not_landed");
    });

    it("prunes entries older than a day by their own age, however recently the row was reused", async () => {
      const bundleRun = await run("not_landed");
      await droppedBundle(bundleRun, 7, [hash("1")]);
      const row = await rowAt(7);
      await db
        .update(ext.pendingTransactions)
        .set({
          bundleRuns: (row?.bundleRuns ?? []).map((entry) => ({
            ...entry,
            signedAt: Date.now() - 25 * HOUR_MS,
          })),
        })
        .where(eq(ext.pendingTransactions.walletAddress, WALLET));

      const next = await startSession(`${PREFIX}fresh`, {
        transactionCount: 7,
        latestBlock: 600,
      });
      await next.manager.recordTransaction(next.session, 7, hash("9"));
      expect(await rowAt(7)).toMatchObject({ bundleRuns: [] });
      await next.manager.endSession(next.session);
    });

    it("caps the history when one nonce is reused 50 times; a recent entry still re-settles", async () => {
      const runs: string[] = [];
      for (let i = 0; i < 50; i += 1) {
        const id = await run("not_landed");
        runs.push(id);
        await missedStep(id, 7, [hashOf(i * 2 + 1), hashOf(i * 2 + 2)]);
      }

      const row = await rowAt(7);
      expect(row?.bundleRuns).toHaveLength(20);
      expect(row?.bundleRuns.at(0)?.executionId).toBe(runs[30]);
      expect(row?.bundleRuns.at(-1)?.executionId).toBe(runs[49]);

      // Nothing mined at 7 yet: only the current bundle's hashes are read.
      const idle = await startSession(`${PREFIX}idle`, {
        transactionCount: 7,
        latestBlock: 600,
      });
      expect(idle.chain.calls.receipts).toBe(0);
      await idle.manager.endSession(idle.session);

      const recent = runs[45] ?? "";
      const after = await startSession(`${PREFIX}landed`, {
        transactionCount: 8,
        latestBlock: 700,
        mined: { [hashOf(45 * 2 + 2)]: 1 },
      });
      // Newest first: runs 49..45, two hashes each, the mined one last.
      expect(after.chain.calls.receipts).toBeLessThanOrEqual(1 + 5 * 2);
      await after.manager.endSession(after.session);

      expect(await statusOf(recent)).toBe("success");
      expect(await statusOf(runs[44] ?? "")).toBe("not_landed");
    });

    it("reads only the current bundle's hashes when its window closes", async () => {
      const old = await run("not_landed");
      await droppedBundle(old, 7, [hash("1"), hash("2")]);
      const current = await run("running");
      const manager = new nonces.NonceManager();
      const first = await manager.startSession(
        WALLET,
        CHAIN_ID,
        current,
        provider({ transactionCount: 7, latestBlock: 100 }) as never
      );
      await manager.recordBundle(first.session, 7, {
        hashes: [hash("3"), hash("4")],
        lastTargetBlock: 102,
      });
      await manager.endSession(first.session);

      const next = await startSession(`${PREFIX}closed`, {
        transactionCount: 7,
        latestBlock: 110,
      });
      expect(next.chain.calls.receipts).toBe(2);
      expect((await rowAt(7))?.status).toBe("dropped");
      await next.manager.endSession(next.session);
    });
  });

  describe("re-settle rules", () => {
    it("two bundle writes: the first landing late leaves the run not landed while the second has not", async () => {
      const bundleRun = await run("not_landed");
      // Nonce 8 first: a session at chain nonce 8 would settle the row at 7.
      await missedStep(bundleRun, 8, [hash("2")], "write-2");
      await missedStep(bundleRun, 7, [hash("1")]);
      await setRow(8, { submittedAt: new Date(Date.now() - 11 * 60_000) });

      // Something else took nonce 8; 7 is the late landing.
      await settleAt({
        transactionCount: 9,
        latestBlock: 600,
        mined: { [hash("1")]: 1 },
      });

      expect((await rowAt(7))?.status).toBe("confirmed");
      expect((await rowAt(8))?.status).toBe("replaced");
      const execution = await executionOf(bundleRun);
      expect(execution?.status).toBe("not_landed");
      // The late step's hash and fee are written; the reason no longer says no gas was paid.
      expect(execution?.transactionHashes).toEqual([
        expect.objectContaining({
          hash: hash("1"),
          nodeId: "write-1",
          receiptStatus: "success",
        }),
      ]);
      expect(execution?.gasUsedWei).toBe(String(FEE_WEI));
      expect(execution?.error).toContain("mined later and paid gas");
      expect(execution?.error).not.toContain("No gas is paid");

      // Settling again adds no hash or fee twice.
      const { settleRun } = await import("@/lib/web3/bundles/late-landing");
      await settleRun(bundleRun, async () => null);
      const again = await executionOf(bundleRun);
      expect(again?.transactionHashes).toHaveLength(1);
      expect(again?.gasUsedWei).toBe(String(FEE_WEI));
    });

    it("two bundle writes: the run becomes a success once both landed", async () => {
      const bundleRun = await run("not_landed");
      // Nonce 8 first: a session at chain nonce 8 would settle the row at 7.
      await missedStep(bundleRun, 8, [hash("2")], "write-2");
      await missedStep(bundleRun, 7, [hash("1")]);

      await settleAt({
        transactionCount: 9,
        latestBlock: 600,
        mined: { [hash("1")]: 1, [hash("2")]: 1 },
      });

      const execution = await executionOf(bundleRun);
      expect(execution?.status).toBe("success");
      expect(
        execution?.transactionHashes.map((entry) => entry.hash).sort()
      ).toEqual([hash("1"), hash("2")]);
      expect(execution?.gasUsedWei).toBe(String(2 * FEE_WEI));
    });

    it("two bundle writes, one landed and one reverted: error, both hashes with their receipts, both fees", async () => {
      const bundleRun = await run("not_landed");
      await missedStep(bundleRun, 8, [hash("2")], "write-2");
      await missedStep(bundleRun, 7, [hash("1")]);

      await settleAt({
        transactionCount: 9,
        latestBlock: 600,
        mined: { [hash("1")]: 1, [hash("2")]: 0 },
      });

      const execution = await executionOf(bundleRun);
      expect(execution?.status).toBe("error");
      expect(execution?.error).toContain(hash("2"));
      expect(
        Object.fromEntries(
          (execution?.transactionHashes ?? []).map((entry) => [
            entry.nodeId,
            entry.receiptStatus,
          ])
        )
      ).toEqual({ "write-1": "success", "write-2": "reverted" });
      expect(execution?.gasUsedWei).toBe(String(2 * FEE_WEI));
    });

    it("a late revert after another step already landed late writes both, with both fees", async () => {
      const bundleRun = await run("not_landed");
      await missedStep(bundleRun, 8, [hash("2")], "write-2");
      await missedStep(bundleRun, 7, [hash("1")]);

      // Nonce 7 lands first; the run waits for nonce 8.
      await settleAt({
        transactionCount: 8,
        latestBlock: 600,
        mined: { [hash("1")]: 1 },
      });
      expect(await statusOf(bundleRun)).toBe("not_landed");

      await settleAt({
        transactionCount: 9,
        latestBlock: 601,
        mined: { [hash("1")]: 1, [hash("2")]: 0 },
      });

      const execution = await executionOf(bundleRun);
      expect(execution?.status).toBe("error");
      expect(
        Object.fromEntries(
          (execution?.transactionHashes ?? []).map((entry) => [
            entry.nodeId,
            entry.receiptStatus,
          ])
        )
      ).toEqual({ "write-1": "success", "write-2": "reverted" });
      expect(execution?.gasUsedWei).toBe(String(2 * FEE_WEI));
    });

    it.each([
      [1, "success"],
      [0, "reverted"],
    ] as const)(
      "a landing after a late revert ended the run is added (receipt %s), once; the run stays error",
      async (receipt, receiptStatus) => {
        const bundleRun = await run("not_landed");
        await missedStep(bundleRun, 8, [hash("2")], "write-2");
        await missedStep(bundleRun, 7, [hash("1")]);

        // Nonce 7 reverts first and ends the run; nonce 8 lands after.
        await settleAt({
          transactionCount: 8,
          latestBlock: 600,
          mined: { [hash("1")]: 0 },
        });
        expect(await statusOf(bundleRun)).toBe("error");
        expect(await executionOf(bundleRun)).toMatchObject({
          gasUsedWei: String(FEE_WEI),
        });

        const view = {
          transactionCount: 9,
          latestBlock: 601,
          mined: { [hash("1")]: 0, [hash("2")]: receipt },
        };
        await settleAt(view);
        sweepChain.view = view;
        const again = await sweep();

        expect(again.runsChecked).toBe(0);
        const execution = await executionOf(bundleRun);
        expect(execution?.status).toBe("error");
        expect(execution?.error).toContain(hash("1"));
        expect(
          Object.fromEntries(
            (execution?.transactionHashes ?? []).map((entry) => [
              entry.nodeId,
              entry.receiptStatus,
            ])
          )
        ).toEqual({ "write-1": "reverted", "write-2": receiptStatus });
        expect(execution?.gasUsedWei).toBe(String(2 * FEE_WEI));
      }
    );

    it("the sweep adds a landing confirmed after a late revert ended the run, once", async () => {
      const bundleRun = await run("not_landed");
      await missedStep(bundleRun, 8, [hash("2")], "write-2");
      await missedStep(bundleRun, 7, [hash("1")]);
      await settleAt({
        transactionCount: 8,
        latestBlock: 600,
        mined: { [hash("1")]: 0 },
      });
      expect(await statusOf(bundleRun)).toBe("error");

      // Confirmed by a session whose settle did not finish.
      await setRow(8, { status: "confirmed", confirmedAt: new Date() });
      sweepChain.view = {
        transactionCount: 9,
        latestBlock: 600,
        mined: { [hash("1")]: 0, [hash("2")]: 1 },
      };
      const first = await sweep();
      const second = await sweep();

      expect(first.runsChecked).toBe(1);
      expect(second.runsChecked).toBe(0);
      const execution = await executionOf(bundleRun);
      expect(execution?.status).toBe("error");
      expect(
        execution?.transactionHashes.map((entry) => entry.hash).sort()
      ).toEqual([hash("1"), hash("2")]);
      expect(execution?.gasUsedWei).toBe(String(2 * FEE_WEI));
    });

    it("a plain error run takes no late landing", async () => {
      const bundleRun = await run("error");
      await missedStep(bundleRun, 7, [hash("1")]);
      await setRow(7, { status: "confirmed", confirmedAt: new Date() });
      sweepChain.view = {
        transactionCount: 8,
        latestBlock: 600,
        mined: { [hash("1")]: 1 },
      };

      const result = await sweep();

      expect(result.runsChecked).toBe(0);
      const execution = await executionOf(bundleRun);
      expect(execution?.transactionHashes ?? []).toEqual([]);
      expect(execution?.gasUsedWei).toBeNull();
    });

    it("a run with a step skipped behind a bundle in flight stays not landed", async () => {
      const bundleRun = await run("not_landed");
      await missedStep(bundleRun, 7, [hash("1")]);
      await logStep(bundleRun, "write-2", { route: "skipped-in-flight" });

      await settleAt({
        transactionCount: 8,
        latestBlock: 600,
        mined: { [hash("1")]: 1 },
      });

      expect((await rowAt(7))?.status).toBe("confirmed");
      expect(await statusOf(bundleRun)).toBe("not_landed");
    });

    it("a run with more not-included steps than bundle rows stays not landed", async () => {
      const bundleRun = await run("not_landed");
      await missedStep(bundleRun, 7, [hash("1")]);
      await logStep(bundleRun, "write-2", NOT_INCLUDED);

      await settleAt({
        transactionCount: 8,
        latestBlock: 600,
        mined: { [hash("1")]: 1 },
      });

      expect(await statusOf(bundleRun)).toBe("not_landed");
    });
  });

  describe("a resumed step's early replay check, before its refusals", () => {
    it("finds a landing on a row another run took over, from this step's earlier attempt in the logs", async () => {
      const { sentBundleResult } = await import(
        "@/plugins/web3/steps/write-contract-bundle"
      );
      const bundleRun = await run("running");
      await missedStep(bundleRun, 7, [hash("1")]);
      // Another run takes the dropped nonce (the row now names it), then the bundle's hash is mined there.
      const other = await run("running");
      const next = await startSession(other, {
        transactionCount: 7,
        latestBlock: 600,
      });
      await next.manager.recordTransaction(next.session, 7, hash("9"));
      await next.manager.endSession(next.session);
      await settleAt({
        transactionCount: 8,
        latestBlock: 700,
        mined: { [hash("1")]: 1 },
      });
      expect(await rowAt(7)).toMatchObject({
        status: "confirmed",
        txHash: hash("1"),
        executionId: other,
      });
      const write = (readWallet: () => Promise<string>) => ({
        route: {
          mode: "bundle" as const,
          workflowId: WORKFLOW_ID,
          executionId: bundleRun,
          node: { id: "write-1", name: "Write Contract" },
        },
        chainId: CHAIN_ID,
        organizationId: ORG_ID,
        readWallet,
        rpcManager: {
          executeWithFailover: async (
            operation: (provider: unknown) => Promise<unknown>
          ) =>
            await operation({
              getTransactionReceipt: async () => ({
                hash: hash("1"),
                status: 1,
                blockNumber: 650,
                gasUsed: GAS_UNITS,
                gasPrice: GAS_PRICE,
              }),
            }),
        } as never,
        traceExecuted: async () => undefined,
        contractAddress: `0x${"cc".repeat(20)}`,
        parsedAbi: ["function kick()"],
        abiFunction: "kick",
        gas: {},
      });
      // The first attempt only: no earlier attempt, so no wallet read and nothing found.
      const readWallet = vi.fn(async () => WALLET);
      expect(await sentBundleResult(write(readWallet))).toBeUndefined();
      expect(readWallet).not.toHaveBeenCalled();
      // The resumed attempt logs its own row: the earlier one sends the check on, and it finds the landing.
      await logStep(bundleRun, "write-1", {}, { status: "running" });
      expect(await sentBundleResult(write(readWallet))).toMatchObject({
        success: true,
        included: true,
        transactionHash: hash("1"),
      });
      expect(readWallet).toHaveBeenCalledTimes(1);
    });
  });

  describe("the early replay check's filters", () => {
    const earlyWrite = (
      executionId: string,
      options: { chainId?: number; iterationIndex?: number } = {}
    ) => ({
      route: {
        mode: "bundle" as const,
        workflowId: WORKFLOW_ID,
        executionId,
        node: {
          id: "write-1",
          name: "Write Contract",
          ...(options.iterationIndex !== undefined && {
            iterationIndex: options.iterationIndex,
          }),
        },
      },
      chainId: options.chainId ?? CHAIN_ID,
      organizationId: ORG_ID,
      readWallet: async () => WALLET,
      rpcManager: {
        executeWithFailover: () => Promise.reject(new Error("no RPC here")),
      } as never,
      traceExecuted: async () => undefined,
      contractAddress: `0x${"cc".repeat(20)}`,
      parsedAbi: ["function kick()"],
      abiFunction: "kick",
      gas: {},
    });

    it("reads the recorded wallet only on its own chain", async () => {
      const { sentBundleResult } = await import(
        "@/plugins/web3/steps/write-contract-bundle"
      );
      const bundleRun = await run("running");
      const pending = await startSession(bundleRun, {
        transactionCount: 7,
        latestBlock: 100,
      });
      await pending.manager.recordBundle(pending.session, 7, {
        hashes: [hash("1")],
        lastTargetBlock: 102,
        node: { id: "write-1", name: "Write Contract" },
      });
      await pending.manager.endSession(pending.session);
      // Its own chain: the pending bundle is found (not checked without an RPC).
      expect(await sentBundleResult(earlyWrite(bundleRun))).toMatchObject({
        included: false,
        notIncludedReason: "not-checked",
      });
      // Another chain: no row there, and a first attempt: nothing to replay.
      expect(
        await sentBundleResult(earlyWrite(bundleRun, { chainId: 999_001 }))
      ).toBeUndefined();
    });

    it("counts earlier attempts of the same For Each iteration only", async () => {
      const { sentBundleResult } = await import(
        "@/plugins/web3/steps/write-contract-bundle"
      );
      const bundleRun = await run("running");
      for (const iterationIndex of [0, 1]) {
        await db.insert(schema.workflowExecutionLogs).values({
          executionId: bundleRun,
          nodeId: "write-1",
          nodeName: "Write Contract",
          nodeType: "web3/write-contract",
          status: "running",
          iterationIndex,
          forEachNodeId: "loop-1",
        });
      }
      const readWallet = vi.fn(async () => WALLET);
      // One row per iteration: neither has an earlier attempt, so no wallet read.
      for (const iterationIndex of [0, 1, 2]) {
        expect(
          await sentBundleResult({
            ...earlyWrite(bundleRun, { iterationIndex }),
            readWallet,
          })
        ).toBeUndefined();
      }
      expect(readWallet).not.toHaveBeenCalled();
      // A second row of iteration 1: its earlier attempt sends the check on.
      await db.insert(schema.workflowExecutionLogs).values({
        executionId: bundleRun,
        nodeId: "write-1",
        nodeName: "Write Contract",
        nodeType: "web3/write-contract",
        status: "running",
        iterationIndex: 1,
        forEachNodeId: "loop-1",
      });
      await sentBundleResult({
        ...earlyWrite(bundleRun, { iterationIndex: 1 }),
        readWallet,
      });
      expect(readWallet).toHaveBeenCalledTimes(1);
    });
  });

  describe("replay of a step that sent its bundle", () => {
    const record = async (executionId: string, nodeId: string) => {
      const manager = new nonces.NonceManager();
      const { session } = await manager.startSession(
        WALLET,
        CHAIN_ID,
        executionId,
        provider({ transactionCount: 7, latestBlock: 100 }) as never
      );
      await manager.recordBundle(session, 7, {
        hashes: [hash("1"), hash("2")],
        lastTargetBlock: 102,
        workflowId: WORKFLOW_ID,
        node: { id: nodeId, name: "Write Contract", iterationIndex: 0 },
      });
      await manager.endSession(session);
    };
    const check = (executionId: string, nodeId: string, iterationIndex = 0) =>
      inFlight.bundleInFlight({
        workflowId: WORKFLOW_ID,
        chainId: CHAIN_ID,
        walletAddress: WALLET.toUpperCase().replace("0X", "0x"),
        step: { executionId, nodeId, iterationIndex },
        readLatestBlock: async () => 500,
      });
    // A crash replay comes minutes after its run started.
    const startedLongAgo = async (executionId: string) => {
      await setRun(executionId, {
        startedAt: new Date(Date.now() - 30 * 60_000),
      });
    };
    // The replay's session: reconcile runs, then the step checks with its nonce.
    const replaySession = async (executionId: string, view: ChainView) => {
      const manager = new nonces.NonceManager();
      const { session } = await manager.startSession(
        WALLET,
        CHAIN_ID,
        executionId,
        provider(view, 1) as never
      );
      await manager.endSession(session);
      return session.currentNonce;
    };

    it("finds its pending row after the window (a crash replay), and its landing once confirmed", async () => {
      const bundleRun = await run("running");
      await startedLongAgo(bundleRun);
      await record(bundleRun, "write-1");
      await setRow(7, { submittedAt: new Date(Date.now() - 10 * 60_000) });
      expect(await check(bundleRun, "write-1")).toEqual({
        kind: "replay",
        nonce: 7,
      });
      expect(await check(bundleRun, "write-1", 1)).toEqual({ kind: "none" });
      expect(await check(bundleRun, "write-2")).toEqual({ kind: "none" });

      await setRow(7, { status: "confirmed", txHash: hash("2") });
      expect(await check(bundleRun, "write-1")).toEqual({
        kind: "replay",
        nonce: 7,
        landedHash: hash("2"),
      });
      // Another run of the workflow is not held by a landed row.
      expect(await check(await run("running"), "write-1")).toEqual({
        kind: "none",
      });
    });

    it("signs nothing for its own dropped row, its nonce used or not: the bundle may have landed", async () => {
      const bundleRun = await run("running");
      await startedLongAgo(bundleRun);
      await record(bundleRun, "write-1");
      await setRow(7, { status: "dropped" });
      for (const transactionCount of [7, 8]) {
        await replaySession(bundleRun, { transactionCount, latestBlock: 500 });
        expect((await rowAt(7))?.status).toBe("dropped");
        expect(await check(bundleRun, "write-1")).toEqual({
          kind: "replay",
          nonce: 7,
        });
      }
    });

    it("a resumed step whose own send was dropped reports not-checked before any refusal, with no chain read", async () => {
      const { sentBundleResult } = await import(
        "@/plugins/web3/steps/write-contract-bundle"
      );
      const bundleRun = await run("running");
      await startedLongAgo(bundleRun);
      await record(bundleRun, "write-1");
      // A lagging node could not prove 7 mined, so reconcile dropped the row without a miss.
      await setRow(7, { status: "dropped" });
      const chainReads = vi.fn(() => Promise.reject(new Error("no RPC here")));
      // Returned before the rollout, builder and key refusals: nothing is signed, the sweep settles the run.
      expect(
        await sentBundleResult({
          route: {
            mode: "bundle" as const,
            workflowId: WORKFLOW_ID,
            executionId: bundleRun,
            node: { id: "write-1", name: "Write Contract", iterationIndex: 0 },
          },
          chainId: CHAIN_ID,
          organizationId: ORG_ID,
          readWallet: async () => WALLET,
          rpcManager: { executeWithFailover: chainReads } as never,
          traceExecuted: async () => undefined,
          contractAddress: `0x${"cc".repeat(20)}`,
          parsedAbi: ["function kick()"],
          abiFunction: "kick",
          gas: {},
        })
      ).toMatchObject({
        success: true,
        included: false,
        notIncludedReason: "not-checked",
      });
      expect(chainReads).not.toHaveBeenCalled();
    });

    it("a crash replay signs nothing when its fresh row's receipt lags: one scan never marks it replaced", async () => {
      const bundleRun = await run("running");
      await startedLongAgo(bundleRun);
      await record(bundleRun, "write-1");
      // The bundle landed at 7; another session's backend has no receipt for it yet.
      const other = new nonces.NonceManager();
      const { session: otherSession } = await other.startSession(
        WALLET,
        CHAIN_ID,
        `${PREFIX}lagging-reconcile`,
        provider({ transactionCount: 8, latestBlock: 600 }) as never
      );
      await other.endSession(otherSession);
      expect((await rowAt(7))?.status).toBe("dropped");

      await replaySession(bundleRun, {
        transactionCount: 8,
        latestBlock: 600,
      });
      expect((await rowAt(7))?.status).toBe("dropped");
      expect(await check(bundleRun, "write-1")).toEqual({
        kind: "replay",
        nonce: 7,
      });
    });

    it("signs again once another KeeperHub send took the dropped nonce: the row is that send's now", async () => {
      const bundleRun = await run("running");
      await startedLongAgo(bundleRun);
      await record(bundleRun, "write-1");
      await setRow(7, { status: "dropped" });
      // Another run's normal send reuses nonce 7 and is mined.
      const manager = new nonces.NonceManager();
      const { session } = await manager.startSession(
        WALLET,
        CHAIN_ID,
        await run("running"),
        provider({ transactionCount: 7, latestBlock: 500 }) as never
      );
      await manager.recordTransaction(session, 7, hash("9"));
      await manager.confirmTransaction(hash("9"));
      await manager.endSession(session);
      expect((await rowAt(7))?.status).toBe("confirmed");
      // Our bundle can no longer land at 7: the replay signs again.
      expect(await check(bundleRun, "write-1")).toEqual({ kind: "none" });
    });

    it("returns a decided miss to its replay: the drop marks the step's entry", async () => {
      const bundleRun = await run("running");
      await startedLongAgo(bundleRun);
      const manager = new nonces.NonceManager();
      const { session } = await manager.startSession(
        WALLET,
        CHAIN_ID,
        bundleRun,
        provider({ transactionCount: 7, latestBlock: 100 }) as never
      );
      await manager.recordBundle(session, 7, {
        hashes: [hash("1")],
        lastTargetBlock: 102,
        workflowId: WORKFLOW_ID,
        node: { id: "write-1", name: "Write Contract", iterationIndex: 0 },
      });
      await manager.markNonceDropped(session, 7, "not-picked");
      await manager.endSession(session);
      const row = await rowAt(7);
      expect(row?.status).toBe("dropped");
      expect(row?.bundleRuns.at(-1)?.missed).toBe("not-picked");
      expect(await check(bundleRun, "write-1")).toEqual({
        kind: "replay",
        nonce: 7,
        missed: "not-picked",
      });
      // Another step is not this one's replay.
      expect(await check(bundleRun, "write-2")).toEqual({ kind: "none" });
    });

    it("tells a step every hash it signed at the nonce, its earlier send kept in the history", async () => {
      const bundleRun = await run("running");
      await startedLongAgo(bundleRun);
      await record(bundleRun, "write-1");
      await setRow(7, { status: "dropped" });
      const manager = new nonces.NonceManager();
      const { session } = await manager.startSession(
        WALLET,
        CHAIN_ID,
        bundleRun,
        provider({ transactionCount: 7, latestBlock: 500 }) as never
      );
      const node = { id: "write-1", name: "Write Contract", iterationIndex: 0 };
      const step = await manager.recordBundle(session, 7, {
        hashes: [hash("3")],
        lastTargetBlock: 502,
        workflowId: WORKFLOW_ID,
        node,
      });
      // A plain send leaves no row marked: only a bundle's entry carries the miss.
      await manager.markNonceDropped(session, 7);
      await manager.endSession(session);
      expect([...step].sort()).toEqual(
        [hash("1"), hash("2"), hash("3")].sort()
      );
      expect((await rowAt(7))?.bundleRuns.at(-1)?.missed).toBeUndefined();
    });

    it("tells a loop-back pass only its own hashes at a nonce an earlier pass of the step missed", async () => {
      const loopRun = await run("running");
      await startedLongAgo(loopRun);
      const manager = new nonces.NonceManager();
      const signAt7 = async (signed: string, loopPass: number) => {
        const { session } = await manager.startSession(
          WALLET,
          CHAIN_ID,
          loopRun,
          provider({ transactionCount: 7, latestBlock: 100 }) as never
        );
        const step = await manager.recordBundle(session, 7, {
          hashes: [signed],
          lastTargetBlock: 102,
          workflowId: WORKFLOW_ID,
          node: {
            id: "write-1",
            name: "Write Contract",
            iterationIndex: 0,
            ...(loopPass > 0 && { loopPass }),
          },
        });
        if (loopPass === 0) {
          await manager.markNonceDropped(session, 7, "not-picked");
        }
        await manager.endSession(session);
        return step;
      };
      // Pass 0 misses at 7 (dropped); pass 1 signs at 7 again.
      expect(await signAt7(hash("1"), 0)).toEqual([hash("1")]);
      // Its re-check reads only these: pass 0's transaction is never taken for its landing.
      expect(await signAt7(hash("2"), 1)).toEqual([hash("2")]);

      // Pass 0's transaction mined at 7 is pass 0's landing, not pass 1's.
      await setRow(7, { status: "confirmed", txHash: hash("1") });
      const checkPass = (loopPass: number) =>
        inFlight.bundleInFlight({
          workflowId: WORKFLOW_ID,
          chainId: CHAIN_ID,
          walletAddress: WALLET,
          step: {
            executionId: loopRun,
            nodeId: "write-1",
            iterationIndex: 0,
            ...(loopPass > 0 && { loopPass }),
          },
          readLatestBlock: async () => 500,
        });
      expect(await checkPass(1)).toEqual({ kind: "none" });
      expect(await checkPass(0)).toEqual({
        kind: "replay",
        nonce: 7,
        landedHash: hash("1"),
      });
    });

    it("signs again for a row proved replaced", async () => {
      const bundleRun = await run("running");
      await startedLongAgo(bundleRun);
      await record(bundleRun, "write-1");
      await setRow(7, { status: "replaced" });
      expect(await check(bundleRun, "write-1")).toEqual({ kind: "none" });
    });

    it("reads only rows sent since the run started", async () => {
      const bundleRun = await run("running");
      await record(bundleRun, "write-1");
      await setRow(7, { submittedAt: new Date(Date.now() - 10 * 60_000) });
      expect(await check(bundleRun, "write-1")).toEqual({ kind: "none" });
      await startedLongAgo(bundleRun);
      expect(await check(bundleRun, "write-1")).toEqual({
        kind: "replay",
        nonce: 7,
      });
    });
  });

  describe("sweep", () => {
    it("re-settles an idle wallet's dropped bundle mined later, one read per hash", async () => {
      const bundleRun = await run("not_landed");
      await missedStep(bundleRun, 7, [hash("1"), hash("2")]);
      sweepChain.view = {
        transactionCount: 8,
        latestBlock: 600,
        mined: { [hash("2")]: 1 },
      };

      const sweep = await late.sweepLateBundles(
        new Date(),
        Date.now() + 10_000
      );

      expect(sweep).toEqual({
        examined: 1,
        landed: 1,
        replaced: 0,
        runsChecked: 0,
      });
      expect(sweepChain.receiptReads).toBe(2);
      expect(await rowAt(7)).toMatchObject({
        status: "confirmed",
        txHash: hash("2"),
      });
      expect(await statusOf(bundleRun)).toBe("success");
    });

    // A not-checked step's row, recorded `ageMs` ago and never dropped.
    const notCheckedRow = async (ageMs: number): Promise<string> => {
      const bundleRun = await run("not_landed");
      const manager = new nonces.NonceManager();
      const { session } = await manager.startSession(
        WALLET,
        CHAIN_ID,
        bundleRun,
        provider({ transactionCount: 7, latestBlock: 100 }) as never
      );
      await manager.recordBundle(session, 7, {
        hashes: [hash("1"), hash("2")],
        lastTargetBlock: 102,
        node: { id: "write-1", name: "Write Contract" },
      });
      await manager.endSession(session);
      await logStep(bundleRun, "write-1", {
        route: "bundle",
        notIncludedReason: "not-checked",
      });
      await setRow(7, { submittedAt: new Date(Date.now() - ageMs) });
      return bundleRun;
    };
    // Window (6 x 12 s + 60 s) plus a second.
    const CLOSED_MS = 133_000;

    it("settles a not-checked run whose bundle landed with no later session on the wallet", async () => {
      const bundleRun = await notCheckedRow(CLOSED_MS);
      sweepChain.view = {
        transactionCount: 8,
        latestBlock: 600,
        mined: { [hash("2")]: 1 },
      };
      await sweep();
      expect(await rowAt(7)).toMatchObject({
        status: "confirmed",
        txHash: hash("2"),
      });
      expect(await statusOf(bundleRun)).toBe("success");
    });

    it("drops a closed-window pending row nothing was mined at, as reconcile would", async () => {
      const bundleRun = await notCheckedRow(CLOSED_MS);
      sweepChain.view = { transactionCount: 7, latestBlock: 600 };
      await sweep();
      expect((await rowAt(7))?.status).toBe("dropped");
      expect(await statusOf(bundleRun)).toBe("not_landed");
    });

    it("lets a live holder's confirm win over the sweep's drop by time", async () => {
      const bundleRun = await run("running");
      const manager = new nonces.NonceManager();
      const { session } = await manager.startSession(
        WALLET,
        CHAIN_ID,
        bundleRun,
        provider({ transactionCount: 7, latestBlock: 100 }) as never
      );
      try {
        await manager.recordBundle(session, 7, {
          hashes: [hash("1"), hash("2")],
          lastTargetBlock: 102,
          workflowId: WORKFLOW_ID,
          node: { id: "write-1", name: "Write Contract" },
        });
        await setRow(7, { submittedAt: new Date(Date.now() - CLOSED_MS) });
        sweepChain.view = { transactionCount: 7, latestBlock: 600 };
        await sweep();
        expect((await rowAt(7))?.status).toBe("dropped");
        // The holder's last poll then sees its bundle mined.
        await manager.confirmNonce(session, 7, hash("2"));
      } finally {
        await manager.endSession(session);
      }
      expect(await rowAt(7)).toMatchObject({
        status: "confirmed",
        txHash: hash("2"),
      });
    });

    it("leaves a pending row whose window is still open to its session", async () => {
      await notCheckedRow(10_000);
      sweepChain.view = {
        transactionCount: 8,
        latestBlock: 600,
        mined: { [hash("2")]: 1 },
      };
      await sweep();
      expect((await rowAt(7))?.status).toBe("pending");
    });

    it("reads no receipt while nothing is mined at the nonce", async () => {
      const bundleRun = await run("not_landed");
      await droppedBundle(bundleRun, 7, [hash("1"), hash("2")]);
      sweepChain.view = { transactionCount: 7, latestBlock: 600 };

      const sweep = await late.sweepLateBundles(
        new Date(),
        Date.now() + 10_000
      );

      expect(sweep).toEqual({
        examined: 1,
        landed: 0,
        replaced: 0,
        runsChecked: 0,
      });
      expect(sweepChain.nonceReads).toBe(1);
      expect(sweepChain.receiptReads).toBe(0);
      expect((await rowAt(7))?.status).toBe("dropped");
    });

    it("stops at the deadline", async () => {
      const bundleRun = await run("not_landed");
      await droppedBundle(bundleRun, 7, [hash("1")]);
      sweepChain.view = { transactionCount: 8, latestBlock: 600 };

      const sweep = await late.sweepLateBundles(new Date(), Date.now() - 1);

      expect(sweep.examined).toBe(0);
      expect(sweepChain.nonceReads).toBe(0);
    });

    it("re-settles only from not_landed, and skips rows older than a day", async () => {
      // Nonce 8 first: a session at chain nonce 8 would settle the row at 7.
      const old = await run("not_landed");
      await droppedBundle(old, 8, [hash("4")]);
      const errored = await run("error");
      await droppedBundle(errored, 7, [hash("3")]);
      await db
        .update(ext.pendingTransactions)
        .set({ submittedAt: new Date(Date.now() - 25 * HOUR_MS) })
        .where(
          and(
            eq(ext.pendingTransactions.walletAddress, WALLET),
            eq(ext.pendingTransactions.nonce, 8)
          )
        );
      sweepChain.view = {
        transactionCount: 9,
        latestBlock: 600,
        mined: { [hash("3")]: 1, [hash("4")]: 1 },
      };

      await late.sweepLateBundles(new Date(), Date.now() + 10_000);

      expect((await rowAt(7))?.status).toBe("confirmed");
      expect(await statusOf(errored)).toBe("error");
      expect((await rowAt(8))?.status).toBe("dropped");
      expect(await statusOf(old)).toBe("not_landed");
    });
  });

  describe("leaked transaction in the mempool", () => {
    it("leaves a dropped bundle dropped while the mined count has not passed it, then re-settles when mined", async () => {
      const bundleRun = await run("not_landed");
      await missedStep(bundleRun, 7, [hash("1")]);

      // Pending count 8 (the leaked tx), latest 7: nothing mined at 7 yet.
      await settleAt({ transactionCount: 8, minedCount: 7, latestBlock: 600 });
      expect((await rowAt(7))?.status).toBe("dropped");
      expect(await statusOf(bundleRun)).toBe("not_landed");

      await settleAt({
        transactionCount: 8,
        latestBlock: 601,
        mined: { [hash("1")]: 1 },
      });
      expect((await rowAt(7))?.status).toBe("confirmed");
      expect(await statusOf(bundleRun)).toBe("success");
    });

    it("marks a pending bundle row below the pending count dropped, not replaced", async () => {
      const bundleRun = await run("running");
      const manager = new nonces.NonceManager();
      const first = await manager.startSession(
        WALLET,
        CHAIN_ID,
        bundleRun,
        provider({ transactionCount: 7, latestBlock: 100 }) as never
      );
      await manager.recordBundle(first.session, 7, {
        hashes: [hash("1")],
        lastTargetBlock: 102,
      });
      await manager.endSession(first.session);

      await settleAt({ transactionCount: 8, minedCount: 7, latestBlock: 600 });
      expect((await rowAt(7))?.status).toBe("dropped");
    });
  });

  describe("session receipt scan budget", () => {
    it("leaves a dropped row as it is when the scan runs out of time", async () => {
      const bundleRun = await run("not_landed");
      await missedStep(bundleRun, 7, [hash("1"), hash("2"), hash("3")]);

      const calls = await slowSession(`${PREFIX}slow1`, {
        transactionCount: 8,
        latestBlock: 600,
      });

      expect(calls.receipts).toBe(2);
      expect((await rowAt(7))?.status).toBe("dropped");
    });

    it("marks a pending row below the chain nonce dropped, never replaced, when the history scan runs out of time", async () => {
      // An earlier run's bundle at 7, then this run's own send at 7.
      await droppedBundle(await run("not_landed"), 7, [
        hash("1"),
        hash("2"),
        hash("3"),
      ]);
      const bundleRun = await run("running");
      const manager = new nonces.NonceManager();
      const first = await manager.startSession(
        WALLET,
        CHAIN_ID,
        bundleRun,
        provider({ transactionCount: 7, latestBlock: 100 }) as never
      );
      await manager.recordBundle(first.session, 7, {
        hashes: [hash("4")],
        lastTargetBlock: 102,
      });
      await manager.endSession(first.session);

      const calls = await slowSession(`${PREFIX}slow2`, {
        transactionCount: 8,
        latestBlock: 600,
      });

      // The current send in full, then one history read before the budget ends.
      expect(calls.receipts).toBe(2);
      expect((await rowAt(7))?.status).toBe("dropped");
    });

    it("reads a pending row's current send even after a dropped row used up the budget", async () => {
      // Pending first, with its window open, so the next setup session keeps it.
      const pendingRun = await run("running");
      const manager = new nonces.NonceManager();
      const first = await manager.startSession(
        WALLET,
        CHAIN_ID,
        pendingRun,
        provider({ transactionCount: 7, latestBlock: 100 }) as never
      );
      await manager.recordBundle(first.session, 7, {
        hashes: [hash("5")],
        lastTargetBlock: 102,
      });
      await manager.endSession(first.session);
      await droppedBundle(await run("not_landed"), 6, [
        hash("1"),
        hash("2"),
        hash("3"),
      ]);

      const calls = await slowSession(`${PREFIX}slow3`, {
        transactionCount: 8,
        latestBlock: 600,
        mined: { [hash("5")]: 1 },
      });

      // Two reads for the dropped row at 6, then 7's current send anyway.
      expect(calls.receipts).toBe(3);
      expect((await rowAt(6))?.status).toBe("dropped");
      expect(await rowAt(7)).toMatchObject({
        status: "confirmed",
        txHash: hash("5"),
      });
    });
  });

  describe("re-record at a pending nonce", () => {
    it("keeps the earlier hashes when the same run signs again at its pending nonce", async () => {
      const bundleRun = await run("running");
      const manager = new nonces.NonceManager();
      const { session } = await manager.startSession(
        WALLET,
        CHAIN_ID,
        bundleRun,
        provider({ transactionCount: 7, latestBlock: 100 }) as never
      );
      await manager.recordBundle(session, 7, {
        hashes: [hash("1")],
        lastTargetBlock: 102,
      });
      await manager.recordBundle(session, 7, {
        hashes: [hash("2")],
        lastTargetBlock: 104,
      });
      await manager.endSession(session);

      const row = await rowAt(7);
      expect(row?.bundleRuns.map((entry) => entry.hashes)).toEqual([
        [hash("1")],
        [hash("2")],
      ]);
      expect(row).toMatchObject({ txHash: hash("2"), lastTargetBlock: 104 });
    });

    it("lets another run's record replace a pending row's history, as before", async () => {
      const bundleRun = await run("running");
      const manager = new nonces.NonceManager();
      const first = await manager.startSession(
        WALLET,
        CHAIN_ID,
        bundleRun,
        provider({ transactionCount: 7, latestBlock: 100 }) as never
      );
      await manager.recordBundle(first.session, 7, {
        hashes: [hash("1")],
        lastTargetBlock: 102,
      });
      await manager.endSession(first.session);

      const next = await startSession(`${PREFIX}other`, {
        transactionCount: 7,
        latestBlock: 100,
      });
      await next.manager.recordTransaction(next.session, 7, hash("9"));
      await next.manager.endSession(next.session);

      expect((await rowAt(7))?.bundleRuns).toEqual([]);
    });
  });

  describe("exact match of missed steps", () => {
    it("stays not landed when a missed step's entry was pruned, even with a row that landed on time", async () => {
      const bundleRun = await run("not_landed");
      // Highest nonce first: a session at chain nonce N settles rows below N.
      await missedStep(bundleRun, 7, [hash("c")], "write-c");
      await missedStep(bundleRun, 6, [hash("b")], "write-b");
      // write-a landed on time at 5.
      await droppedBundle(bundleRun, 5, [hash("a")], {
        id: "write-a",
        name: "Write Contract",
      });
      await setRow(5, { status: "confirmed" });
      await logStep(bundleRun, "write-a", { transactionHash: hash("a") });
      // Later reuse pruned write-b's entry out of the row at 6.
      await setRow(6, { bundleRuns: [] });

      await settleAt({
        transactionCount: 8,
        latestBlock: 600,
        mined: { [hash("c")]: 1, [hash("a")]: 1 },
      });

      expect((await rowAt(7))?.status).toBe("confirmed");
      expect(await statusOf(bundleRun)).toBe("not_landed");
    });

    it("never takes a later loop-back pass's on-time landing for an earlier pass's miss of the same step", async () => {
      const loopRun = await run("not_landed");
      // Highest nonce first. Pass 2 of the step landed on time at 8.
      await droppedBundle(loopRun, 8, [hash("2")], {
        id: "write-1",
        name: "Write Contract",
        loopPass: 2,
      });
      await setRow(8, {
        status: "confirmed",
        txHash: hash("2"),
        confirmedAt: new Date(),
      });
      // Pass 1 missed (not-picked) at 7; its bundle is never mined.
      await droppedBundle(loopRun, 7, [hash("1")], {
        id: "write-1",
        name: "Write Contract",
        loopPass: 1,
      });
      await logStep(loopRun, "write-1", NOT_INCLUDED);
      await logStep(loopRun, "write-1", {
        route: "bundle",
        included: true,
        transactionHash: hash("2"),
      });

      sweepChain.view = {
        transactionCount: 9,
        latestBlock: 600,
        mined: { [hash("2")]: 1 },
      };
      expect((await sweep()).runsChecked).toBe(1);

      // The log row cannot tell the passes apart: the run keeps its not landed outcome.
      const execution = await executionOf(loopRun);
      expect(execution?.status).toBe("not_landed");
      expect(execution?.transactionHashes ?? []).toEqual([]);
    });

    /**
     * One loop-back pass of write-1 at `nonce`: on time (confirmed, logged with its hash, `loggedHash`
     * if given), reverted on time (confirmed, a failed row with its mined hash), missed (dropped, logged
     * not included), failed with a hash never mined (dropped, a failed row with that hash), or dropped
     * and logged as a success row with `included` false or as a failed sponsored row with `included` true.
     */
    async function passAt(
      executionId: string,
      nonce: number,
      loopPass: number,
      signed: string,
      end:
        | "on-time"
        | "reverted-on-time"
        | "missed"
        | "failed-unmined"
        | "logged-not-included"
        | "sponsored-revert",
      loggedHash = signed
    ): Promise<string[]> {
      const manager = new nonces.NonceManager();
      const { session } = await manager.startSession(
        WALLET,
        CHAIN_ID,
        executionId,
        provider({ transactionCount: nonce, latestBlock: 100 }) as never
      );
      const stepHashes = await manager.recordBundle(session, nonce, {
        hashes: [signed],
        lastTargetBlock: 102,
        node: {
          id: "write-1",
          name: "Write Contract",
          ...(loopPass > 0 && { loopPass }),
        },
      });
      if (end === "on-time" || end === "reverted-on-time") {
        await manager.confirmNonce(session, nonce, signed);
      } else {
        await manager.markNonceDropped(session, nonce, "not-picked");
      }
      await manager.endSession(session);
      if (end === "missed") {
        await logStep(executionId, "write-1", NOT_INCLUDED);
      } else {
        const failed = end !== "on-time" && end !== "logged-not-included";
        await logStep(
          executionId,
          "write-1",
          {
            ...(failed && { success: false, error: "failed" }),
            route: end === "sponsored-revert" ? "sponsored" : "bundle",
            included: end !== "failed-unmined" && end !== "logged-not-included",
            transactionHash: loggedHash,
          },
          { status: failed ? "error" : "success" }
        );
      }
      return stepHashes;
    }

    it("a loop sending every pass: passes 1 and 2 on time, pass 3 missed and mined late settles the run with pass 3's hash and fee", async () => {
      const loopRun = await run("not_landed");
      await passAt(loopRun, 5, 1, hash("1"), "on-time");
      await passAt(loopRun, 6, 2, hash("2"), "on-time");
      await passAt(loopRun, 7, 3, hash("3"), "missed");

      sweepChain.view = {
        transactionCount: 8,
        latestBlock: 600,
        mined: { [hash("1")]: 1, [hash("2")]: 1, [hash("3")]: 1 },
      };
      await sweep();

      expect((await rowAt(7))?.status).toBe("confirmed");
      const execution = await executionOf(loopRun);
      expect(execution?.status).toBe("success");
      expect(execution?.transactionHashes).toEqual([
        expect.objectContaining({
          hash: hash("3"),
          nodeId: "write-1",
          missedPass: true,
          receiptStatus: "success",
        }),
      ]);
      expect(execution?.gasUsedWei).toBe(String(FEE_WEI));
      expect(await labelsOf(loopRun)).toEqual([
        undefined,
        undefined,
        "landed-late",
      ]);
    });

    it("one missed pass among several mined late while another step still misses: Not landed, the missed row Landed late", async () => {
      const loopRun = await run("not_landed");
      // Highest nonce first: write-b never lands, write-1's pass 2 is mined late.
      await missedStep(loopRun, 8, [hash("b")], "write-b");
      await passAt(loopRun, 7, 2, hash("2"), "missed");
      await passAt(loopRun, 6, 1, hash("1"), "on-time");

      sweepChain.view = {
        transactionCount: 9,
        latestBlock: 600,
        mined: { [hash("1")]: 1, [hash("2")]: 1 },
      };
      await sweep();

      const execution = await executionOf(loopRun);
      expect(execution?.status).toBe("not_landed");
      expect(execution?.transactionHashes).toEqual([
        expect.objectContaining({
          hash: hash("2"),
          nodeId: "write-1",
          missedPass: true,
          receiptStatus: "success",
        }),
      ]);
      expect(execution?.transactionHashes[0]).not.toHaveProperty("loopPass");
      // write-b, write-1 pass 2 (missed, landed late), write-1 pass 1 (on time).
      expect(await labelsOf(loopRun)).toEqual([
        "not-included",
        "landed-late",
        undefined,
      ]);
    });

    it("a crash replay that wrote two rows for one pass (the crashed one left running): the late revert still labels the missed row", async () => {
      const loopRun = await run("not_landed");
      // Pass 2's crashed attempt left its row running; the replay logged the miss.
      await logStep(loopRun, "write-1", {}, { status: "running" });
      await passAt(loopRun, 7, 2, hash("2"), "missed");
      await passAt(loopRun, 6, 1, hash("1"), "on-time");

      sweepChain.view = {
        transactionCount: 8,
        latestBlock: 600,
        mined: { [hash("1")]: 1, [hash("2")]: 0 },
      };
      await sweep();

      const execution = await executionOf(loopRun);
      expect(execution?.status).toBe("error");
      expect(execution?.transactionHashes).toEqual([
        expect.objectContaining({
          hash: hash("2"),
          missedPass: true,
          receiptStatus: "reverted",
        }),
      ]);
      expect(await labelsOf(loopRun)).toEqual([
        undefined,
        "landed-late-reverted",
        undefined,
      ]);
    });

    it("two passes missed, one mined late: the run stays not landed with that hash and fee, and no step row is relabelled", async () => {
      const loopRun = await run("not_landed");
      // Highest nonce first.
      await passAt(loopRun, 8, 2, hash("2"), "missed");
      await passAt(loopRun, 7, 1, hash("1"), "missed");

      sweepChain.view = {
        transactionCount: 8,
        latestBlock: 600,
        mined: { [hash("1")]: 1 },
      };
      await sweep();

      expect((await rowAt(7))?.status).toBe("confirmed");
      const execution = await executionOf(loopRun);
      expect(execution?.status).toBe("not_landed");
      expect(execution?.transactionHashes).toEqual([
        expect.objectContaining({
          hash: hash("1"),
          nodeId: "write-1",
          loopPass: 1,
          receiptStatus: "success",
        }),
      ]);
      expect(execution?.gasUsedWei).toBe(String(FEE_WEI));
      expect(execution?.transactionHashes[0]).not.toHaveProperty("missedPass");
      expect(await labelsOf(loopRun)).toEqual(["not-included", "not-included"]);
      // Which of the two miss rows it is, is unknown: both still show Not included.
      expect(
        stepOutcomeOf(
          {
            nodeId: "write-1",
            nodeType: "web3/write-contract",
            status: "success",
            output: NOT_INCLUDED,
          },
          execution
        )
      ).toBe("not-included");
    });

    it("pass 1 missed at nonce 7 and pass 2 signed again at 7 and landed on time: the run stays not landed, no hash", async () => {
      const loopRun = await run("not_landed");
      await passAt(loopRun, 7, 1, hash("1"), "missed");
      await passAt(loopRun, 7, 2, hash("2"), "on-time");
      const row = await rowAt(7);
      expect(row?.status).toBe("confirmed");
      expect(row?.bundleRuns.map((entry) => entry.node?.loopPass)).toEqual([
        1, 2,
      ]);

      sweepChain.view = {
        transactionCount: 8,
        latestBlock: 600,
        mined: { [hash("2")]: 1 },
      };
      await sweep();

      const execution = await executionOf(loopRun);
      expect(execution?.status).toBe("not_landed");
      expect(execution?.transactionHashes ?? []).toEqual([]);
      expect(execution?.gasUsedWei ?? null).toBeNull();
    });

    it("a late revert of a step's one missed pass ends the run Error with that hash, though another pass landed on time", async () => {
      const loopRun = await run("not_landed");
      await passAt(loopRun, 6, 1, hash("1"), "on-time");
      await passAt(loopRun, 7, 2, hash("2"), "missed");

      sweepChain.view = {
        transactionCount: 8,
        latestBlock: 600,
        mined: { [hash("1")]: 1, [hash("2")]: 0 },
      };
      await sweep();

      const execution = await executionOf(loopRun);
      expect(execution?.status).toBe("error");
      expect(execution?.transactionHashes).toEqual([
        expect.objectContaining({
          hash: hash("2"),
          nodeId: "write-1",
          missedPass: true,
          receiptStatus: "reverted",
        }),
      ]);
      expect(execution?.gasUsedWei).toBe(String(FEE_WEI));
      // Pass 1 (on time), then pass 2: its row shows the late revert.
      expect(await labelsOf(loopRun)).toEqual([
        undefined,
        "landed-late-reverted",
      ]);
    });

    it("a late revert of a step that missed on two passes ends the run Error with that hash and fee; the step row is not relabelled", async () => {
      const loopRun = await run("not_landed");
      await passAt(loopRun, 8, 2, hash("2"), "missed");
      await passAt(loopRun, 7, 1, hash("1"), "missed");

      sweepChain.view = {
        transactionCount: 8,
        latestBlock: 600,
        mined: { [hash("1")]: 0 },
      };
      await sweep();

      const execution = await executionOf(loopRun);
      expect(execution?.status).toBe("error");
      expect(execution?.error).toContain(hash("1"));
      expect(execution?.transactionHashes).toEqual([
        expect.objectContaining({
          hash: hash("1"),
          loopPass: 1,
          receiptStatus: "reverted",
        }),
      ]);
      expect(execution?.gasUsedWei).toBe(String(FEE_WEI));
      expect(
        stepOutcomeOf(
          {
            nodeId: "write-1",
            nodeType: "web3/write-contract",
            status: "success",
            output: NOT_INCLUDED,
          },
          execution
        )
      ).toBe("not-included");
    });

    it("an on-time reverted pass counts as landed on time: one missed pass that lands late settles the run", async () => {
      const loopRun = await run("not_landed");
      // Pass 1's step continues on failure, so its revert did not end the run.
      await passAt(loopRun, 8, 2, hash("2"), "missed");
      await passAt(loopRun, 7, 1, hash("1"), "reverted-on-time");

      sweepChain.view = {
        transactionCount: 9,
        latestBlock: 600,
        mined: { [hash("1")]: 0, [hash("2")]: 1 },
      };
      await sweep();

      const execution = await executionOf(loopRun);
      expect(execution?.status).toBe("success");
      expect(execution?.transactionHashes).toEqual([
        expect.objectContaining({ hash: hash("2"), receiptStatus: "success" }),
      ]);
      expect(execution?.transactionHashes[0]).not.toHaveProperty("loopPass");
      expect(execution?.gasUsedWei).toBe(String(FEE_WEI));
    });

    it("an on-time reverted pass whose log hash is in upper case still counts as on time: the run settles Success", async () => {
      const loopRun = await run("not_landed");
      await passAt(loopRun, 8, 2, hash("b"), "missed");
      await passAt(
        loopRun,
        7,
        1,
        hash("a"),
        "reverted-on-time",
        `0x${"A".repeat(64)}`
      );

      sweepChain.view = {
        transactionCount: 9,
        latestBlock: 600,
        mined: { [hash("a")]: 0, [hash("b")]: 1 },
      };
      await sweep();

      const execution = await executionOf(loopRun);
      expect(execution?.status).toBe("success");
      expect(execution?.transactionHashes.map((entry) => entry.hash)).toEqual([
        hash("b"),
      ]);
    });

    it.each([
      ["a success row with included false", "logged-not-included"],
      ["a failed sponsored row with included true", "sponsored-revert"],
    ] as const)(
      "%s and a hash never mined is no on-time landing: with one missed pass mined late the run stays not landed",
      async (_name, end) => {
        const loopRun = await run("not_landed");
        await passAt(loopRun, 8, 2, hash("2"), "missed");
        await passAt(loopRun, 7, 1, hash("1"), end);

        sweepChain.view = {
          transactionCount: 9,
          latestBlock: 600,
          mined: { [hash("2")]: 1 },
        };
        await sweep();

        const execution = await executionOf(loopRun);
        expect(execution?.status).toBe("not_landed");
        expect(execution?.transactionHashes).toEqual([
          expect.objectContaining({ hash: hash("2"), loopPass: 2 }),
        ]);
      }
    );

    it("pass 1 on time, passes 2 and 3 missed, pass 2 mined late: only pass 2's hash and one fee", async () => {
      const loopRun = await run("not_landed");
      // Highest nonce first.
      await passAt(loopRun, 8, 3, hash("3"), "missed");
      await passAt(loopRun, 7, 2, hash("2"), "missed");
      await passAt(loopRun, 6, 1, hash("1"), "on-time");

      sweepChain.view = {
        transactionCount: 9,
        latestBlock: 600,
        mined: { [hash("1")]: 1, [hash("2")]: 1 },
      };
      await sweep();

      expect((await rowAt(7))?.status).toBe("confirmed");
      // Pass 3's own bundle was not mined: its row stays dropped, never confirmed.
      expect((await rowAt(8))?.status).toBe("dropped");
      const execution = await executionOf(loopRun);
      expect(execution?.status).toBe("not_landed");
      expect(execution?.transactionHashes).toEqual([
        expect.objectContaining({
          hash: hash("2"),
          nodeId: "write-1",
          loopPass: 2,
          receiptStatus: "success",
        }),
      ]);
      expect(execution?.gasUsedWei).toBe(String(FEE_WEI));
    });

    it("a pass that failed with a hash never mined is unlanded: with one missed pass landing late the run stays not landed", async () => {
      const loopRun = await run("not_landed");
      await passAt(loopRun, 8, 2, hash("2"), "missed");
      await passAt(loopRun, 7, 1, hash("1"), "failed-unmined");

      sweepChain.view = {
        transactionCount: 9,
        latestBlock: 600,
        mined: { [hash("2")]: 1 },
      };
      await sweep();

      const execution = await executionOf(loopRun);
      expect(execution?.status).toBe("not_landed");
      expect(execution?.transactionHashes.map((entry) => entry.hash)).toEqual([
        hash("2"),
      ]);
    });

    it("two miss rows alone keep the run not landed: pass 1's entry pruned, pass 2 mined late is listed with its fee", async () => {
      const loopRun = await run("not_landed");
      await passAt(loopRun, 8, 2, hash("2"), "missed");
      await passAt(loopRun, 7, 1, hash("1"), "missed");
      // Only pass 2's entry is left, so just the log's two miss rows make it ambiguous.
      await setRow(7, { bundleRuns: [] });

      sweepChain.view = {
        transactionCount: 9,
        latestBlock: 600,
        mined: { [hash("2")]: 1 },
      };
      await sweep();

      const execution = await executionOf(loopRun);
      expect(execution?.status).toBe("not_landed");
      expect(execution?.transactionHashes).toEqual([
        expect.objectContaining({ hash: hash("2"), loopPass: 2 }),
      ]);
      expect(execution?.gasUsedWei).toBe(String(FEE_WEI));
    });

    it("matches an on-time pass whose log hash is in mixed case", async () => {
      const loopRun = await run("not_landed");
      await passAt(loopRun, 8, 2, hash("b"), "missed");
      await passAt(loopRun, 7, 1, hash("a"), "on-time", `0x${"A".repeat(64)}`);

      sweepChain.view = {
        transactionCount: 9,
        latestBlock: 600,
        mined: { [hash("a")]: 1, [hash("b")]: 1 },
      };
      await sweep();

      const execution = await executionOf(loopRun);
      expect(execution?.status).toBe("success");
      expect(execution?.transactionHashes.map((entry) => entry.hash)).toEqual([
        hash("b"),
      ]);
    });

    it.each([{ listed: false }, { listed: true }])(
      "fails closed when the missed pass's entry was pruned and another pass landed on time (its hash listed: $listed)",
      async ({ listed }) => {
        const loopRun = await run("not_landed");
        await passAt(loopRun, 8, 2, hash("2"), "on-time");
        await passAt(loopRun, 7, 1, hash("1"), "missed");
        // Later reuse pruned pass 1's entry out of the row at 7.
        await setRow(7, { bundleRuns: [] });
        if (listed) {
          await setRun(loopRun, {
            transactionHashes: [
              {
                hash: hash("2"),
                nodeId: "write-1",
                nodeName: "Write Contract",
                chainId: CHAIN_ID,
                verified: true,
                receiptStatus: "success",
              },
            ],
          });
        }

        sweepChain.view = {
          transactionCount: 9,
          latestBlock: 600,
          mined: { [hash("2")]: 1 },
        };
        await sweep();

        const execution = await executionOf(loopRun);
        expect(execution?.status).toBe("not_landed");
        expect(execution?.transactionHashes.map((entry) => entry.hash)).toEqual(
          listed ? [hash("2")] : []
        );
      }
    );

    it("appends only the late hash and its fee next to one that landed on time", async () => {
      const bundleRun = await run("not_landed");
      await missedStep(bundleRun, 7, [hash("c")], "write-c");
      await droppedBundle(bundleRun, 6, [hash("a")], {
        id: "write-a",
        name: "Write Contract",
      });
      await setRow(6, { status: "confirmed" });
      await logStep(bundleRun, "write-a", { transactionHash: hash("a") });
      const onTime = {
        hash: hash("a"),
        nodeId: "write-a",
        nodeName: "Write Contract",
        chainId: CHAIN_ID,
        verified: true,
        receiptStatus: "success" as const,
      };
      await setRun(bundleRun, {
        transactionHashes: [onTime],
        gasUsedWei: "100",
      });

      await settleAt({
        transactionCount: 8,
        latestBlock: 600,
        mined: { [hash("c")]: 1, [hash("a")]: 1 },
      });

      const execution = await executionOf(bundleRun);
      expect(execution?.status).toBe("success");
      expect(execution?.transactionHashes.map((entry) => entry.hash)).toEqual([
        hash("a"),
        hash("c"),
      ]);
      expect(execution?.gasUsedWei).toBe(String(100 + FEE_WEI));
    });

    it("records a reverted late landing's hash as reverted and adds its fee", async () => {
      const bundleRun = await run("not_landed");
      await missedStep(bundleRun, 7, [hash("1")]);

      await settleAt({
        transactionCount: 8,
        latestBlock: 600,
        mined: { [hash("1")]: 0 },
      });

      const execution = await executionOf(bundleRun);
      expect(execution?.status).toBe("error");
      expect(execution?.transactionHashes).toEqual([
        expect.objectContaining({
          hash: hash("1"),
          nodeId: "write-1",
          receiptStatus: "reverted",
          verified: true,
        }),
      ]);
      expect(execution?.gasUsedWei).toBe(String(FEE_WEI));
    });

    it("appends no hash or fee twice when a run settles again", async () => {
      const bundleRun = await run("not_landed");
      await missedStep(bundleRun, 7, [hash("1")]);
      await settleAt({
        transactionCount: 8,
        latestBlock: 600,
        mined: { [hash("1")]: 1 },
      });
      expect(await statusOf(bundleRun)).toBe("success");

      await setRun(bundleRun, { status: "not_landed" });
      sweepChain.view = {
        transactionCount: 8,
        latestBlock: 600,
        mined: { [hash("1")]: 1 },
      };
      await sweep();

      const execution = await executionOf(bundleRun);
      expect(execution?.status).toBe("success");
      expect(execution?.transactionHashes).toHaveLength(1);
      expect(execution?.gasUsedWei).toBe(String(FEE_WEI));
    });
  });

  describe("confirmed rows of runs still not landed", () => {
    it.each(["running", "unconfirmed"] as const)(
      "re-settles a run whose bundle was confirmed while it was %s, once it ends not landed",
      async (status) => {
        const bundleRun = await run(status);
        await missedStep(bundleRun, 7, [hash("1")]);
        await settleAt({
          transactionCount: 8,
          latestBlock: 600,
          mined: { [hash("1")]: 1 },
        });
        expect((await rowAt(7))?.status).toBe("confirmed");
        expect(await statusOf(bundleRun)).toBe(status);

        // The run finalizes after its row was confirmed.
        await setRun(bundleRun, { status: "not_landed" });
        sweepChain.view = {
          transactionCount: 8,
          latestBlock: 600,
          mined: { [hash("1")]: 1 },
        };
        const result = await sweep();

        expect(result.runsChecked).toBe(1);
        expect(await statusOf(bundleRun)).toBe("success");
      }
    );

    it("settles on the next sweep when the settle threw after the confirm", async () => {
      const bundleRun = await run("not_landed");
      await missedStep(bundleRun, 8, [hash("2")], "write-2");
      await missedStep(bundleRun, 7, [hash("1")]);
      // 7 was confirmed by an earlier session whose settle never ran.
      await setRow(7, { status: "confirmed", confirmedAt: new Date() });

      // Reads: 8's scan, then the settle's read of 7's receipt fails.
      await settleAt(
        {
          transactionCount: 9,
          latestBlock: 600,
          mined: { [hash("1")]: 1, [hash("2")]: 1 },
        },
        2
      );
      expect((await rowAt(7))?.status).toBe("confirmed");
      expect((await rowAt(8))?.status).toBe("confirmed");
      expect(await statusOf(bundleRun)).toBe("not_landed");

      sweepChain.view = {
        transactionCount: 9,
        latestBlock: 600,
        mined: { [hash("1")]: 1, [hash("2")]: 1 },
      };
      await sweep();

      expect(await statusOf(bundleRun)).toBe("success");
    });

    it("selects rows by their owner, so 201 newer rows of each decoy kind cannot crowd out the real one", async () => {
      const bundleRun = await run("not_landed");
      await missedStep(bundleRun, 7, [hash("1")]);
      await setRow(7, {
        status: "confirmed",
        confirmedAt: new Date(Date.now() - 60_000),
      });
      // Decoys: a later send at a reused nonce (no owner), or another run's
      // bundle signed first (its owner is a success).
      const missed = await run("not_landed");
      const landed = await run("success");
      const signedAt = Date.now();
      await db.insert(ext.pendingTransactions).values(
        Array.from({ length: 402 }, (_, i) => {
          const own = hashOf(1000 + i);
          return {
            walletAddress: WALLET,
            chainId: CHAIN_ID,
            nonce: 100 + i,
            txHash: own,
            executionId: missed,
            status: "confirmed",
            confirmedAt: new Date(),
            bundleRuns:
              i % 2 === 0
                ? [
                    {
                      executionId: missed,
                      hashes: [hashOf(5000 + i)],
                      signedAt,
                    },
                  ]
                : [
                    { executionId: landed, hashes: [own], signedAt },
                    { executionId: missed, hashes: [own], signedAt },
                  ],
          };
        })
      );
      sweepChain.view = {
        transactionCount: 8,
        latestBlock: 600,
        mined: { [hash("1")]: 1 },
      };

      const result = await sweep();

      expect(result.runsChecked).toBe(1);
      expect(await statusOf(bundleRun)).toBe("success");
      expect(await statusOf(missed)).toBe("not_landed");
    });

    it("a run whose other missed step has no confirmed row: the landed one's receipt is read once, its hash and fee written", async () => {
      const bundleRun = await run("not_landed");
      await missedStep(bundleRun, 8, [hash("2")], "write-2");
      await missedStep(bundleRun, 7, [hash("1")]);
      await setRow(7, { status: "confirmed", confirmedAt: new Date() });
      sweepChain.view = {
        transactionCount: 0,
        latestBlock: 600,
        mined: { [hash("1")]: 1 },
      };

      const result = await sweep();

      expect(result.runsChecked).toBe(1);
      expect(sweepChain.receiptReads).toBe(1);
      const execution = await executionOf(bundleRun);
      expect(execution?.status).toBe("not_landed");
      expect(execution?.transactionHashes).toEqual([
        expect.objectContaining({ hash: hash("1"), nodeId: "write-1" }),
      ]);
      expect(execution?.gasUsedWei).toBe(String(FEE_WEI));

      // Listed now: the next sweep reads no receipt and adds nothing.
      sweepChain.receiptReads = 0;
      await sweep();
      expect(sweepChain.receiptReads).toBe(0);
      expect((await executionOf(bundleRun))?.gasUsedWei).toBe(String(FEE_WEI));
    });
  });

  describe("two settles of one run at once", () => {
    it.each([
      ["success", 1, "success"],
      ["a revert", 0, "error"],
    ] as const)(
      "a settle that wrote one landing between the sweep's read and its write: each hash and fee once (%s)",
      async (_label, secondStatus, endStatus) => {
        const { settleRun } = await import("@/lib/web3/bundles/late-landing");
        const bundleRun = await run("not_landed");
        await missedStep(bundleRun, 8, [hash("2")], "write-2");
        await missedStep(bundleRun, 7, [hash("1")]);
        await setRow(7, { status: "confirmed", confirmedAt: new Date() });
        await setRow(8, { status: "confirmed", confirmedAt: new Date() });
        sweepChain.view = {
          transactionCount: 9,
          latestBlock: 600,
          mined: { [hash("1")]: 1, [hash("2")]: secondStatus },
        };
        // While the sweep reads its first receipt, a session's settle sees only
        // step 1 landed (step 2's receipt unread) and writes it, still not landed.
        sweepChain.onReceipt = async () => {
          await settleRun(bundleRun, async (_chainId, h) =>
            h === hash("1")
              ? {
                  hash: h,
                  status: 1,
                  blockNumber: 500,
                  gasUsed: GAS_UNITS,
                  gasPrice: GAS_PRICE,
                }
              : null
          );
        };

        await sweep();

        const between = await executionOf(bundleRun);
        expect(between?.status).toBe("not_landed");
        expect(between?.transactionHashes.map((entry) => entry.hash)).toEqual([
          hash("1"),
        ]);
        expect(between?.gasUsedWei).toBe(String(FEE_WEI));

        // The next sweep settles from the list as it is now.
        await sweep();
        const after = await executionOf(bundleRun);
        expect(after?.status).toBe(endStatus);
        expect(
          after?.transactionHashes.map((entry) => entry.hash).sort()
        ).toEqual([hash("1"), hash("2")].sort());
        expect(after?.gasUsedWei).toBe(String(2 * FEE_WEI));
      }
    );
  });

  describe("sweep end state", () => {
    it("marks a dropped row replaced once its nonce passed long ago and one node holding the block has none of its hashes", async () => {
      const bundleRun = await run("not_landed");
      await missedStep(bundleRun, 7, [hash("1")]);
      await setRow(7, { submittedAt: new Date(Date.now() - 11 * 60_000) });
      sweepChain.view = { transactionCount: 8, latestBlock: 600 };

      const result = await sweep();

      expect(result.replaced).toBe(1);
      expect((await rowAt(7))?.status).toBe("replaced");
      expect(await statusOf(bundleRun)).toBe("not_landed");
    });

    it("leaves a recent row dropped", async () => {
      const bundleRun = await run("not_landed");
      await missedStep(bundleRun, 7, [hash("1")]);
      sweepChain.view = { transactionCount: 8, latestBlock: 600 };

      expect((await sweep()).replaced).toBe(0);
      expect((await rowAt(7))?.status).toBe("dropped");
    });

    it("reads the mined count a few blocks behind the head, and leaves the row when it passed only there", async () => {
      const bundleRun = await run("not_landed");
      await missedStep(bundleRun, 7, [hash("1")]);
      await setRow(7, { submittedAt: new Date(Date.now() - 11 * 60_000) });
      sweepChain.view = {
        transactionCount: 8,
        countAt: (block) => (block >= 598 ? 8 : 7),
        latestBlock: 600,
      };

      expect((await sweep()).replaced).toBe(0);
      expect(sweepChain.countTags).toEqual([597]);
      expect(sweepChain.receiptReads).toBe(0);
      expect((await rowAt(7))?.status).toBe("dropped");
    });

    it("does not mark replaced a row a session sent again at the nonce during the scan", async () => {
      const bundleRun = await run("not_landed");
      await missedStep(bundleRun, 7, [hash("1")]);
      await setRow(7, { submittedAt: new Date(Date.now() - 11 * 60_000) });
      sweepChain.view = { transactionCount: 8, latestBlock: 600 };
      sweepChain.onReceipt = () =>
        setRow(7, { txHash: hash("9"), submittedAt: new Date() });

      expect((await sweep()).replaced).toBe(0);
      expect(await rowAt(7)).toMatchObject({
        status: "dropped",
        txHash: hash("9"),
      });
    });

    it("does not confirm a row a session sent again at the nonce during the scan", async () => {
      const bundleRun = await run("not_landed");
      await missedStep(bundleRun, 7, [hash("1")]);
      sweepChain.view = {
        transactionCount: 8,
        latestBlock: 600,
        mined: { [hash("1")]: 1 },
      };
      sweepChain.onReceipt = () => setRow(7, { txHash: hash("9") });

      expect((await sweep()).landed).toBe(0);
      expect(await rowAt(7)).toMatchObject({
        status: "dropped",
        txHash: hash("9"),
      });
      expect(await statusOf(bundleRun)).toBe("not_landed");
    });

    it("leaves an old row dropped when another node answered its receipt reads", async () => {
      const bundleRun = await run("not_landed");
      await missedStep(bundleRun, 7, [hash("1")]);
      await setRow(7, { submittedAt: new Date(Date.now() - 11 * 60_000) });
      sweepChain.view = { transactionCount: 8, latestBlock: 600 };
      sweepChain.receiptsElsewhere = true;

      expect((await sweep()).replaced).toBe(0);
      expect((await rowAt(7))?.status).toBe("dropped");
    });
  });

  describe("value held by a decided miss", () => {
    const CAP_WEI = "1000";
    // Past the 15-minute in-flight window: only the nonce rule keeps it counting.
    const STALE_MS = 16 * 60_000;
    type Ledger = typeof import("@/lib/execute/value-ledger");
    let ledger: Ledger;
    let backdatedTo = new Date();

    beforeAll(async () => {
      ledger = await import("@/lib/execute/value-ledger");
      await db
        .insert(ext.organizationSpendCaps)
        .values({ organizationId: ORG_ID, dailyValueCapWei: CAP_WEI })
        .onConflictDoUpdate({
          target: ext.organizationSpendCaps.organizationId,
          set: { dailyValueCapWei: CAP_WEI },
        });
    });

    beforeEach(async () => {
      await db
        .delete(ext.orgValueReservations)
        .where(eq(ext.orgValueReservations.organizationId, ORG_ID));
      backdatedTo = new Date(Date.now() - STALE_MS);
    });

    /** Every reservation of the org created at backdatedTo, past the in-flight window. */
    async function backdateAll(): Promise<void> {
      await db
        .update(ext.orgValueReservations)
        .set({ createdAt: backdatedTo })
        .where(eq(ext.orgValueReservations.organizationId, ORG_ID));
    }

    // Reads the cap as on the backdated rows' UTC day, so the rule is pinned at any hour.
    async function onBackdatedDay<T>(read: () => Promise<T>): Promise<T> {
      vi.useFakeTimers({
        toFake: ["Date"],
        now: backdatedTo.getTime() + 1000,
      });
      try {
        return await read();
      } finally {
        vi.useRealTimers();
      }
    }

    const usedToday = (): Promise<bigint> =>
      onBackdatedDay(() => ledger.sumOrgValueTodayWei(db, ORG_ID));

    // A bundle step's reservation ref, as Write Contract sets it.
    const stepRef = (
      executionId: string,
      iterationIndex?: number,
      loopPass?: number
    ): string =>
      ledger.bundleStepRef({
        executionId,
        nodeId: "write-1",
        ...(iterationIndex !== undefined && { iterationIndex }),
        ...(loopPass !== undefined && { loopPass }),
      });

    const reserve = (valueWei: string) =>
      onBackdatedDay(() =>
        ledger.reserveOrgValue({ organizationId: ORG_ID, valueWei })
      );

    type Lease = import("@/lib/execute/value-ledger").ValueLease;
    const keyAt = (nonce = 7) => ({
      chainId: CHAIN_ID,
      walletAddress: WALLET,
      nonce,
    });

    /** The reservation a run's lease records at `nonce`, as the bundle send asks for it. */
    async function idAt(lease?: Lease, nonce = 7): Promise<string | undefined> {
      const at = await lease?.at(keyAt(nonce));
      return at?.allowed ? at.reservationId : undefined;
    }

    async function statusOfReservation(id: string): Promise<string> {
      const [row] = await db
        .select()
        .from(ext.orgValueReservations)
        .where(eq(ext.orgValueReservations.id, id));
      return row?.status ?? "missing";
    }

    /** Record a bundle at `nonce` for the reservation, as the step does, then drop it as decided. */
    async function recordMiss(
      executionId: string,
      options: {
        reservationId?: string;
        nonce?: number;
        hashes?: string[];
        missed?: "not-picked" | "no-builder-accepted";
        iterationIndex?: number;
        loopPass?: number;
      } = {}
    ): Promise<void> {
      const nonce = options.nonce ?? 7;
      const manager = new nonces.NonceManager();
      const { session } = await manager.startSession(
        WALLET,
        CHAIN_ID,
        executionId,
        provider({ transactionCount: nonce, latestBlock: 100 }) as never
      );
      await manager.recordBundle(session, nonce, {
        hashes: options.hashes ?? [hash("1")],
        lastTargetBlock: 102,
        node: {
          id: "write-1",
          name: "Write Contract",
          ...(options.iterationIndex !== undefined && {
            iterationIndex: options.iterationIndex,
          }),
          ...(options.loopPass !== undefined && { loopPass: options.loopPass }),
        },
        ...(options.reservationId && {
          valueReservationId: options.reservationId,
        }),
      });
      await manager.markNonceDropped(
        session,
        nonce,
        options.missed ?? "not-picked"
      );
      await manager.endSession(session);
    }

    /** A bundle step whose miss is decided, as Write Contract ends it. */
    async function missAtCap(
      executionId: string,
      options: {
        valueWei?: string;
        nonce?: number;
        hashes?: string[];
        iterationIndex?: number;
        loopPass?: number;
      } = {}
    ): Promise<string> {
      let reservationId: string | undefined;
      const { bundleReservationEnd } = await import(
        "@/lib/workflow/executor/run-outcome-keys"
      );
      await ledger.withValueCap(
        {
          organizationId: ORG_ID,
          valueWei: options.valueWei ?? CAP_WEI,
          ref: stepRef(executionId, options.iterationIndex, options.loopPass),
        },
        async (lease) => {
          const id = await idAt(lease, options.nonce);
          reservationId = id;
          await recordMiss(executionId, { ...options, reservationId: id });
          return { success: true, ...NOT_INCLUDED, included: false };
        },
        bundleReservationEnd
      );
      if (!reservationId) {
        throw new Error("no reservation was made");
      }
      await backdateAll();
      return reservationId;
    }

    it("keeps the reservation of a not-picked bundle at the cap; a second send is refused with the wallet, network and how the hold ends", async () => {
      const bundleRun = await run("not_landed");
      const id = await missAtCap(bundleRun);

      expect(await statusOfReservation(id)).toBe("held");
      const [row] = await db
        .select()
        .from(ext.orgValueReservations)
        .where(eq(ext.orgValueReservations.id, id));
      expect(row).toMatchObject({
        bundleChainId: CHAIN_ID,
        bundleWalletAddress: WALLET,
        bundleNonce: 7,
      });
      expect(await usedToday()).toBe(BigInt(CAP_WEI));

      const second = await reserve("1");
      expect(second.allowed).toBe(false);
      const reason = second.allowed ? "" : second.reason;
      expect(reason).toMatch(/^Daily spending cap exceeded: /);
      expect(reason).toContain(
        "held by Send as Bundle steps whose signed transactions have not been mined"
      );
      expect(reason).toContain(`from wallet ${WALLET} on `);
      expect(reason).toContain(
        "(for example a Normal transaction with no value, sent once the bundle step has finished) or the UTC day ends, whichever comes first"
      );
    });

    it("counts two misses at one nonce once, as the larger: only one can be mined", async () => {
      await missAtCap(await run("not_landed"), {
        valueWei: "300",
        hashes: [hash("1")],
      });
      await missAtCap(await run("not_landed"), {
        valueWei: "500",
        hashes: [hash("2")],
      });

      expect(await usedToday()).toBe(BigInt(500));
      // The same value again at the reused nonce still fits under the cap.
      expect((await reserve("500")).allowed).toBe(true);
    });

    it("counts a recorded bundle whose runner died (still reserved, past 15 min) while its row is dropped", async () => {
      const bundleRun = await run("running");
      const reserved = await ledger.reserveOrgValue({
        organizationId: ORG_ID,
        valueWei: CAP_WEI,
        ref: stepRef(bundleRun),
      });
      if (!reserved.allowed) {
        throw new Error("expected a reservation");
      }
      // The pod died after recording: nothing ended the reservation.
      await recordMiss(bundleRun, { reservationId: reserved.reservationId });
      await backdateAll();

      expect(await statusOfReservation(reserved.reservationId)).toBe(
        "reserved"
      );
      expect((await rowAt(7))?.status).toBe("dropped");
      expect(await usedToday()).toBe(BigInt(CAP_WEI));

      // Once another transaction used the nonce it stops counting.
      await setRow(7, { status: "replaced" });
      expect(await usedToday()).toBe(BigInt(0));
    });

    it("still lets an unrecorded stale reservation lapse after 15 minutes", async () => {
      await ledger.reserveOrgValue({ organizationId: ORG_ID, valueWei: "400" });
      await backdateAll();
      expect(await usedToday()).toBe(BigInt(0));
    });

    it("a crash replay of a decided miss neither double-counts nor loses the value, landed late or not", async () => {
      const bundleRun = await run("running");
      const first = await ledger.reserveOrgValue({
        organizationId: ORG_ID,
        valueWei: "400",
        ref: stepRef(bundleRun),
      });
      if (!first.allowed) {
        throw new Error("expected a reservation");
      }
      await recordMiss(bundleRun, { reservationId: first.reservationId });

      // The replay (with room under the cap): its own reservation joins the row's nonce, then holds.
      const { bundleReservationEnd } = await import(
        "@/lib/workflow/executor/run-outcome-keys"
      );
      let replayId: string | undefined;
      await ledger.withValueCap(
        { organizationId: ORG_ID, valueWei: "400", ref: stepRef(bundleRun) },
        async (lease) => {
          const id = await idAt(lease);
          replayId = id;
          const found = await inFlight.bundleInFlight({
            workflowId: WORKFLOW_ID,
            chainId: CHAIN_ID,
            walletAddress: WALLET,
            step: { executionId: bundleRun, nodeId: "write-1" },
            readLatestBlock: async () => 100,
          });
          if (found.kind !== "replay" || !id) {
            throw new Error("expected a replay");
          }
          await nonces.linkBundleReservation(id, {
            chainId: CHAIN_ID,
            walletAddress: WALLET,
            nonce: found.nonce,
          });
          return { success: true, ...NOT_INCLUDED, included: false };
        },
        bundleReservationEnd
      );
      await backdateAll();
      expect(replayId && (await statusOfReservation(replayId))).toBe("held");
      expect(await usedToday()).toBe(BigInt(400));

      // The crashed attempt had been released (a throw): the replay's still counts.
      await db
        .update(ext.orgValueReservations)
        .set({ status: "released" })
        .where(eq(ext.orgValueReservations.id, first.reservationId));
      expect(await usedToday()).toBe(BigInt(400));

      // Landed late with the run's hash: counted once.
      await setRow(7, { status: "confirmed", txHash: hash("1") });
      expect(await usedToday()).toBe(BigInt(400));
    });

    it("holds a bundle no builder accepted: each builder still read its signed bytes", async () => {
      const bundleRun = await run("error");
      const { bundleReservationEnd } = await import(
        "@/lib/workflow/executor/run-outcome-keys"
      );
      let reservationId: string | undefined;
      await ledger.withValueCap(
        { organizationId: ORG_ID, valueWei: CAP_WEI, ref: stepRef(bundleRun) },
        async (lease) => {
          const id = await idAt(lease);
          reservationId = id;
          await recordMiss(bundleRun, {
            reservationId: id,
            missed: "no-builder-accepted",
          });
          return {
            success: false,
            route: "bundle",
            included: false,
            broadcastAttempted: true,
          };
        },
        bundleReservationEnd
      );
      await backdateAll();
      expect(reservationId && (await statusOfReservation(reservationId))).toBe(
        "held"
      );
      expect(await usedToday()).toBe(BigInt(CAP_WEI));
    });

    it("frees the value once another transaction used the nonce (row replaced)", async () => {
      const bundleRun = await run("not_landed");
      await missAtCap(bundleRun);
      await setRow(7, { submittedAt: new Date(Date.now() - 11 * 60_000) });

      await settleAt({ transactionCount: 8, latestBlock: 600 });

      expect((await rowAt(7))?.status).toBe("replaced");
      expect(await usedToday()).toBe(BigInt(0));
      expect((await reserve(CAP_WEI)).allowed).toBe(true);
    });

    it("frees the value once another send at the nonce is confirmed", async () => {
      const bundleRun = await run("not_landed");
      await missAtCap(bundleRun);
      // Another send took the dropped nonce (the bundle history is kept), then was mined.
      await setRow(7, { status: "pending", txHash: hash("9") });
      expect(await usedToday()).toBe(BigInt(CAP_WEI));
      await setRow(7, { status: "confirmed" });

      expect(await usedToday()).toBe(BigInt(0));
    });

    it("counts a late landing once: the hold stays, nothing is charged again", async () => {
      const bundleRun = await run("not_landed");
      await missAtCap(bundleRun);
      await logStep(bundleRun, "write-1", NOT_INCLUDED);

      await settleAt({
        transactionCount: 8,
        latestBlock: 600,
        mined: { [hash("1")]: 1 },
      });

      expect(await statusOf(bundleRun)).toBe("success");
      expect((await rowAt(7))?.status).toBe("confirmed");
      expect(await usedToday()).toBe(BigInt(CAP_WEI));
      const rows = await db
        .select()
        .from(ext.orgValueReservations)
        .where(eq(ext.orgValueReservations.organizationId, ORG_ID));
      expect(rows).toHaveLength(1);
    });

    it("a retry that lands at the reused nonce counts alone: the earlier, larger miss there counts 0", async () => {
      await missAtCap(await run("not_landed"), { valueWei: "600" });
      const retryRun = await run("running");
      await ledger.withValueCap(
        { organizationId: ORG_ID, valueWei: "300", ref: stepRef(retryRun) },
        async (lease) => {
          const id = await idAt(lease);
          const manager = new nonces.NonceManager();
          const { session } = await manager.startSession(
            WALLET,
            CHAIN_ID,
            retryRun,
            provider({ transactionCount: 7, latestBlock: 100 }) as never
          );
          await manager.recordBundle(session, 7, {
            hashes: [hash("2")],
            lastTargetBlock: 102,
            node: { id: "write-1", name: "Write Contract" },
            ...(id && { valueReservationId: id }),
          });
          await manager.confirmNonce(session, 7, hash("2"));
          await manager.endSession(session);
          return { success: true, route: "bundle", included: true };
        }
      );
      await backdateAll();
      expect(await usedToday()).toBe(BigInt(300));
    });

    it("matches a landing to its own step: a For Each iteration that lands at a nonce another iteration missed counts alone", async () => {
      const loopRun = await run("running");
      // Iteration 0 sends 600 and is decided not-picked: its nonce is dropped, its value held.
      await missAtCap(loopRun, {
        valueWei: "600",
        hashes: [hash("1")],
        iterationIndex: 0,
      });
      // Iteration 1 of the same run reuses that nonce, sends 300 and lands.
      await ledger.withValueCap(
        { organizationId: ORG_ID, valueWei: "300", ref: stepRef(loopRun, 1) },
        async (lease) => {
          const id = await idAt(lease);
          const manager = new nonces.NonceManager();
          const { session } = await manager.startSession(
            WALLET,
            CHAIN_ID,
            loopRun,
            provider({ transactionCount: 7, latestBlock: 100 }) as never
          );
          await manager.recordBundle(session, 7, {
            hashes: [hash("2")],
            lastTargetBlock: 102,
            node: { id: "write-1", name: "Write Contract", iterationIndex: 1 },
            ...(id && { valueReservationId: id }),
          });
          await manager.confirmNonce(session, 7, hash("2"));
          await manager.endSession(session);
          return { success: true, route: "bundle", included: true };
        }
      );
      await backdateAll();
      expect(await usedToday()).toBe(BigInt(300));

      // A refusal names only value that may still land: another run's miss at nonce 8.
      await missAtCap(await run("not_landed"), {
        valueWei: "100",
        nonce: 8,
        hashes: [hash("3")],
      });
      expect(await usedToday()).toBe(BigInt(400));
      expect((await reserve("600")).allowed).toBe(true);
      const refused = await reserve("1");
      const reason = refused.allowed ? "" : refused.reason;
      expect(reason).toMatch(/^Daily spending cap exceeded: /);
      expect(reason).toContain("0.0000000000000001 ");
      expect(reason).not.toContain("0.0000000000000006");
    });

    it("a crash replay reuses its step's linked reservation: never refused by its own value, and the replay still runs", async () => {
      const bundleRun = await run("running");
      const reserved = await ledger.reserveOrgValue({
        organizationId: ORG_ID,
        valueWei: "600",
        ref: stepRef(bundleRun),
      });
      if (!reserved.allowed) {
        throw new Error("expected a reservation");
      }
      // The bundle is recorded (and linked), then the pod dies: nothing ends the reservation.
      const manager = new nonces.NonceManager();
      const { session } = await manager.startSession(
        WALLET,
        CHAIN_ID,
        bundleRun,
        provider({ transactionCount: 7, latestBlock: 100 }) as never
      );
      await manager.recordBundle(session, 7, {
        hashes: [hash("1")],
        lastTargetBlock: 102,
        node: { id: "write-1", name: "Write Contract" },
        valueReservationId: reserved.reservationId,
      });
      await manager.endSession(session);

      // The retry goes through the cap again, as Write Contract does (cap 1000).
      let replayedWith: string | undefined;
      const result = await ledger.withStepValueCap(
        {
          organizationId: ORG_ID,
          stepFunction: "writeContractStep",
          config: { ethValue: "0.0000000000000006" },
          executionId: bundleRun,
          bundleStep: { nodeId: "write-1" },
        },
        async (lease) => {
          replayedWith = await idAt(lease);
          const found = await inFlight.bundleInFlight({
            workflowId: WORKFLOW_ID,
            chainId: CHAIN_ID,
            walletAddress: WALLET,
            step: { executionId: bundleRun, nodeId: "write-1" },
            readLatestBlock: async () => 100,
          });
          return { success: found.kind === "replay" };
        }
      );

      expect(result).toEqual({ success: true });
      expect(replayedWith).toBe(reserved.reservationId);
      const rows = await db
        .select()
        .from(ext.orgValueReservations)
        .where(eq(ext.orgValueReservations.organizationId, ORG_ID));
      expect(rows).toHaveLength(1);
      expect(await usedToday()).toBe(BigInt(600));
    });

    describe("loop-back passes of one step", () => {
      const ETH_400 = "0.0000000000000004";
      const ETH_600 = "0.0000000000000006";
      const stepAt = (executionId: string, loopPass: number) => ({
        executionId,
        nodeId: "write-1",
        ...(loopPass > 0 && { loopPass }),
      });
      const checkPass = (executionId: string, loopPass: number) =>
        inFlight.bundleInFlight({
          workflowId: WORKFLOW_ID,
          chainId: CHAIN_ID,
          walletAddress: WALLET,
          step: stepAt(executionId, loopPass),
          readLatestBlock: async () => 100,
        });
      // The pass's step through the cap, as Write Contract keys it.
      const passThroughCap = (
        executionId: string,
        loopPass: number,
        valueEth: string,
        run: (
          lease?: Lease
        ) => Promise<{ success: boolean } & Record<string, unknown>>
      ) =>
        onBackdatedDay(async () => {
          const { bundleReservationEnd } = await import(
            "@/lib/workflow/executor/run-outcome-keys"
          );
          return await ledger.withStepValueCap(
            {
              organizationId: ORG_ID,
              stepFunction: "writeContractStep",
              config: { ethValue: valueEth },
              executionId,
              bundleStep: {
                nodeId: "write-1",
                ...(loopPass > 0 && { loopPass }),
              },
            },
            run,
            bundleReservationEnd
          );
        });

      /** The pass signs at `nonce` and lands there, unless it already sent (then it replays). */
      const landPass = (
        executionId: string,
        loopPass: number,
        nonce: number,
        valueEth: string
      ) =>
        passThroughCap(executionId, loopPass, valueEth, async (lease) => {
          const found = await checkPass(executionId, loopPass);
          if (found.kind !== "none") {
            return { success: true, replayed: found };
          }
          const id = await idAt(lease, nonce);
          const manager = new nonces.NonceManager();
          const { session } = await manager.startSession(
            WALLET,
            CHAIN_ID,
            executionId,
            provider({ transactionCount: nonce, latestBlock: 100 }) as never
          );
          await manager.recordBundle(session, nonce, {
            hashes: [hash(String(loopPass))],
            lastTargetBlock: 102,
            node: {
              id: "write-1",
              name: "Write Contract",
              ...(loopPass > 0 && { loopPass }),
            },
            ...(id && { valueReservationId: id }),
          });
          await manager.confirmNonce(session, nonce, hash(String(loopPass)));
          await manager.endSession(session);
          return { success: true, route: "bundle", included: true };
        });

      const ETH_300 = "0.0000000000000003";
      /** A step (node, pass) sends at nonce 7 through the cap, then misses (not-picked, held) or lands there. */
      const sendAt7 = (
        executionId: string,
        step: { nodeId: string; loopPass: number },
        valueEth: string,
        signed: string,
        end: "missed" | "landed"
      ) =>
        onBackdatedDay(async () => {
          const { bundleReservationEnd } = await import(
            "@/lib/workflow/executor/run-outcome-keys"
          );
          return await ledger.withStepValueCap(
            {
              organizationId: ORG_ID,
              stepFunction: "writeContractStep",
              config: { ethValue: valueEth },
              executionId,
              bundleStep: {
                nodeId: step.nodeId,
                ...(step.loopPass > 0 && { loopPass: step.loopPass }),
              },
            },
            async (lease) => {
              const id = await idAt(lease, 7);
              const manager = new nonces.NonceManager();
              const { session } = await manager.startSession(
                WALLET,
                CHAIN_ID,
                executionId,
                provider({ transactionCount: 7, latestBlock: 100 }) as never
              );
              await manager.recordBundle(session, 7, {
                hashes: [signed],
                lastTargetBlock: 102,
                node: {
                  id: step.nodeId,
                  name: "Write Contract",
                  ...(step.loopPass > 0 && { loopPass: step.loopPass }),
                },
                ...(id && { valueReservationId: id }),
              });
              if (end === "missed") {
                await manager.markNonceDropped(session, 7, "not-picked");
              } else {
                await manager.confirmNonce(session, 7, signed);
              }
              await manager.endSession(session);
              return end === "missed"
                ? { success: true, ...NOT_INCLUDED, included: false }
                : { success: true, route: "bundle", included: true };
            },
            bundleReservationEnd
          );
        });

      it("pass 1 sends 600 and is not picked at nonce 7 (held), pass 2 sends 300 at 7 and lands: the day's total is 300", async () => {
        const loopRun = await run("running");
        await sendAt7(
          loopRun,
          { nodeId: "write-1", loopPass: 1 },
          ETH_600,
          hash("1"),
          "missed"
        );
        await backdateAll();
        expect(await usedToday()).toBe(BigInt(600));
        await sendAt7(
          loopRun,
          { nodeId: "write-1", loopPass: 2 },
          ETH_300,
          hash("2"),
          "landed"
        );
        await backdateAll();
        expect(await usedToday()).toBe(BigInt(300));
      });

      it.each([
        {
          missed: "write-1",
          missedPass: 2,
          landed: "write-1:2",
          landedPass: 0,
        },
        {
          missed: "write-1:2",
          missedPass: 0,
          landed: "write-1",
          landedPass: 2,
        },
      ])(
        "node $missed on pass $missedPass and node $landed on pass $landedPass are two steps: only the landed one counts",
        async ({ missed, missedPass, landed, landedPass }) => {
          expect(
            ledger.bundleStepRef({
              executionId: "e",
              nodeId: missed,
              loopPass: missedPass,
            })
          ).not.toBe(
            ledger.bundleStepRef({
              executionId: "e",
              nodeId: landed,
              loopPass: landedPass,
            })
          );
          const loopRun = await run("running");
          await sendAt7(
            loopRun,
            { nodeId: missed, loopPass: missedPass },
            ETH_600,
            hash("1"),
            "missed"
          );
          await backdateAll();
          await sendAt7(
            loopRun,
            { nodeId: landed, loopPass: landedPass },
            ETH_300,
            hash("2"),
            "landed"
          );
          await backdateAll();
          expect(await usedToday()).toBe(BigInt(300));
        }
      );

      it("a second pass at another nonce is a second send: not pass 1's replay, and both count", async () => {
        const loopRun = await run("running");
        expect(await landPass(loopRun, 1, 7, ETH_400)).toMatchObject({
          included: true,
        });
        // Pass 2 sends its own bundle: it never reads pass 1's landing as its own.
        expect(await landPass(loopRun, 2, 8, ETH_400)).toMatchObject({
          included: true,
        });
        await backdateAll();
        expect(await usedToday()).toBe(BigInt(800));
        // Each pass still finds its own send.
        expect(await checkPass(loopRun, 1)).toEqual({
          kind: "replay",
          nonce: 7,
          landedHash: hash("1"),
        });
        expect(await checkPass(loopRun, 2)).toEqual({
          kind: "replay",
          nonce: 8,
          landedHash: hash("2"),
        });
      });

      it("a second pass that does not fit under the cap is refused before it sends", async () => {
        const loopRun = await run("running");
        await landPass(loopRun, 1, 7, ETH_600);
        let ran = false;
        const result = await passThroughCap(loopRun, 2, ETH_600, async () => {
          ran = true;
          return { success: true };
        });
        expect(ran).toBe(false);
        expect(result).toMatchObject({
          success: false,
          error: expect.stringMatching(/^Daily spending cap exceeded/),
        });
        await backdateAll();
        expect(await usedToday()).toBe(BigInt(600));
      });

      it("a crash replay within one pass reuses that pass's reservation and replays its bundle", async () => {
        const loopRun = await run("running");
        const reserved = await ledger.reserveOrgValue({
          organizationId: ORG_ID,
          valueWei: "600",
          ref: stepRef(loopRun, undefined, 2),
        });
        if (!reserved.allowed) {
          throw new Error("expected a reservation");
        }
        const manager = new nonces.NonceManager();
        const { session } = await manager.startSession(
          WALLET,
          CHAIN_ID,
          loopRun,
          provider({ transactionCount: 7, latestBlock: 100 }) as never
        );
        await manager.recordBundle(session, 7, {
          hashes: [hash("1")],
          lastTargetBlock: 102,
          node: { id: "write-1", name: "Write Contract", loopPass: 2 },
          valueReservationId: reserved.reservationId,
        });
        await manager.endSession(session);

        let replayedWith: string | undefined;
        let found: Awaited<ReturnType<typeof checkPass>> | undefined;
        const result = await ledger.withStepValueCap(
          {
            organizationId: ORG_ID,
            stepFunction: "writeContractStep",
            config: { ethValue: ETH_600 },
            executionId: loopRun,
            bundleStep: { nodeId: "write-1", loopPass: 2 },
          },
          async (lease) => {
            replayedWith = await idAt(lease);
            found = await checkPass(loopRun, 2);
            return { success: found.kind === "replay" };
          }
        );
        expect(result).toEqual({ success: true });
        expect(replayedWith).toBe(reserved.reservationId);
        expect(found).toEqual({ kind: "replay", nonce: 7 });
        // Another pass (and the step's pass 0) is not this send.
        expect(await checkPass(loopRun, 3)).toEqual({ kind: "none" });
        expect(await checkPass(loopRun, 0)).toEqual({ kind: "none" });
        expect(await usedToday()).toBe(BigInt(600));
      });
    });

    describe("crash replay under the cap", () => {
      const ETH_600 = "0.0000000000000006";

      /** A reservation of the step, recorded at `nonce` as its current send, then the pod dies. */
      async function crashedAt(
        executionId: string,
        valueWei: string,
        options: { nonce?: number; iterationIndex?: number } = {}
      ): Promise<string> {
        const reserved = await ledger.reserveOrgValue({
          organizationId: ORG_ID,
          valueWei,
          ref: stepRef(executionId, options.iterationIndex),
        });
        if (!reserved.allowed) {
          throw new Error("expected a reservation");
        }
        const nonce = options.nonce ?? 7;
        const manager = new nonces.NonceManager();
        const { session } = await manager.startSession(
          WALLET,
          CHAIN_ID,
          executionId,
          provider({ transactionCount: nonce, latestBlock: 100 }) as never
        );
        await manager.recordBundle(session, nonce, {
          hashes: [hash("1")],
          lastTargetBlock: 102,
          node: {
            id: "write-1",
            name: "Write Contract",
            ...(options.iterationIndex !== undefined && {
              iterationIndex: options.iterationIndex,
            }),
          },
          valueReservationId: reserved.reservationId,
        });
        await manager.endSession(session);
        return reserved.reservationId;
      }

      /** The step runs again through the cap, as Write Contract does, ended as Write Contract ends it. */
      async function replay(
        executionId: string,
        run: (lease?: Lease) => Promise<{
          success: boolean;
          route?: string;
          included?: boolean;
          broadcastAttempted?: boolean;
        }>,
        valueEth = ETH_600
      ) {
        const { bundleReservationEnd } = await import(
          "@/lib/workflow/executor/run-outcome-keys"
        );
        return await ledger.withStepValueCap(
          {
            organizationId: ORG_ID,
            stepFunction: "writeContractStep",
            config: { ethValue: valueEth },
            executionId,
            bundleStep: { nodeId: "write-1" },
          },
          run,
          bundleReservationEnd
        );
      }

      async function reservationRows() {
        return await db
          .select()
          .from(ext.orgValueReservations)
          .where(eq(ext.orgValueReservations.organizationId, ORG_ID));
      }

      it("never releases a reused reservation when the replay fails before sending", async () => {
        const bundleRun = await run("running");
        const crashed = await crashedAt(bundleRun, "600");
        let ranWith: string | undefined;
        const result = await replay(bundleRun, async (lease) => {
          ranWith = await idAt(lease);
          return { success: false };
        });

        expect(result).toEqual({ success: false });
        expect(ranWith).toBe(crashed);
        expect(await statusOfReservation(crashed)).toBe("reserved");
        expect(await usedToday()).toBe(BigInt(600));
        // Another 600 does not fit: the cap still sees the crashed attempt.
        expect((await reserve("600")).allowed).toBe(false);
      });

      it("never releases a reused reservation when the replay throws", async () => {
        const bundleRun = await run("running");
        const crashed = await crashedAt(bundleRun, "600");
        await expect(
          replay(bundleRun, () => Promise.reject(new Error("RPC unavailable")))
        ).rejects.toThrow("RPC unavailable");

        expect(await statusOfReservation(crashed)).toBe("reserved");
        expect(await usedToday()).toBe(BigInt(600));
      });

      it("releases the fresh reservation a reused lease took at another nonce when the replay then throws", async () => {
        const bundleRun = await run("running");
        const crashed = await crashedAt(bundleRun, "600");
        let fresh: string | undefined;
        await expect(
          replay(
            bundleRun,
            async (lease) => {
              // Signing at nonce 8, not the crashed attempt's 7: a fresh, cap-checked one.
              fresh = await idAt(lease, 8);
              throw new Error("RPC unavailable");
            },
            "0.0000000000000003"
          )
        ).rejects.toThrow("RPC unavailable");

        expect(fresh).toBeDefined();
        expect(fresh).not.toBe(crashed);
        expect(fresh && (await statusOfReservation(fresh))).toBe("released");
        expect(await statusOfReservation(crashed)).toBe("reserved");
        expect(await usedToday()).toBe(BigInt(600));
      });

      it.each(["900", "500"])(
        "does not reuse when another transaction used the old nonce: the cap is checked (%s used since)",
        async (usedWei) => {
          const bundleRun = await run("running");
          await crashedAt(bundleRun, "600");
          // Another transaction is mined at nonce 7: the crashed attempt counts 0.
          const manager = new nonces.NonceManager();
          const { session } = await manager.startSession(
            WALLET,
            CHAIN_ID,
            bundleRun,
            provider({ transactionCount: 7, latestBlock: 100 }) as never
          );
          await manager.confirmNonce(session, 7, hash("9"));
          await manager.endSession(session);
          expect(await usedToday()).toBe(BigInt(0));
          expect((await reserve(usedWei)).allowed).toBe(true);
          expect(await usedToday()).toBe(BigInt(usedWei));

          let ran = false;
          const result = await replay(bundleRun, async () => {
            ran = true;
            return { success: true, route: "bundle", included: false };
          });

          expect(ran).toBe(false);
          expect(result).toMatchObject({ success: false });
          expect((result as { error?: string }).error).toMatch(
            /^Daily spending cap exceeded/
          );
          expect(await usedToday()).toBe(BigInt(usedWei));
        }
      );

      it("does not reuse when another run took over the row", async () => {
        const bundleRun = await run("running");
        const crashed = await crashedAt(bundleRun, "600");
        await setRow(7, { status: "dropped" });
        // Another run's bundle at the same nonce: the row's current send is no longer this step's.
        await droppedBundle(await run("running"), 7, [hash("2")], {
          id: "write-1",
          name: "Write Contract",
        });
        await setRow(7, { status: "pending" });

        let ranWith: string | undefined;
        await replay(
          bundleRun,
          async (lease) => {
            ranWith = await idAt(lease);
            return { success: false };
          },
          "0.0000000000000003"
        );
        expect(ranWith).toBeDefined();
        expect(ranWith).not.toBe(crashed);
        expect(await statusOfReservation(crashed)).toBe("reserved");
        // The fresh one ended with the failed run; the row still counts the crashed 600.
        expect(ranWith && (await statusOfReservation(ranWith))).toBe(
          "released"
        );
        expect(await usedToday()).toBe(BigInt(600));
      });

      it.each([
        ["another run", true],
        ["the same run", false],
      ])(
        "does not reuse once a plain send of %s took over the row",
        async (_name, otherRun) => {
          const bundleRun = await run("running");
          const crashed = await crashedAt(bundleRun, "600");
          // A plain send keeps the bundle history but has no target block.
          await setRow(7, {
            status: "pending",
            lastTargetBlock: null,
            executionId: otherRun ? await run("running") : bundleRun,
            txHash: hash("9"),
          });
          let ranWith: string | undefined;
          // 300 fits beside the crashed 600 the row still counts.
          await replay(
            bundleRun,
            async (lease) => {
              ranWith = await idAt(lease);
              return { success: false };
            },
            "0.0000000000000003"
          );
          expect(ranWith).toBeDefined();
          expect(ranWith).not.toBe(crashed);
          expect(ranWith && (await statusOfReservation(ranWith))).toBe(
            "released"
          );
          expect(await statusOfReservation(crashed)).toBe("reserved");
          expect(await usedToday()).toBe(BigInt(600));
        }
      );

      it("reuses a landed attempt whatever the replay's value: the replay runs and shows the landed result, total 600", async () => {
        const bundleRun = await run("running");
        const crashed = await crashedAt(bundleRun, "600");
        await setRow(7, { status: "confirmed", txHash: hash("1") });
        let landed: string | undefined;
        const result = await replay(
          bundleRun,
          async () => {
            const found = await inFlight.bundleInFlight({
              workflowId: WORKFLOW_ID,
              chainId: CHAIN_ID,
              walletAddress: WALLET,
              step: { executionId: bundleRun, nodeId: "write-1" },
              readLatestBlock: async () => 100,
            });
            landed = found.kind === "replay" ? found.landedHash : undefined;
            return { success: true, route: "bundle", included: true };
          },
          "0.0000000000000007"
        );

        expect(result).toMatchObject({ success: true, included: true });
        expect(landed).toBe(hash("1"));
        expect(await reservationRows()).toHaveLength(1);
        expect(await statusOfReservation(crashed)).toBe("settled");
        expect(await usedToday()).toBe(BigInt(600));
      });

      it("reuses the same reservation after the row was confirmed with this step's hash, and settles it", async () => {
        const bundleRun = await run("running");
        const crashed = await crashedAt(bundleRun, "600");
        await setRow(7, { status: "confirmed", txHash: hash("1") });
        let ranWith: string | undefined;
        const result = await replay(bundleRun, async (lease) => {
          ranWith = await idAt(lease);
          return { success: true, route: "bundle", included: true };
        });

        expect(result).toMatchObject({ success: true });
        expect(ranWith).toBe(crashed);
        expect(await statusOfReservation(crashed)).toBe("settled");
        expect(await usedToday()).toBe(BigInt(600));
      });

      it("a reused reservation signs again at its nonce only for a value not above it; a larger one is fresh and cap-checked", async () => {
        const bundleRun = await run("running");
        const crashed = await crashedAt(bundleRun, "600");

        // 700 at the same nonce: a fresh reservation, refused beside the 600 counted.
        let larger: unknown;
        await replay(
          bundleRun,
          async (lease) => {
            larger = await lease?.at(keyAt(7));
            return { success: false };
          },
          "0.0000000000000007"
        );
        expect(larger).toMatchObject({ allowed: false });
        expect((larger as { reason?: string }).reason).toMatch(
          /^Daily spending cap exceeded/
        );
        expect(await reservationRows()).toHaveLength(1);
        expect(await statusOfReservation(crashed)).toBe("reserved");
        expect(await usedToday()).toBe(BigInt(600));

        // 300 at the same nonce: the reused one, nothing new.
        let smaller: string | undefined;
        await replay(
          bundleRun,
          async (lease) => {
            smaller = await idAt(lease);
            return { success: false };
          },
          "0.0000000000000003"
        );
        expect(smaller).toBe(crashed);
        expect(await reservationRows()).toHaveLength(1);
        expect(await usedToday()).toBe(BigInt(600));
      });

      it("refuses a halted organization on reuse", async () => {
        const bundleRun = await run("running");
        await crashedAt(bundleRun, "600");
        await db
          .update(schema.organization)
          .set({ haltedAt: new Date() })
          .where(eq(schema.organization.id, ORG_ID));
        try {
          let ran = false;
          const result = await replay(bundleRun, async () => {
            ran = true;
            return { success: true };
          });
          expect(ran).toBe(false);
          expect((result as { error?: string }).error).toMatch(
            /circuit breaker/
          );
        } finally {
          await db
            .update(schema.organization)
            .set({ haltedAt: null })
            .where(eq(schema.organization.id, ORG_ID));
        }
      });

      it("does not reuse a released reservation", async () => {
        const bundleRun = await run("running");
        const crashed = await crashedAt(bundleRun, "600");
        await db
          .update(ext.orgValueReservations)
          .set({ status: "released" })
          .where(eq(ext.orgValueReservations.id, crashed));
        let ranWith: string | undefined;
        await replay(bundleRun, async (lease) => {
          ranWith = await idAt(lease);
          return { success: false };
        });
        expect(ranWith).toBeDefined();
        expect(ranWith).not.toBe(crashed);
        expect(ranWith && (await statusOfReservation(ranWith))).toBe(
          "released"
        );
        expect(await usedToday()).toBe(BigInt(0));
      });

      it("does not reuse yesterday's reservation", async () => {
        const bundleRun = await run("running");
        const crashed = await crashedAt(bundleRun, "600");
        // The day before the one usedToday reads (backdatedTo's), so also before the replay's today.
        const yesterday = new Date(backdatedTo);
        yesterday.setUTCHours(0, 0, 0, 0);
        yesterday.setUTCHours(-1);
        await db
          .update(ext.orgValueReservations)
          .set({ createdAt: yesterday })
          .where(eq(ext.orgValueReservations.id, crashed));
        let ranWith: string | undefined;
        await replay(bundleRun, async (lease) => {
          ranWith = await idAt(lease);
          return { success: false };
        });
        expect(ranWith).toBeDefined();
        expect(ranWith).not.toBe(crashed);
        expect(ranWith && (await statusOfReservation(ranWith))).toBe(
          "released"
        );
        expect(await usedToday()).toBe(BigInt(0));
      });

      it("does not reuse another organization's reservation of the same step", async () => {
        const otherOrg = `${PREFIX}org-other`;
        await db
          .insert(schema.organization)
          .values({
            id: otherOrg,
            name: "Other",
            slug: otherOrg.replaceAll("_", "-"),
            createdAt: new Date(),
          })
          .onConflictDoNothing();
        const bundleRun = await run("running");
        const crashed = await crashedAt(bundleRun, "600");
        await db
          .update(ext.orgValueReservations)
          .set({ organizationId: otherOrg })
          .where(eq(ext.orgValueReservations.id, crashed));
        let ranWith: string | undefined;
        await replay(bundleRun, async (lease) => {
          ranWith = await idAt(lease);
          return { success: false };
        });
        expect(ranWith).toBeDefined();
        expect(ranWith).not.toBe(crashed);
        expect(ranWith && (await statusOfReservation(ranWith))).toBe(
          "released"
        );
        expect(await usedToday()).toBe(BigInt(0));
      });

      it("never moves a reused reservation: signing at another nonce takes a fresh, cap-checked one", async () => {
        const bundleRun = await run("running");
        const crashed = await crashedAt(bundleRun, "600");
        const other = { chainId: CHAIN_ID, walletAddress: WALLET, nonce: 8 };

        // 600 more does not fit beside the reused 600: refused, nothing changes.
        let refused: unknown;
        await replay(bundleRun, async (lease) => {
          refused = await lease?.at(other);
          return { success: false };
        });
        expect(refused).toMatchObject({ allowed: false });
        expect(await statusOfReservation(crashed)).toBe("reserved");

        // 300 fits: the fresh one is recorded at nonce 8 and settled; the reused one stays at 7.
        let freshId: string | undefined;
        await replay(
          bundleRun,
          async (lease) => {
            const fresh = await lease?.at(other);
            freshId = fresh?.allowed ? fresh.reservationId : undefined;
            if (freshId) {
              await nonces.linkBundleReservation(freshId, other);
            }
            return { success: true, route: "bundle", included: true };
          },
          "0.0000000000000003"
        );
        expect(freshId).toBeDefined();
        expect(freshId).not.toBe(crashed);
        const rows = await reservationRows();
        const reused = rows.find((row) => row.id === crashed);
        expect(reused).toMatchObject({ status: "reserved", bundleNonce: 7 });
        expect(rows.find((row) => row.id === freshId)).toMatchObject({
          status: "settled",
          bundleNonce: 8,
        });
      });

      it("the link refuses to move a reservation recorded at another nonce", async () => {
        const bundleRun = await run("running");
        const crashed = await crashedAt(bundleRun, "600");
        expect(
          await nonces.linkBundleReservation(crashed, {
            chainId: CHAIN_ID,
            walletAddress: WALLET,
            nonce: 8,
          })
        ).toBe(false);
        expect(
          await nonces.linkBundleReservation(crashed, {
            chainId: CHAIN_ID,
            walletAddress: WALLET,
            nonce: 7,
          })
        ).toBe(true);

        const manager = new nonces.NonceManager();
        const { session } = await manager.startSession(
          WALLET,
          CHAIN_ID,
          bundleRun,
          provider({ transactionCount: 8, latestBlock: 110 }) as never
        );
        await expect(
          manager.recordBundle(session, 8, {
            hashes: [hash("2")],
            lastTargetBlock: 112,
            node: { id: "write-1", name: "Write Contract" },
            valueReservationId: crashed,
          })
        ).rejects.toThrow("recorded at another nonce");
        await manager.endSession(session);
        expect(await rowAt(8)).toBeUndefined();
        const [row] = (await reservationRows()).filter(
          (reservation) => reservation.id === crashed
        );
        expect(row.bundleNonce).toBe(7);
      });

      it("never links a released reservation, and settle or hold never revive one", async () => {
        const released = await ledger.reserveOrgValue({
          organizationId: ORG_ID,
          valueWei: "600",
          ref: stepRef(await run("running")),
        });
        if (!released.allowed) {
          throw new Error("expected a reservation");
        }
        await ledger.releaseReservation(released.reservationId);

        expect(
          await nonces.linkBundleReservation(released.reservationId, keyAt(7))
        ).toBe(false);
        await ledger.settleReservation(released.reservationId);
        expect(await statusOfReservation(released.reservationId)).toBe(
          "released"
        );
        await ledger.holdReservation(released.reservationId);
        expect(await statusOfReservation(released.reservationId)).toBe(
          "released"
        );
        const [row] = (await reservationRows()).filter(
          (reservation) => reservation.id === released.reservationId
        );
        expect(row.bundleNonce).toBeNull();
        expect(await usedToday()).toBe(BigInt(0));
      });
    });

    it("keeps the hold when later sends push its entry out of the row's history", async () => {
      await missAtCap(await run("not_landed"), { valueWei: "400" });
      for (let i = 0; i < 21; i += 1) {
        await droppedBundle(await run("not_landed"), 7, [hashOf(1000 + i)]);
      }
      const entries = (await rowAt(7))?.bundleRuns ?? [];
      expect(entries.some((entry) => entry.hashes.includes(hash("1")))).toBe(
        false
      );
      expect(await usedToday()).toBe(BigInt(400));
    });
  });

  describe("finish aggregate", () => {
    it("reads gas and the outcome of every pod's successful Write Contract steps in one query", async () => {
      const facts = await import("@/lib/workflow/executor/success-log-facts");
      const finished = await run("running");
      await logStep(finished, "write-1", NOT_INCLUDED, {
        output: { gasUsed: "100" },
      });
      await logStep(
        finished,
        "transfer-1",
        { transactionHash: hash("e") },
        { nodeType: "web3/transfer-funds", output: { gasUsed: "50" } }
      );
      await logStep(
        finished,
        "http-1",
        { route: "skipped-in-flight" },
        { nodeType: "http-request" }
      );
      await logStep(
        finished,
        "write-2",
        { route: "skipped-in-flight" },
        { status: "error" }
      );

      expect(await facts.loadFinishLogFacts(finished)).toEqual({
        gasUsedWei: "150",
        signals: {
          skippedInFlight: false,
          notIncluded: true,
          waiting: false,
          bundleSent: true,
        },
      });
    });
  });

  describe("the sweep's round robin stamps", () => {
    it("a pass that read fewer dropped rows than its limit writes no stamp", async () => {
      const owner = await run("not_landed");
      await missedStep(owner, 7, [hash("1")]);
      sweepChain.view = { transactionCount: 7, latestBlock: 600 };
      await sweep();
      expect((await rowAt(7))?.status).toBe("dropped");
      expect((await rowAt(7))?.bundleRuns.at(-1)?.sweptAt).toBeUndefined();
    });

    it("a pass that read fewer confirmed rows than its limit writes no stamp", async () => {
      const owner = await run("not_landed");
      await missedStep(owner, 7, [hash("1")]);
      await setRow(7, { status: "confirmed", confirmedAt: new Date() });
      sweepChain.view = { transactionCount: 8, latestBlock: 600 };
      await sweep();
      expect((await rowAt(7))?.bundleRuns.at(-1)?.sweptAt).toBeUndefined();
    });

    it("a pass cut by its deadline stamps the dropped rows it reached, so the next pass reaches the older ones", async () => {
      const owner = await run("not_landed");
      await missedStep(owner, 100, [hash("1")]);
      await missedStep(await run("not_landed"), 101, [hash("2")]);
      await missedStep(await run("not_landed"), 102, [hash("3")]);
      // Newest first: 102, 101, then 100 (the one that landed).
      for (const [nonce, ageMs] of [
        [100, 30_000],
        [101, 20_000],
        [102, 10_000],
      ]) {
        await setRow(nonce, { submittedAt: new Date(Date.now() - ageMs) });
      }
      sweepChain.view = {
        transactionCount: 101,
        latestBlock: 600,
        mined: { [hash("1")]: 1 },
      };
      expect((await cutSweep(2, "getTransactionCount")).examined).toBe(2);
      expect((await rowAt(100))?.status).toBe("dropped");
      expect((await rowAt(100))?.bundleRuns.at(-1)?.sweptAt).toBeUndefined();
      for (const nonce of [101, 102]) {
        expect((await rowAt(nonce))?.bundleRuns.at(-1)?.sweptAt).toEqual(
          expect.any(Number)
        );
      }
      await cutSweep(2, "getTransactionCount");
      expect(await rowAt(100)).toMatchObject({
        status: "confirmed",
        txHash: hash("1"),
      });
    });

    it("a pass cut by its deadline stamps the confirmed rows it reached, so the next pass settles the older run", async () => {
      const older = await run("not_landed");
      await missedStep(older, 100, [hash("1")]);
      await missedStep(await run("not_landed"), 101, [hash("2")]);
      await missedStep(await run("not_landed"), 102, [hash("3")]);
      for (const [nonce, ageMs] of [
        [100, 30_000],
        [101, 20_000],
        [102, 10_000],
      ]) {
        await setRow(nonce, {
          status: "confirmed",
          confirmedAt: new Date(Date.now() - ageMs),
        });
      }
      sweepChain.view = {
        transactionCount: 103,
        latestBlock: 600,
        mined: { [hash("1")]: 1 },
      };
      await cutSweep(2, "getTransactionReceipt");
      expect(await statusOf(older)).toBe("not_landed");
      expect((await rowAt(100))?.bundleRuns.at(-1)?.sweptAt).toBeUndefined();
      expect((await rowAt(102))?.bundleRuns.at(-1)?.sweptAt).toEqual(
        expect.any(Number)
      );
      await cutSweep(2, "getTransactionReceipt");
      expect(await statusOf(older)).toBe("success");
    });
  });

  describe("the sweep's round robin over dropped rows", () => {
    it("an older dropped row that landed is reached behind 201 newer ones whose nonces never pass", async () => {
      const owner = await run("not_landed");
      await missedStep(owner, 7, [hash("1")]);
      await setRow(7, { submittedAt: new Date(Date.now() - 30 * 60_000) });
      const at = Date.now() - 60_000;
      await db.insert(ext.pendingTransactions).values(
        Array.from({ length: 201 }, (_, i) => ({
          walletAddress: WALLET,
          chainId: CHAIN_ID,
          nonce: 100 + i,
          txHash: hashOf(5000 + i),
          executionId: owner,
          workflowId: WORKFLOW_ID,
          status: "dropped",
          lastTargetBlock: 102,
          submittedAt: new Date(at + i),
          bundleRuns: [
            { executionId: owner, hashes: [hashOf(5000 + i)], signedAt: at },
          ],
        }))
      );
      sweepChain.view = {
        transactionCount: 8,
        latestBlock: 600,
        mined: { [hash("1")]: 1 },
      };
      await sweep();
      // The 200 newest were read first, and stamped.
      expect((await rowAt(7))?.status).toBe("dropped");
      expect((await rowAt(300))?.bundleRuns.at(-1)?.sweptAt).toEqual(
        expect.any(Number)
      );
      await sweep();
      expect(await rowAt(7)).toMatchObject({
        status: "confirmed",
        txHash: hash("1"),
      });
    });
  });

  describe("the sweep's round robin over confirmed rows of runs not landed", () => {
    it("an older confirmed row's run is settled behind 201 newer ones whose runs stay not landed", async () => {
      const bundleRun = await run("not_landed");
      await missedStep(bundleRun, 7, [hash("1")]);
      await setRow(7, {
        status: "confirmed",
        confirmedAt: new Date(Date.now() - 30 * 60_000),
      });
      const at = Date.now() - 60_000;
      const stuck: string[] = [];
      for (let i = 0; i < 201; i += 1) {
        stuck.push(await run("not_landed"));
      }
      await db.insert(ext.pendingTransactions).values(
        stuck.map((owner, i) => ({
          walletAddress: WALLET,
          chainId: CHAIN_ID,
          nonce: 100 + i,
          txHash: hashOf(7000 + i),
          executionId: owner,
          workflowId: WORKFLOW_ID,
          status: "confirmed",
          confirmedAt: new Date(at + i),
          lastTargetBlock: 102,
          submittedAt: new Date(at),
          bundleRuns: [
            { executionId: owner, hashes: [hashOf(7000 + i)], signedAt: at },
          ],
        }))
      );
      sweepChain.view = {
        transactionCount: 8,
        latestBlock: 600,
        mined: { [hash("1")]: 1 },
      };
      await sweep();
      expect(await statusOf(bundleRun)).toBe("not_landed");
      await sweep();
      expect(await statusOf(bundleRun)).toBe("success");
    });
  });

  describe("identical bytes signed by two runs at one nonce", () => {
    const H1 = hash("1");
    const H2 = hash("2");
    const NODE = { id: "write-1", name: "Write Contract" };

    /** Run A missed at nonce 7; run B signed the same bytes there and lists their landing. */
    async function sharedHash(options: {
      bConfirms: boolean;
      aHashes?: string[];
      // A's entry names no step (an older row).
      aNoNode?: boolean;
    }) {
      const a = await run("not_landed");
      if (options.aNoNode) {
        await droppedBundle(a, 7, options.aHashes ?? [H1]);
      } else {
        await missedStep(a, 7, options.aHashes ?? [H1]);
      }
      const b = await run("success");
      const { manager, session } = await startSession(b, {
        transactionCount: 7,
        latestBlock: 100,
      });
      await manager.recordBundle(session, 7, {
        hashes: [H1],
        lastTargetBlock: 102,
        node: NODE,
      });
      if (options.bConfirms) {
        await manager.confirmNonce(session, 7, H1);
      } else {
        await manager.markNonceDropped(session, 7);
      }
      await manager.endSession(session);
      await setRun(b, {
        transactionHashes: [
          {
            hash: H1,
            nodeId: NODE.id,
            nodeName: NODE.name,
            chainId: CHAIN_ID,
            verified: true,
            receiptStatus: "success",
          },
        ],
        gasUsedWei: "100",
      });
      expect(
        (await rowAt(7))?.bundleRuns.map((entry) => entry.executionId)
      ).toEqual([a, b]);
      return { a, b };
    }

    it("a sweep never credits the landing to the older run too when the newer one lists it", async () => {
      const { a, b } = await sharedHash({ bConfirms: true });
      sweepChain.view = {
        transactionCount: 8,
        latestBlock: 600,
        mined: { [H1]: 1 },
      };
      await sweep();
      const older = await executionOf(a);
      expect(older?.status).toBe("not_landed");
      expect(older?.transactionHashes ?? []).toEqual([]);
      expect(older?.gasUsedWei ?? null).toBeNull();
      expect(String((await executionOf(b))?.gasUsedWei)).toBe("100");
    });

    it("a late landing of a dropped row is not credited to the older run when the newer one lists it", async () => {
      const { a } = await sharedHash({ bConfirms: false });
      sweepChain.view = {
        transactionCount: 8,
        latestBlock: 600,
        mined: { [H1]: 0 },
      };
      await sweep();
      expect((await rowAt(7))?.status).toBe("confirmed");
      const older = await executionOf(a);
      expect(older?.status).toBe("not_landed");
      expect(older?.transactionHashes ?? []).toEqual([]);
    });

    it("a late revert of those bytes never ends the older run in error when the newer one lists them", async () => {
      const { a } = await sharedHash({ bConfirms: false, aNoNode: true });
      sweepChain.view = {
        transactionCount: 8,
        latestBlock: 600,
        mined: { [H1]: 0 },
      };
      await sweep();
      expect(await statusOf(a)).toBe("not_landed");
    });

    it("the reconciler's hash swap never moves a run onto bytes another run lists", async () => {
      const { a } = await sharedHash({ bConfirms: true, aHashes: [H2, H1] });
      expect(await history.minedBundleHashFor(a, CHAIN_ID, H2)).toBeUndefined();
    });
  });

  describe("public copies", () => {
    const H1 = hash("1");
    const H2 = hash("2");
    const H3 = hash("3");
    const OLD_MS = 5 * 60_000;

    /** A bundle `executionId` recorded at nonce 7 and sent publicly (the last target's bytes), `ageMs` ago. */
    async function publicRow(
      executionId: string,
      options: {
        ageMs?: number;
        copy?: string;
        via?: "user" | "platform";
        // The send got a clear yes.
        accepted?: true;
        // The latest block at the send, and the signed max fee per gas.
        block?: number;
        maxFee?: bigint;
      } = {}
    ) {
      const manager = new nonces.NonceManager();
      const { session } = await manager.startSession(
        WALLET,
        CHAIN_ID,
        executionId,
        provider({ transactionCount: 7, latestBlock: 100 }) as never
      );
      await manager.recordBundle(session, 7, {
        hashes: [H1, H2, H3],
        lastTargetBlock: 102,
        workflowId: WORKFLOW_ID,
        node: { id: "write-1", name: "Write Contract" },
      });
      const marked = await manager.markPublicCopy(session, 7, {
        hash: options.copy ?? H3,
        kind: "fallback",
        ...(options.via && { via: options.via }),
        ...(options.block !== undefined && { block: options.block }),
        ...(options.maxFee !== undefined && {
          maxFee: options.maxFee.toString(),
        }),
      });
      if (options.accepted) {
        await manager.markPublicCopyAccepted(session, 7);
      }
      await manager.endSession(session);
      await setRow(7, {
        submittedAt: new Date(Date.now() - (options.ageMs ?? OLD_MS)),
      });
      return { manager, session, marked };
    }

    it("records the copy before it is sent: the row's hash, and its newest entry", async () => {
      const bundleRun = await run("running");
      const { marked } = await publicRow(bundleRun);
      expect(marked).toBe(true);
      const row = await rowAt(7);
      expect(row?.txHash).toBe(H3);
      expect(row?.status).toBe("pending");
      expect(row?.bundleRuns.at(-1)?.public).toEqual({
        hash: H3,
        kind: "fallback",
        at: expect.any(Number),
      });
      expect(
        await new nonces.NonceManager().pendingPublicCopyHash(
          WALLET.toUpperCase().replace("0X", "0x"),
          CHAIN_ID,
          7
        )
      ).toBe(H3);
    });

    it("records nothing on a row this session does not own, or one no longer pending", async () => {
      const bundleRun = await run("running");
      const { manager, session } = await publicRow(bundleRun);
      const stranger = { ...session, executionId: `${bundleRun}_other` };
      expect(
        await manager.markPublicCopy(stranger, 7, {
          hash: H1,
          kind: "with-bundle",
        })
      ).toBe(false);
      await setRow(7, { status: "dropped" });
      expect(
        await manager.markPublicCopy(session, 7, {
          hash: H1,
          kind: "with-bundle",
        })
      ).toBe(false);
      expect((await rowAt(7))?.txHash).toBe(H3);
    });

    it("a session keeps the row pending while its copy is pooled: the pending count includes it", async () => {
      const bundleRun = await run("unconfirmed");
      await publicRow(bundleRun);
      // The pool holds the copy: pending count 8, mined 7, long past the window.
      const { manager, session, validation } = await startSession(
        `${PREFIX}next_pub`,
        { transactionCount: 8, minedCount: 7, latestBlock: 600 }
      );
      expect((await rowAt(7))?.status).toBe("pending");
      expect(session.currentNonce).toBe(8);
      expect(validation.warnings.join(" ")).toContain("not mined yet");
      await manager.endSession(session);
    });

    it("the same row without its copy is dropped there, as before", async () => {
      const bundleRun = await run("not_landed");
      await publicRow(bundleRun);
      const owner = new nonces.NonceManager();
      await owner.markPublicCopyRefused(
        {
          walletAddress: WALLET,
          chainId: CHAIN_ID,
          executionId: bundleRun,
        } as never,
        7
      );
      expect((await rowAt(7))?.bundleRuns.at(-1)?.public?.accepted).toBe(false);
      const { manager, session } = await startSession(`${PREFIX}next_ref`, {
        transactionCount: 8,
        minedCount: 7,
        latestBlock: 600,
      });
      expect((await rowAt(7))?.status).toBe("dropped");
      await manager.endSession(session);
    });

    it("a session confirms the row once mined, by whichever of its hashes was", async () => {
      const bundleRun = await run("unconfirmed");
      await publicRow(bundleRun);
      const { manager, session } = await startSession(`${PREFIX}next_mined`, {
        transactionCount: 8,
        minedCount: 8,
        latestBlock: 600,
        mined: { [H3]: 1 },
      });
      expect(await rowAt(7)).toMatchObject({ status: "confirmed", txHash: H3 });
      await manager.endSession(session);
    });

    it("other runs of the workflow skip behind the copy until the wallet's mined count passes it", async () => {
      const bundleRun = await run("unconfirmed");
      await publicRow(bundleRun, { ageMs: 60 * 60_000 });
      const check = (mined: number) =>
        inFlight.bundleInFlight({
          workflowId: WORKFLOW_ID,
          chainId: CHAIN_ID,
          walletAddress: WALLET,
          step: { executionId: `${PREFIX}later`, nodeId: "write-1" },
          readLatestBlock: async () => 900,
          readMinedCount: async () => mined,
        });
      expect(await check(7)).toEqual({ kind: "other", publicHash: H3 });
      expect(await check(8)).toEqual({ kind: "none" });
      // Not past a day.
      await setRow(7, { submittedAt: new Date(Date.now() - 25 * HOUR_MS) });
      expect(await check(7)).toEqual({ kind: "none" });
    });

    it("a replay of its step returns the copy's hash, pending or dropped", async () => {
      const bundleRun = await run("running");
      await setRun(bundleRun, {
        startedAt: new Date(Date.now() - 30 * 60_000),
      });
      await publicRow(bundleRun);
      const check = () =>
        inFlight.bundleInFlight({
          workflowId: WORKFLOW_ID,
          chainId: CHAIN_ID,
          walletAddress: WALLET,
          step: { executionId: bundleRun, nodeId: "write-1" },
          readLatestBlock: async () => 900,
        });
      expect(await check()).toEqual({
        kind: "replay",
        nonce: 7,
        publicHash: H3,
      });
      await setRow(7, { status: "dropped" });
      expect(await check()).toEqual({
        kind: "replay",
        nonce: 7,
        publicHash: H3,
      });
    });

    const publicOf = async () => (await rowAt(7))?.bundleRuns.at(-1)?.public;

    it("the sweep leaves the row pending past its window and counts a miss when the primary and the fallback answer no; an extra's error is left out", async () => {
      const bundleRun = await run("unconfirmed");
      await publicRow(bundleRun);
      sweepChain.view = { transactionCount: 7, latestBlock: 600 };
      // A send-only extra that errors every time never holds the count back.
      sweepChain.seen = { primary: false, fallback: false, extra: "error" };
      for (let i = 1; i < late.PUBLIC_COPY_MISSES_TO_DROP; i += 1) {
        await sweep();
        expect((await publicOf())?.misses).toBe(i);
        expect((await rowAt(7))?.status).toBe("pending");
      }
      await sweep();
      expect(await rowAt(7)).toMatchObject({ status: "dropped" });
      expect((await publicOf())?.misses).toBe(late.PUBLIC_COPY_MISSES_TO_DROP);
    });

    it.each([
      ["the primary", { primary: true, fallback: false, extra: false }],
      ["the fallback", { primary: false, fallback: true, extra: false }],
      ["an extra", { primary: false, fallback: false, extra: true }],
    ] as const)("seen on %s, the count starts again", async (_name, seen) => {
      const bundleRun = await run("unconfirmed");
      await publicRow(bundleRun);
      sweepChain.view = { transactionCount: 7, latestBlock: 600 };
      await sweep();
      await sweep();
      expect((await publicOf())?.misses).toBe(2);
      sweepChain.seen = { ...seen };
      await sweep();
      expect((await publicOf())?.misses).toBe(0);
      expect((await rowAt(7))?.status).toBe("pending");
    });

    it.each([
      ["the primary", { primary: "error", fallback: false, extra: false }],
      ["the fallback", { primary: false, fallback: "error", extra: false }],
    ] as const)(
      "an error from %s is unclear: no miss, the unclear count goes up to its cap, one warning",
      async (_name, seen) => {
        const { logWarn } = await import("@/lib/logging");
        const unclearWarnings = () =>
          vi
            .mocked(logWarn)
            .mock.calls.filter(([message]) =>
              message.includes("Public copy unclear")
            ).length;
        const warnedBefore = unclearWarnings();
        const bundleRun = await run("unconfirmed");
        await publicRow(bundleRun);
        sweepChain.view = { transactionCount: 7, latestBlock: 600 };
        await sweep();
        expect((await publicOf())?.misses).toBe(1);
        sweepChain.seen = { ...seen };
        for (let i = 1; i <= 2; i += 1) {
          await sweep();
        }
        expect(unclearWarnings()).toBe(warnedBefore);
        for (let i = 3; i <= 5; i += 1) {
          await sweep();
        }
        // Stored no higher than the warning's count, and warned once.
        expect(await publicOf()).toMatchObject({ misses: 1, unclear: 3 });
        expect(unclearWarnings()).toBe(warnedBefore + 1);
        expect((await rowAt(7))?.status).toBe("pending");
        // A clear answer again resets it.
        sweepChain.seen = { primary: false, fallback: false, extra: false };
        await sweep();
        expect(await publicOf()).toMatchObject({ misses: 2, unclear: 0 });
      }
    );

    it("a drop ends the copy's unconfirmed run Not landed and takes its unread hash off the run", async () => {
      const bundleRun = await run("unconfirmed");
      await setRun(bundleRun, {
        transactionHashes: [
          {
            hash: H3,
            nodeId: "write-1",
            nodeName: "Write Contract",
            chainId: CHAIN_ID,
            receiptStatus: "not_found",
          },
          {
            hash: hash("9"),
            nodeId: "other",
            nodeName: "Other",
            chainId: CHAIN_ID,
            verified: true,
            receiptStatus: "success",
          },
        ],
      });
      await publicRow(bundleRun);
      sweepChain.view = { transactionCount: 7, latestBlock: 600 };
      for (let i = 0; i < late.PUBLIC_COPY_MISSES_TO_DROP; i += 1) {
        await sweep();
      }
      expect((await rowAt(7))?.status).toBe("dropped");
      const settled = await executionOf(bundleRun);
      expect(settled).toMatchObject({
        status: "not_landed",
        error: expect.stringContaining(
          "Its public copy was not found on any RPC for three checks"
        ),
      });
      expect(settled?.completedAt).toBeInstanceOf(Date);
      expect(settled?.transactionHashes?.map((entry) => entry.hash)).toEqual([
        hash("9"),
      ]);
    });

    it("a miss count never drops a row confirmed during the scan: the write needs the row still pending", async () => {
      const bundleRun = await run("unconfirmed");
      await publicRow(bundleRun);
      sweepChain.view = { transactionCount: 7, latestBlock: 600 };
      for (let i = 1; i < late.PUBLIC_COPY_MISSES_TO_DROP; i += 1) {
        await sweep();
      }
      // A session confirms the copy (same hash) between the sweep's read and its write.
      const primary = sweepChain.primaryNode as {
        getTransaction: (h: string) => Promise<unknown>;
      };
      sweepChain.primaryNode = {
        getTransaction: async (h: string) => {
          await setRow(7, { status: "confirmed" });
          return await primary.getTransaction(h);
        },
      };
      try {
        await sweep();
      } finally {
        sweepChain.primaryNode = primary;
      }
      expect(await rowAt(7)).toMatchObject({ status: "confirmed", txHash: H3 });
      expect(await statusOf(bundleRun)).toBe("unconfirmed");
    });

    it("a drop leaves a run held open by its own failure, or already settled, as it is", async () => {
      const failed = await run("unconfirmed");
      await setRun(failed, { errorType: "user" as never, error: "boom" });
      await publicRow(failed);
      sweepChain.view = { transactionCount: 7, latestBlock: 600 };
      for (let i = 0; i < late.PUBLIC_COPY_MISSES_TO_DROP; i += 1) {
        await sweep();
      }
      expect((await rowAt(7))?.status).toBe("dropped");
      expect(await statusOf(failed)).toBe("unconfirmed");
    });

    it("a copy dropped and then mined late re-settles its run through the late-landing path", async () => {
      const bundleRun = await run("unconfirmed");
      await logStep(bundleRun, "write-1", {
        success: true,
        route: "bundle",
        included: false,
        pending: true,
        transactionHash: H3,
      });
      await publicRow(bundleRun);
      sweepChain.view = { transactionCount: 7, latestBlock: 600 };
      for (let i = 0; i < late.PUBLIC_COPY_MISSES_TO_DROP; i += 1) {
        await sweep();
      }
      expect(await statusOf(bundleRun)).toBe("not_landed");
      sweepChain.view = {
        transactionCount: 8,
        countAt: () => 8,
        latestBlock: 700,
        mined: { [H3]: 1 },
      };
      await sweep();
      expect(await rowAt(7)).toMatchObject({ status: "confirmed", txHash: H3 });
      const settled = await executionOf(bundleRun);
      expect(settled?.status).toBe("success");
      expect(settled?.transactionHashes).toEqual([
        expect.objectContaining({ hash: H3, receiptStatus: "success" }),
      ]);
      expect(String(settled?.gasUsedWei)).toBe(String(FEE_WEI));
    });

    it("a copy sent through the user's own RPC that went out is never miss-counted by the sweep and stays pending to the day's end", async () => {
      const bundleRun = await run("unconfirmed");
      await publicRow(bundleRun, { via: "user", accepted: true });
      expect((await publicOf())?.via).toBe("user");
      sweepChain.view = { transactionCount: 7, latestBlock: 600 };
      for (let i = 0; i < late.PUBLIC_COPY_MISSES_TO_DROP + 1; i += 1) {
        await sweep();
      }
      // The copy is never looked up on the platform's endpoints.
      expect(sweepChain.copyReads).toEqual({ primary: 0, fallback: 0 });
      expect((await rowAt(7))?.status).toBe("pending");
      expect((await publicOf())?.misses).toBeUndefined();
      // Mined: still confirmed from the chain's receipts.
      sweepChain.view = {
        transactionCount: 8,
        countAt: () => 8,
        latestBlock: 600,
        mined: { [H3]: 1 },
      };
      await sweep();
      expect(await rowAt(7)).toMatchObject({ status: "confirmed", txHash: H3 });
    });

    /** A session's reads through a manager: the user's own RPC when `userRpc`, a copy the node knows when `knows`. */
    function sessionRpc(options: {
      userRpc: boolean;
      knows?: boolean;
      // The copy read is answered by another node than the nonce read.
      otherNode?: boolean;
      // The user's node: its latest block and base fee.
      latestBlock?: number;
      baseFee?: bigint;
    }) {
      const view = {
        transactionCount: 7,
        latestBlock: options.latestBlock ?? 600,
        ...(options.baseFee !== undefined && { baseFee: options.baseFee }),
      };
      const node = provider(view);
      const other = provider(view);
      for (const answering of [node, other]) {
        answering.getTransaction = async () => {
          answering.calls.getTransaction += 1;
          return options.knows ? ({ hash: H3 } as never) : null;
        };
      }
      let reads = 0;
      return {
        node,
        rpc: {
          // With otherNode, only the first read (the chain nonce) is the nonce's node.
          executeWithFailover: (
            operation: (p: unknown) => Promise<unknown>
          ) => {
            reads += 1;
            return operation(options.otherNode && reads > 1 ? other : node);
          },
          usesUserRpc: () => options.userRpc,
        },
      };
    }

    async function sessionAt(
      executionId: string,
      rpc: unknown,
      atMs: number = Date.now()
    ): Promise<number> {
      const clock = vi.spyOn(Date, "now").mockReturnValue(atMs);
      try {
        const manager = new nonces.NonceManager();
        const { session } = await manager.startSession(
          WALLET,
          CHAIN_ID,
          executionId,
          rpc as never
        );
        await manager.endSession(session);
        return session.currentNonce;
      } finally {
        clock.mockRestore();
      }
    }

    it("a copy sent through the user's RPC with no clear answer is dropped by the sweep once expired unseen, and its run ends Not landed", async () => {
      const bundleRun = await run("unconfirmed");
      await setRun(bundleRun, { transactionHashes: [copyEntry] });
      await publicRow(bundleRun, { via: "user" });
      sweepChain.view = { transactionCount: 7, latestBlock: 600 };
      // Younger than the expiry: left pending, nothing read.
      await sweep();
      expect((await rowAt(7))?.status).toBe("pending");
      expect(sweepChain.copyReads).toEqual({ primary: 0, fallback: 0 });
      // Past it, and the platform does not see it either: dropped.
      const at = (await publicOf())?.at as number;
      await late.sweepLateBundles(
        new Date(at + history.USER_COPY_UNCLEAR_MS),
        Date.now() + 10_000
      );
      expect((await rowAt(7))?.status).toBe("dropped");
      expect(await statusOf(bundleRun)).toBe("not_landed");
    });

    it("an expired unclear user-RPC copy the platform sees out is kept, and marked out so it never expires", async () => {
      const bundleRun = await run("unconfirmed");
      await publicRow(bundleRun, { via: "user" });
      sweepChain.view = { transactionCount: 7, latestBlock: 600 };
      sweepChain.seen = { primary: true, fallback: false, extra: false };
      const at = (await publicOf())?.at as number;
      await late.sweepLateBundles(
        new Date(at + history.USER_COPY_UNCLEAR_MS),
        Date.now() + 10_000
      );
      expect((await rowAt(7))?.status).toBe("pending");
      expect(await publicOf()).toMatchObject({
        accepted: true,
        platformSeen: true,
      });
      // Seen on the platform once, it no longer expires after the hour, even unseen now.
      sweepChain.seen = { primary: false, fallback: false, extra: false };
      const later = (await publicOf())?.at as number;
      await late.sweepLateBundles(
        new Date(later + history.USER_COPY_UNSEEN_MAX_MS),
        Date.now() + 10_000
      );
      expect((await rowAt(7))?.status).toBe("pending");
    });

    it("a session through the user's RPC counts a miss per minute when that node does not know the copy, drops it at the limit and reuses the nonce", async () => {
      const bundleRun = await run("unconfirmed");
      await setRun(bundleRun, { transactionHashes: [copyEntry] });
      await publicRow(bundleRun, { via: "user", accepted: true });
      const at = (await publicOf())?.at as number;
      const { rpc } = sessionRpc({ userRpc: true });
      // Within the first minute: no miss yet.
      expect(await sessionAt(`${bundleRun}_s0`, rpc, at + 30_000)).toBe(8);
      expect((await publicOf())?.misses).toBeUndefined();
      for (let i = 1; i < late.PUBLIC_COPY_MISSES_TO_DROP; i += 1) {
        const nonce = await sessionAt(
          `${bundleRun}_s${i}`,
          rpc,
          at + i * history.USER_COPY_MISS_GAP_MS
        );
        expect(nonce).toBe(8);
        expect((await publicOf())?.misses).toBe(i);
        // A second session within the same minute adds nothing.
        await sessionAt(
          `${bundleRun}_t${i}`,
          rpc,
          at + i * history.USER_COPY_MISS_GAP_MS + 1000
        );
        expect((await publicOf())?.misses).toBe(i);
      }
      // The last miss drops the row: this session sends at the copy's nonce.
      expect(
        await sessionAt(
          `${bundleRun}_last`,
          rpc,
          at + late.PUBLIC_COPY_MISSES_TO_DROP * history.USER_COPY_MISS_GAP_MS
        )
      ).toBe(7);
      expect((await rowAt(7))?.status).toBe("dropped");
      expect(await statusOf(bundleRun)).toBe("not_landed");
    });

    it("a session through the user's RPC that sees the copy marks it out and clears its misses", async () => {
      const bundleRun = await run("unconfirmed");
      await publicRow(bundleRun, { via: "user" });
      await setRow(7, {
        bundleRuns: (await rowAt(7))?.bundleRuns.map((entry) =>
          entry.public
            ? { ...entry, public: { ...entry.public, misses: 2 } }
            : entry
        ),
      });
      const { rpc } = sessionRpc({ userRpc: true, knows: true });
      expect(await sessionAt(`${bundleRun}_s`, rpc)).toBe(8);
      expect(await publicOf()).toMatchObject({ accepted: true, misses: 0 });
    });

    it("a no from a node other than the nonce's, or from the platform's RPC, counts no miss", async () => {
      const bundleRun = await run("unconfirmed");
      await publicRow(bundleRun, { via: "user", accepted: true });
      const at = (await publicOf())?.at as number;
      const elsewhere = sessionRpc({ userRpc: true, otherNode: true });
      await sessionAt(
        `${bundleRun}_a`,
        elsewhere.rpc,
        at + 5 * history.USER_COPY_MISS_GAP_MS
      );
      const platform = sessionRpc({ userRpc: false });
      await sessionAt(
        `${bundleRun}_b`,
        platform.rpc,
        at + 10 * history.USER_COPY_MISS_GAP_MS
      );
      expect(platform.node.calls.getTransaction).toBe(1);
      expect((await publicOf())?.misses).toBeUndefined();
      expect((await rowAt(7))?.status).toBe("pending");
    });

    it("a session drops an expired unclear user-RPC copy no read shows out, so its sends are not stuck behind it", async () => {
      const bundleRun = await run("unconfirmed");
      await publicRow(bundleRun, { via: "user" });
      const at = (await publicOf())?.at as number;
      const { rpc } = sessionRpc({ userRpc: false });
      expect(await sessionAt(`${bundleRun}_early`, rpc, at + 60_000)).toBe(8);
      expect(
        await sessionAt(
          `${bundleRun}_late`,
          rpc,
          at + history.USER_COPY_UNCLEAR_MS
        )
      ).toBe(7);
      expect((await rowAt(7))?.status).toBe("dropped");
    });

    it("an accepted copy counts no miss before 30 blocks after its send, then counts one", async () => {
      expect(history.USER_COPY_MISS_AFTER_BLOCKS).toBe(30);
      const bundleRun = await run("unconfirmed");
      await publicRow(bundleRun, { via: "user", accepted: true, block: 580 });
      const at = (await publicOf())?.at as number;
      // The platform's head decides, whatever the user's node reports.
      sweepChain.view = { transactionCount: 0, latestBlock: 609 };
      await sessionAt(
        `${bundleRun}_a`,
        sessionRpc({ userRpc: true, latestBlock: 700 }).rpc,
        at + 5 * history.USER_COPY_MISS_GAP_MS
      );
      expect((await publicOf())?.misses).toBeUndefined();
      sweepChain.view = { transactionCount: 0, latestBlock: 610 };
      await sessionAt(
        `${bundleRun}_b`,
        sessionRpc({ userRpc: true, latestBlock: 0 }).rpc,
        at + 6 * history.USER_COPY_MISS_GAP_MS
      );
      expect((await publicOf())?.misses).toBe(1);
    });

    it("counts no miss while the latest base fee is above the copy's signed max fee (it may be parked)", async () => {
      const bundleRun = await run("unconfirmed");
      await publicRow(bundleRun, { via: "user", maxFee: BigInt(30) });
      const at = (await publicOf())?.at as number;
      // The platform's base fee decides, whatever the user's node reports.
      sweepChain.view = {
        transactionCount: 0,
        latestBlock: 600,
        baseFee: BigInt(31),
      };
      await sessionAt(
        `${bundleRun}_a`,
        sessionRpc({ userRpc: true, baseFee: BigInt(1) }).rpc,
        at + 2 * history.USER_COPY_MISS_GAP_MS
      );
      expect((await publicOf())?.misses).toBeUndefined();
      sweepChain.view = {
        transactionCount: 0,
        latestBlock: 600,
        baseFee: BigInt(30),
      };
      await sessionAt(
        `${bundleRun}_b`,
        sessionRpc({ userRpc: true, baseFee: BigInt(1000) }).rpc,
        at + 3 * history.USER_COPY_MISS_GAP_MS
      );
      expect((await publicOf())?.misses).toBe(1);
    });

    it("a copy seen only by the user's RPC holds the nonce for an hour, then drops unless the platform sees it", async () => {
      expect(history.USER_COPY_UNSEEN_MAX_MS).toBe(3_600_000);
      const bundleRun = await run("unconfirmed");
      await setRun(bundleRun, { transactionHashes: [copyEntry] });
      await publicRow(bundleRun, { via: "user", accepted: true });
      const at = (await publicOf())?.at as number;
      const { rpc } = sessionRpc({ userRpc: true, knows: true });
      expect(
        await sessionAt(
          `${bundleRun}_early`,
          rpc,
          at + history.USER_COPY_UNSEEN_MAX_MS - 1
        )
      ).toBe(8);
      // The platform sees it: kept, and marked seen there for good.
      sweepChain.seen = { primary: true, fallback: false, extra: false };
      expect(
        await sessionAt(
          `${bundleRun}_seen`,
          rpc,
          at + history.USER_COPY_UNSEEN_MAX_MS
        )
      ).toBe(8);
      expect(await publicOf()).toMatchObject({ platformSeen: true });
      expect(sweepChain.sessionCopyReads).toBe(1);
    });

    it("a copy seen only by the user's RPC that the platform does not see drops after the hour", async () => {
      const bundleRun = await run("unconfirmed");
      await setRun(bundleRun, { transactionHashes: [copyEntry] });
      await publicRow(bundleRun, { via: "user", accepted: true });
      const at = (await publicOf())?.at as number;
      const { rpc } = sessionRpc({ userRpc: true, knows: true });
      expect(
        await sessionAt(
          `${bundleRun}_late`,
          rpc,
          at + history.USER_COPY_UNSEEN_MAX_MS
        )
      ).toBe(7);
      expect((await rowAt(7))?.status).toBe("dropped");
      expect(await statusOf(bundleRun)).toBe("not_landed");
    });

    it("never drops a user-RPC copy at the miss limit while the platform still sees it, or cannot be read", async () => {
      const bundleRun = await run("unconfirmed");
      await publicRow(bundleRun, { via: "user", accepted: true });
      await setRow(7, {
        bundleRuns: (await rowAt(7))?.bundleRuns.map((entry) =>
          entry.public
            ? { ...entry, public: { ...entry.public, misses: 2 } }
            : entry
        ),
      });
      const at = (await publicOf())?.at as number;
      const { rpc } = sessionRpc({ userRpc: true });
      sweepChain.seen = { primary: "error", fallback: false, extra: false };
      expect(
        await sessionAt(
          `${bundleRun}_a`,
          rpc,
          at + 5 * history.USER_COPY_MISS_GAP_MS
        )
      ).toBe(8);
      expect((await rowAt(7))?.status).toBe("pending");
      sweepChain.seen = { primary: true, fallback: false, extra: false };
      expect(
        await sessionAt(
          `${bundleRun}_b`,
          rpc,
          at + 10 * history.USER_COPY_MISS_GAP_MS
        )
      ).toBe(8);
      expect((await rowAt(7))?.status).toBe("pending");
      expect(await publicOf()).toMatchObject({ platformSeen: true, misses: 0 });
    });

    it("never drops an expired user-RPC copy while the mined count cannot be read", async () => {
      const bundleRun = await run("unconfirmed");
      await publicRow(bundleRun, { via: "user" });
      const at = (await publicOf())?.at as number;
      // The mined count is read on the platform: it fails there.
      sweepChain.view = {
        transactionCount: 7,
        latestBlock: 600,
        countAt: () => {
          throw new Error("count read failed");
        },
      };
      const { rpc } = sessionRpc({ userRpc: true });
      expect(
        await sessionAt(
          `${bundleRun}_a`,
          rpc,
          at + history.USER_COPY_UNCLEAR_MS
        )
      ).toBe(8);
      expect((await rowAt(7))?.status).toBe("pending");
    });

    it("a session on the user's RPC builds the platform's endpoints only when a bundle row needs a verdict", async () => {
      const { rpc } = sessionRpc({ userRpc: true });
      await sessionAt(`${PREFIX}plain`, rpc);
      expect(sweepChain.platformBuilds).toBe(0);
    });

    it("a platform that cannot be set up leaves a bundle row pending and never breaks the session", async () => {
      const bundleRun = await run("unconfirmed");
      await publicRow(bundleRun, { via: "user", accepted: true });
      const at = (await publicOf())?.at as number;
      sweepChain.platformFails = true;
      const { rpc } = sessionRpc({ userRpc: true, knows: true });
      expect(
        await sessionAt(
          `${bundleRun}_a`,
          rpc,
          at + history.USER_COPY_UNSEEN_MAX_MS
        )
      ).toBe(8);
      expect(sweepChain.platformBuilds).toBeGreaterThan(0);
      expect((await rowAt(7))?.status).toBe("pending");
    });

    it("a user-RPC copy shown out at minute 11 gets the hour: kept then, dropped at the hour when the platform does not see it", async () => {
      const bundleRun = await run("unconfirmed");
      await setRun(bundleRun, { transactionHashes: [copyEntry] });
      await publicRow(bundleRun, { via: "user" });
      const at = (await publicOf())?.at as number;
      const { rpc } = sessionRpc({ userRpc: true, knows: true });
      expect(
        await sessionAt(
          `${bundleRun}_shown`,
          rpc,
          at + history.USER_COPY_UNCLEAR_MS + 60_000
        )
      ).toBe(8);
      expect((await rowAt(7))?.status).toBe("pending");
      expect(await publicOf()).toMatchObject({ accepted: true });
      expect(
        await sessionAt(
          `${bundleRun}_hour`,
          rpc,
          at + history.USER_COPY_UNSEEN_MAX_MS
        )
      ).toBe(7);
      expect((await rowAt(7))?.status).toBe("dropped");
    });

    it("a day after its send, a user-RPC copy drops when the platform cannot be set up, even while the user's RPC shows it; its run is left to the day rule", async () => {
      expect(history.LATE_BUNDLE_CHECK_MS).toBe(24 * HOUR_MS);
      const bundleRun = await run("unconfirmed");
      await setRun(bundleRun, { transactionHashes: [copyEntry] });
      await publicRow(bundleRun, { via: "user", accepted: true });
      const at = (await publicOf())?.at as number;
      sweepChain.platformFails = true;
      const { rpc } = sessionRpc({ userRpc: true, knows: true });
      expect(
        await sessionAt(
          `${bundleRun}_early`,
          rpc,
          at + history.LATE_BUNDLE_CHECK_MS - 1
        )
      ).toBe(8);
      expect((await rowAt(7))?.status).toBe("pending");
      expect(
        await sessionAt(
          `${bundleRun}_day`,
          rpc,
          at + history.LATE_BUNDLE_CHECK_MS
        )
      ).toBe(7);
      expect((await rowAt(7))?.status).toBe("dropped");
      // Not settled Not landed: the reconciler ends it Error as never mined, like any copy a day old.
      expect(await statusOf(bundleRun)).toBe("unconfirmed");
    });

    it("a day after its send, a user-RPC copy drops when the platform's copy read gives no clear answer", async () => {
      const bundleRun = await run("unconfirmed");
      await publicRow(bundleRun, { via: "user", accepted: true });
      const at = (await publicOf())?.at as number;
      sweepChain.seen = { primary: "error", fallback: false, extra: false };
      const { rpc } = sessionRpc({ userRpc: true });
      expect(
        await sessionAt(
          `${bundleRun}_early`,
          rpc,
          at + history.LATE_BUNDLE_CHECK_MS - 1
        )
      ).toBe(8);
      expect((await rowAt(7))?.status).toBe("pending");
      expect(
        await sessionAt(
          `${bundleRun}_day`,
          rpc,
          at + history.LATE_BUNDLE_CHECK_MS
        )
      ).toBe(7);
      expect((await rowAt(7))?.status).toBe("dropped");
    });

    it("a user-RPC copy the platform once saw drops a day after its send once the platform cannot be set up", async () => {
      const bundleRun = await run("unconfirmed");
      await publicRow(bundleRun, { via: "user", accepted: true });
      const at = (await publicOf())?.at as number;
      sweepChain.seen = { primary: true, fallback: true, extra: true };
      const { rpc } = sessionRpc({ userRpc: true });
      expect(
        await sessionAt(
          `${bundleRun}_seen`,
          rpc,
          at + history.LATE_BUNDLE_CHECK_MS - 1
        )
      ).toBe(8);
      expect(await publicOf()).toMatchObject({ platformSeen: true });
      sweepChain.platformFails = true;
      expect(
        await sessionAt(
          `${bundleRun}_day`,
          rpc,
          at + history.LATE_BUNDLE_CHECK_MS
        )
      ).toBe(7);
      expect((await rowAt(7))?.status).toBe("dropped");
    });

    it("a day after its send, a user-RPC copy the platform sees pending is kept, whatever the user's RPC answers, until a week after its send", async () => {
      expect(history.USER_COPY_HOLD_MAX_MS).toBe(7 * 24 * HOUR_MS);
      const bundleRun = await run("unconfirmed");
      await publicRow(bundleRun, { via: "user", accepted: true });
      const at = (await publicOf())?.at as number;
      sweepChain.seen = { primary: true, fallback: true, extra: true };
      expect(
        await sessionAt(
          `${bundleRun}_day`,
          sessionRpc({ userRpc: true }).rpc,
          at + history.LATE_BUNDLE_CHECK_MS
        )
      ).toBe(8);
      expect((await rowAt(7))?.status).toBe("pending");
      expect(await publicOf()).toMatchObject({ platformSeen: true });
      expect(
        await sessionAt(
          `${bundleRun}_kept`,
          sessionRpc({ userRpc: true }).rpc,
          at + history.USER_COPY_HOLD_MAX_MS - 1
        )
      ).toBe(8);
      expect((await rowAt(7))?.status).toBe("pending");
      // At the week it is released like a plain copy a day old: nonce freed, run left to the day rule.
      expect(
        await sessionAt(
          `${bundleRun}_week`,
          sessionRpc({ userRpc: true }).rpc,
          at + history.USER_COPY_HOLD_MAX_MS
        )
      ).toBe(7);
      expect((await rowAt(7))?.status).toBe("dropped");
      expect(await statusOf(bundleRun)).toBe("unconfirmed");
    });

    it("a session on the platform's RPC that sees a user-RPC copy keeps it until a week after its send, then releases it", async () => {
      const bundleRun = await run("unconfirmed");
      await publicRow(bundleRun, { via: "user", accepted: true });
      const at = (await publicOf())?.at as number;
      const platform = () => sessionRpc({ userRpc: false, knows: true }).rpc;
      expect(
        await sessionAt(
          `${bundleRun}_kept`,
          platform(),
          at + history.USER_COPY_HOLD_MAX_MS - 1
        )
      ).toBe(8);
      expect((await rowAt(7))?.status).toBe("pending");
      expect(await publicOf()).toMatchObject({ platformSeen: true });
      expect(
        await sessionAt(
          `${bundleRun}_week`,
          platform(),
          at + history.USER_COPY_HOLD_MAX_MS
        )
      ).toBe(7);
      expect((await rowAt(7))?.status).toBe("dropped");
      expect(await statusOf(bundleRun)).toBe("unconfirmed");
    });

    it("past the day, a user-RPC copy is released unless the platform sees it, and never past the week; its run is never settled", async () => {
      const DAY = history.LATE_BUNDLE_CHECK_MS;
      const WEEK = history.USER_COPY_HOLD_MAX_MS;
      const platforms = {
        seen: { primary: true, fallback: true, extra: true },
        unclear: { primary: "error", fallback: false, extra: false },
        missing: { primary: false, fallback: false, extra: false },
      } as const;
      for (const age of [DAY, DAY + HOUR_MS, WEEK - 1, WEEK, WEEK + DAY]) {
        for (const [platform, seen] of Object.entries(platforms)) {
          await db
            .delete(ext.pendingTransactions)
            .where(eq(ext.pendingTransactions.walletAddress, WALLET));
          sweepChain.seen = { ...seen };
          const bundleRun = await run("unconfirmed");
          await publicRow(bundleRun, { via: "user", accepted: true });
          const at = (await publicOf())?.at as number;
          const released = platform !== "seen" || age >= WEEK;
          const nonce = await sessionAt(
            `${bundleRun}_s`,
            sessionRpc({ userRpc: true, knows: true }).rpc,
            at + age
          );
          const label = `${platform} at ${age} ms`;
          expect(nonce, label).toBe(released ? 7 : 8);
          expect((await rowAt(7))?.status, label).toBe(
            released ? "dropped" : "pending"
          );
          expect(await statusOf(bundleRun), label).toBe("unconfirmed");
        }
      }
    });

    it("a user-RPC copy released at the day ends its run Error on the next reconcile pass, never Not landed", async () => {
      const bundleRun = await run("unconfirmed");
      await setRun(bundleRun, { transactionHashes: [copyEntry] });
      await logStep(bundleRun, "write-1", {
        route: "bundle",
        included: false,
        pending: true,
        transactionHash: H3,
      });
      await publicRow(bundleRun, { via: "user", accepted: true });
      const at = (await publicOf())?.at as number;
      sweepChain.platformFails = true;
      const { rpc } = sessionRpc({ userRpc: true, knows: true });
      expect(
        await sessionAt(
          `${bundleRun}_day`,
          rpc,
          at + history.LATE_BUNDLE_CHECK_MS
        )
      ).toBe(7);
      expect((await rowAt(7))?.status).toBe("dropped");
      expect(await statusOf(bundleRun)).toBe("unconfirmed");
      receiptLookup.unread = true;
      const { reconcileUnconfirmedExecutions } = await import(
        "@/lib/execute/reconcile-executions"
      );
      await reconcileUnconfirmedExecutions(
        new Date(at + history.LATE_BUNDLE_CHECK_MS + 60_000),
        500,
        30_000
      );
      expect(await executionOf(bundleRun)).toMatchObject({
        status: "error",
        error: expect.stringContaining(
          "never appeared on chain; treating them as dropped after 24h"
        ),
      });
    });

    it("past the day, a user-RPC copy is kept while its mined count passes the nonce or cannot be read anywhere", async () => {
      const bundleRun = await run("unconfirmed");
      await publicRow(bundleRun, { via: "user", accepted: true });
      const at = (await publicOf())?.at as number;
      sweepChain.platformFails = true;
      // The user's node counts nonce 7 mined: the copy may have landed, so nothing drops.
      const mined = sessionRpc({ userRpc: true });
      mined.node.getTransactionCount = async () => 8;
      await sessionAt(
        `${bundleRun}_used`,
        mined.rpc,
        at + history.LATE_BUNDLE_CHECK_MS
      );
      expect((await rowAt(7))?.status).toBe("pending");
      // Only the chain nonce is readable on the user's node; its mined count is not.
      const unreadable = sessionRpc({ userRpc: true });
      unreadable.node.getTransactionCount = async (
        _address: string,
        tag?: string | number
      ) => {
        if (tag === "pending") {
          return 7;
        }
        throw new Error("count read failed");
      };
      await sessionAt(
        `${bundleRun}_unread`,
        unreadable.rpc,
        at + history.LATE_BUNDLE_CHECK_MS
      );
      expect((await rowAt(7))?.status).toBe("pending");
    });

    it("a platform whose setup never answers is given up at the session's read deadline", async () => {
      const bundleRun = await run("unconfirmed");
      await publicRow(bundleRun, { via: "user" });
      sweepChain.platformHangs = true;
      const { rpc } = sessionRpc({ userRpc: true });
      const manager = new nonces.NonceManager();
      const ended = manager
        .startSession(WALLET, CHAIN_ID, `${bundleRun}_s`, rpc as never, {
          readBudgetMs: 300,
        })
        .then(async ({ session }) => {
          await manager.endSession(session);
          return "ended";
        });
      const hung = new Promise((resolve) => setTimeout(resolve, 5000, "hung"));
      expect(await Promise.race([ended, hung])).toBe("ended");
      expect(sweepChain.platformBuilds).toBe(1);
      expect((await rowAt(7))?.status).toBe("pending");
    }, 10_000);

    // The run as the finalizer left it: the copy's hash listed, unread.
    const copyEntry = {
      hash: H3,
      nodeId: "write-1",
      nodeName: "Write Contract",
      chainId: CHAIN_ID,
      verified: false,
      receiptStatus: "not_found" as const,
    };
    // The copy's row key, as the sweep and the nonce manager pass it.
    const copyRow = { walletAddress: WALLET, chainId: CHAIN_ID, nonce: 7 };

    it("the nonce mined with none of the row's hashes found: replaced on proof, never miss-count dropped; its run ends Not landed", async () => {
      const bundleRun = await run("unconfirmed");
      await setRun(bundleRun, { transactionHashes: [copyEntry] });
      await publicRow(bundleRun, { ageMs: 15 * 60_000 });
      sweepChain.view = {
        transactionCount: 8,
        countAt: () => 8,
        latestBlock: 600,
      };
      await sweep();
      expect((await rowAt(7))?.status).toBe("replaced");
      expect((await publicOf())?.misses).toBeUndefined();
      const settled = await executionOf(bundleRun);
      expect(settled).toMatchObject({
        status: "not_landed",
        error:
          "Not landed: a bundle in this run was not seen in any of the blocks it was sent for. Another transaction from the wallet used its nonce first, so its public copy can no longer be mined; no gas was paid for it.",
        transactionHashes: [],
      });
    });

    it("a session that proves the copy replaced ends its run Not landed too", async () => {
      const bundleRun = await run("unconfirmed");
      await setRun(bundleRun, { transactionHashes: [copyEntry] });
      await publicRow(bundleRun, { ageMs: 15 * 60_000 });
      const { manager, session, validation } = await startSession(
        `${PREFIX}next_repl`,
        { transactionCount: 8, minedCount: 8, latestBlock: 600 }
      );
      await manager.endSession(session);
      expect((await rowAt(7))?.status).toBe("replaced");
      expect(validation.warnings.join(" ")).toContain("was replaced");
      expect(await executionOf(bundleRun)).toMatchObject({
        status: "not_landed",
        error: expect.stringContaining(
          "Another transaction from the wallet used its nonce first"
        ),
      });
    });

    it("a mixed run (another send not verified yet) is left to the reconciler when its copy drops", async () => {
      const bundleRun = await run("unconfirmed");
      await setRun(bundleRun, {
        transactionHashes: [
          copyEntry,
          {
            hash: hash("9"),
            nodeId: "other",
            nodeName: "Other",
            chainId: CHAIN_ID,
            verified: false,
            receiptStatus: "not_found",
          },
        ],
      });
      await publicRow(bundleRun);
      sweepChain.view = { transactionCount: 7, latestBlock: 600 };
      for (let i = 0; i < late.PUBLIC_COPY_MISSES_TO_DROP; i += 1) {
        await sweep();
      }
      expect((await rowAt(7))?.status).toBe("dropped");
      const left = await executionOf(bundleRun);
      expect(left?.status).toBe("unconfirmed");
      expect(left?.transactionHashes).toHaveLength(2);
    });

    it("failed over, the fallback's no is unclear: no miss, and a seen still resets", async () => {
      const bundleRun = await run("unconfirmed");
      await publicRow(bundleRun);
      sweepChain.view = { transactionCount: 7, latestBlock: 600 };
      await sweep();
      expect((await publicOf())?.misses).toBe(1);
      sweepChain.failedOver = true;
      for (let i = 0; i < late.PUBLIC_COPY_MISSES_TO_DROP; i += 1) {
        await sweep();
      }
      expect(await publicOf()).toMatchObject({ misses: 1, unclear: 3 });
      expect((await rowAt(7))?.status).toBe("pending");
      // Asked once per sweep: the fallback is not asked twice, the primary not at all.
      expect(sweepChain.copyReads.primary).toBe(1);
      expect(sweepChain.copyReads.fallback).toBe(
        1 + late.PUBLIC_COPY_MISSES_TO_DROP
      );
      sweepChain.seen = { primary: false, fallback: true, extra: false };
      await sweep();
      expect(await publicOf()).toMatchObject({ misses: 0, unclear: 0 });
    });

    it("with no fallback configured, the primary alone decides", async () => {
      const bundleRun = await run("unconfirmed");
      await publicRow(bundleRun);
      sweepChain.noFallback = true;
      sweepChain.view = { transactionCount: 7, latestBlock: 600 };
      for (let i = 0; i < late.PUBLIC_COPY_MISSES_TO_DROP; i += 1) {
        await sweep();
      }
      expect((await rowAt(7))?.status).toBe("dropped");
      expect(sweepChain.copyReads).toEqual({
        primary: late.PUBLIC_COPY_MISSES_TO_DROP,
        fallback: 0,
      });
    });

    it("the nonce mined with none found, too young for proof: left pending, no miss", async () => {
      const bundleRun = await run("unconfirmed");
      await publicRow(bundleRun);
      sweepChain.view = {
        transactionCount: 8,
        countAt: () => 8,
        latestBlock: 600,
      };
      await sweep();
      await sweep();
      await sweep();
      expect((await rowAt(7))?.status).toBe("pending");
      expect((await publicOf())?.misses).toBeUndefined();
    });

    it("marks a copy never sent only on its own pending row", async () => {
      const bundleRun = await run("running");
      const { manager, session } = await publicRow(bundleRun);
      await manager.markPublicCopyRefused(
        { ...session, executionId: `${bundleRun}_other` },
        7
      );
      expect((await publicOf())?.accepted).toBeUndefined();
      await setRow(7, { status: "dropped" });
      await manager.markPublicCopyRefused(session, 7);
      expect((await publicOf())?.accepted).toBeUndefined();
      await setRow(7, { status: "pending" });
      await manager.markPublicCopyRefused(session, 7);
      expect((await publicOf())?.accepted).toBe(false);
    });

    it("a session leaves a public row older than a day to the plain bundle rules (dropped)", async () => {
      const bundleRun = await run("unconfirmed");
      await publicRow(bundleRun, { ageMs: 25 * HOUR_MS });
      const { manager, session, validation } = await startSession(
        `${PREFIX}next_old`,
        { transactionCount: 8, minedCount: 7, latestBlock: 600 }
      );
      await manager.endSession(session);
      expect(validation.warnings.join(" ")).not.toContain("not mined yet");
      // Past the day the sweep and in-flight stop too: the window rule frees the nonce.
      expect((await rowAt(7))?.status).toBe("dropped");
    });

    it("livePublicCopy and livePublicCopySql agree on every shape of row", async () => {
      const mine = await run("unconfirmed");
      const other = await run("unconfirmed");
      const entry = (executionId: string, extra: object = {}) => ({
        executionId,
        hashes: [H1, H3],
        signedAt: Date.now(),
        ...extra,
      });
      const copy = (extra: object = {}) => ({
        public: { hash: H3, kind: "with-bundle", at: Date.now(), ...extra },
      });
      const shapes: [string, number | null, object[], boolean][] = [
        ["accepted absent", 102, [entry(mine, copy())], true],
        ["accepted true", 102, [entry(mine, copy({ accepted: true }))], true],
        ["accepted null", 102, [entry(mine, copy({ accepted: null }))], true],
        ["refused", 102, [entry(mine, copy({ accepted: false }))], false],
        [
          "another run's last entry",
          102,
          [entry(mine, copy()), entry(other)],
          false,
        ],
        ["another run's entry with a copy", 102, [entry(other, copy())], false],
        ["no last target block", null, [entry(mine, copy())], false],
        ["no public field", 102, [entry(mine)], false],
        ["no entries", 102, [], false],
      ];
      for (const [index, [, lastTargetBlock, bundleRuns]] of shapes.entries()) {
        await db.insert(ext.pendingTransactions).values({
          walletAddress: WALLET,
          chainId: CHAIN_ID,
          nonce: 20 + index,
          txHash: H3,
          executionId: mine,
          workflowId: WORKFLOW_ID,
          lastTargetBlock,
          bundleRuns: bundleRuns as never,
        });
      }
      const rows = await db
        .select({
          nonce: ext.pendingTransactions.nonce,
          txHash: ext.pendingTransactions.txHash,
          executionId: ext.pendingTransactions.executionId,
          lastTargetBlock: ext.pendingTransactions.lastTargetBlock,
          bundleRuns: ext.pendingTransactions.bundleRuns,
          live: history.livePublicCopySql(),
        })
        .from(ext.pendingTransactions)
        .where(eq(ext.pendingTransactions.walletAddress, WALLET));
      for (const [index, [name, , , expected]] of shapes.entries()) {
        const row = rows.find((candidate) => candidate.nonce === 20 + index);
        expect([name, row?.live]).toEqual([name, expected]);
        expect([
          name,
          history.livePublicCopy(row as never) !== undefined,
        ]).toEqual([name, expected]);
      }
    });

    it("a refused copy past its window is a plain bundle row: dropped by the window rule, never miss-counted, never named", async () => {
      const bundleRun = await run("unconfirmed");
      const { manager, session } = await publicRow(bundleRun);
      await manager.markPublicCopyRefused(session, 7);
      expect(
        await new nonces.NonceManager().pendingPublicCopyHash(
          WALLET,
          CHAIN_ID,
          7
        )
      ).toBeUndefined();
      sweepChain.view = { transactionCount: 7, latestBlock: 600 };
      await sweep();
      expect((await rowAt(7))?.status).toBe("dropped");
      expect((await publicOf())?.misses).toBeUndefined();
    });

    it("the sweep confirms a mined copy instead of counting a miss", async () => {
      const bundleRun = await run("unconfirmed");
      await publicRow(bundleRun);
      sweepChain.view = {
        transactionCount: 8,
        countAt: () => 8,
        latestBlock: 600,
        mined: { [H3]: 1 },
      };
      const result = await sweep();
      expect(result.landed).toBe(1);
      expect(await rowAt(7)).toMatchObject({ status: "confirmed", txHash: H3 });
    });

    /** `count` live copies sent through the user's RPC (they never drop), at nonces from 100, `ageMs` ago. */
    async function userCopies(count: number, ageMs: number) {
      const owner = await run("unconfirmed");
      const at = Date.now() - ageMs;
      await db.insert(ext.pendingTransactions).values(
        Array.from({ length: count }, (_, i) => ({
          walletAddress: WALLET,
          chainId: CHAIN_ID,
          nonce: 100 + i,
          txHash: hashOf(3000 + i),
          executionId: owner,
          workflowId: WORKFLOW_ID,
          status: "pending",
          lastTargetBlock: 102,
          submittedAt: new Date(at + i),
          bundleRuns: [
            {
              executionId: owner,
              hashes: [hashOf(3000 + i)],
              signedAt: at,
              public: {
                hash: hashOf(3000 + i),
                kind: "with-bundle" as const,
                at,
                via: "user" as const,
                accepted: true,
              },
            },
          ],
        }))
      );
    }

    it("copies that never drop cannot hold the sweep's slots: an older droppable copy is dropped in three sweeps", async () => {
      const bundleRun = await run("unconfirmed");
      await publicRow(bundleRun, { ageMs: 30 * 60_000 });
      await userCopies(201, 10 * 60_000);
      sweepChain.view = { transactionCount: 7, latestBlock: 600 };
      for (let i = 0; i < late.PUBLIC_COPY_MISSES_TO_DROP; i += 1) {
        await sweep();
      }
      expect((await rowAt(7))?.status).toBe("dropped");
      // Every examination stamps the copy, the user's included.
      expect((await rowAt(100))?.bundleRuns.at(-1)?.public?.checkedAt).toEqual(
        expect.any(Number)
      );
    });

    it("a pass that read fewer copies than its limit writes no checkedAt", async () => {
      const bundleRun = await run("unconfirmed");
      await publicRow(bundleRun, { ageMs: 15 * 60_000 });
      sweepChain.view = { transactionCount: 7, latestBlock: 600 };
      await sweep();
      expect((await publicOf())?.misses).toBe(1);
      expect((await publicOf())?.checkedAt).toBeUndefined();
    });

    it("a pass cut by its deadline stamps the copies it reached, so the next pass reaches the newer one", async () => {
      const owner = await run("unconfirmed");
      const at = Date.now() - 30 * 60_000;
      await db.insert(ext.pendingTransactions).values(
        [100, 101, 102].map((nonce) => ({
          walletAddress: WALLET,
          chainId: CHAIN_ID,
          nonce,
          txHash: hashOf(4000 + nonce),
          executionId: owner,
          workflowId: WORKFLOW_ID,
          status: "pending",
          lastTargetBlock: 102,
          // Oldest first: 100, 101, then 102.
          submittedAt: new Date(at + nonce),
          bundleRuns: [
            {
              executionId: owner,
              hashes: [hashOf(4000 + nonce)],
              signedAt: at,
              public: {
                hash: hashOf(4000 + nonce),
                kind: "with-bundle" as const,
                at,
              },
            },
          ],
        }))
      );
      sweepChain.view = { transactionCount: 7, latestBlock: 600 };
      const missesAt = async (nonce: number) =>
        (await rowAt(nonce))?.bundleRuns.at(-1)?.public?.misses;
      await cutSweep(2, "getTransactionCount");
      expect(await missesAt(100)).toBe(1);
      expect(await missesAt(102)).toBeUndefined();
      expect(
        (await rowAt(102))?.bundleRuns.at(-1)?.public?.checkedAt
      ).toBeUndefined();
      await cutSweep(2, "getTransactionCount");
      expect(await missesAt(102)).toBe(1);
    });

    it("a newer droppable copy behind 201 older ones that never drop is reached on the next sweep", async () => {
      const bundleRun = await run("unconfirmed");
      await userCopies(201, 30 * 60_000);
      await publicRow(bundleRun, { ageMs: 10 * 60_000 });
      sweepChain.view = { transactionCount: 7, latestBlock: 600 };
      await sweep();
      expect((await publicOf())?.misses).toBeUndefined();
      await sweep();
      expect((await publicOf())?.misses).toBe(1);
      expect((await publicOf())?.checkedAt).toEqual(expect.any(Number));
    });

    it("a drop settle and a late landing leave billable as it was", async () => {
      const bundleRun = await run("unconfirmed");
      await setRun(bundleRun, { billable: false });
      await logStep(bundleRun, "write-1", {
        success: true,
        route: "bundle",
        included: false,
        pending: true,
        transactionHash: H3,
      });
      await publicRow(bundleRun);
      sweepChain.view = { transactionCount: 7, latestBlock: 600 };
      for (let i = 0; i < late.PUBLIC_COPY_MISSES_TO_DROP; i += 1) {
        await sweep();
      }
      expect(await executionOf(bundleRun)).toMatchObject({
        status: "not_landed",
        billable: false,
      });
      sweepChain.view = {
        transactionCount: 8,
        countAt: () => 8,
        latestBlock: 700,
        mined: { [H3]: 1 },
      };
      await sweep();
      expect(await executionOf(bundleRun)).toMatchObject({
        status: "success",
        billable: false,
      });
    });

    it("a drop settle needs every other hash marked verified: an entry with no verified key blocks it", async () => {
      const { settleDroppedPublicCopy } = await import(
        "@/lib/web3/bundles/late-landing"
      );
      const bundleRun = await run("unconfirmed");
      const { verified: _verified, ...unmarked } = {
        hash: hash("9"),
        nodeId: "other",
        nodeName: "Other",
        chainId: CHAIN_ID,
        verified: true,
      };
      await setRun(bundleRun, { transactionHashes: [copyEntry, unmarked] });
      expect(
        await settleDroppedPublicCopy(
          bundleRun,
          copyRow,
          [H3],
          "public-copy-dropped"
        )
      ).toBe(false);
      expect(await statusOf(bundleRun)).toBe("unconfirmed");
    });

    it("a drop settle writes nothing when the run's hashes change between its read and its write", async () => {
      const { settleDroppedPublicCopy } = await import(
        "@/lib/web3/bundles/late-landing"
      );
      const bundleRun = await run("unconfirmed");
      await setRun(bundleRun, { transactionHashes: [copyEntry] });
      const verifiedMeanwhile = {
        hash: hash("8"),
        nodeId: "other",
        nodeName: "Other",
        chainId: CHAIN_ID,
        verified: true,
      };
      // The read sees the copy alone; a verified hash lands before the write.
      const realSelect = db.select.bind(db);
      const select = vi.spyOn(db, "select").mockImplementationOnce(((
        fields: never
      ) => ({
        from: (table: never) => ({
          where: async (condition: never) => {
            const rows = await realSelect(fields).from(table).where(condition);
            await setRun(bundleRun, {
              transactionHashes: [copyEntry, verifiedMeanwhile],
            });
            return rows;
          },
        }),
      })) as never);
      try {
        expect(
          await settleDroppedPublicCopy(
            bundleRun,
            copyRow,
            [H3],
            "public-copy-dropped"
          )
        ).toBe(false);
      } finally {
        select.mockRestore();
      }
      const left = await executionOf(bundleRun);
      expect(left?.status).toBe("unconfirmed");
      expect(left?.transactionHashes?.map((entry) => entry.hash)).toEqual([
        H3,
        hash("8"),
      ]);
    });

    it("a drop settle writes nothing when a row with one of the run's hashes is confirmed between its read and its write", async () => {
      const { settleDroppedPublicCopy } = await import(
        "@/lib/web3/bundles/late-landing"
      );
      const bundleRun = await run("unconfirmed");
      await setRun(bundleRun, { transactionHashes: [copyEntry] });
      // The read sees the copy unread; the copy is mined and its row confirmed before the write.
      const realSelect = db.select.bind(db);
      const select = vi.spyOn(db, "select").mockImplementationOnce(((
        fields: never
      ) => ({
        from: (table: never) => ({
          where: async (condition: never) => {
            const rows = await realSelect(fields).from(table).where(condition);
            await db.insert(ext.pendingTransactions).values({
              walletAddress: WALLET,
              chainId: CHAIN_ID,
              nonce: 7,
              txHash: H3,
              executionId: bundleRun,
              status: "confirmed",
            });
            return rows;
          },
        }),
      })) as never);
      try {
        expect(
          await settleDroppedPublicCopy(
            bundleRun,
            copyRow,
            [H3],
            "public-copy-dropped"
          )
        ).toBe(false);
      } finally {
        select.mockRestore();
      }
      expect(await executionOf(bundleRun)).toMatchObject({
        status: "unconfirmed",
        transactionHashes: [copyEntry],
      });
    });

    it("a drop settle is held only by its own row: the copy's hash confirmed at another nonce does not hold it", async () => {
      const { settleDroppedPublicCopy } = await import(
        "@/lib/web3/bundles/late-landing"
      );
      const bundleRun = await run("unconfirmed");
      await setRun(bundleRun, { transactionHashes: [copyEntry] });
      await db.insert(ext.pendingTransactions).values({
        walletAddress: WALLET,
        chainId: CHAIN_ID,
        nonce: 9,
        txHash: H3,
        executionId: bundleRun,
        status: "confirmed",
      });
      expect(
        await settleDroppedPublicCopy(
          bundleRun,
          copyRow,
          [H3],
          "public-copy-dropped"
        )
      ).toBe(true);
      expect(await statusOf(bundleRun)).toBe("not_landed");
    });

    it("a session marks a copy replaced only on the row it read: a row confirmed meanwhile stays confirmed", async () => {
      const bundleRun = await run("unconfirmed");
      await setRun(bundleRun, { transactionHashes: [copyEntry] });
      await publicRow(bundleRun, { ageMs: 15 * 60_000 });
      const chain = provider({
        transactionCount: 8,
        minedCount: 8,
        latestBlock: 600,
      });
      const read = chain.getTransactionReceipt;
      let raced = false;
      chain.getTransactionReceipt = async (h: string) => {
        if (!raced) {
          raced = true;
          await setRow(7, { status: "confirmed", txHash: hash("9") });
        }
        return await read(h);
      };
      const manager = new nonces.NonceManager();
      const { session } = await manager.startSession(
        WALLET,
        CHAIN_ID,
        `${PREFIX}race_repl`,
        chain as never
      );
      await manager.endSession(session);
      expect(raced).toBe(true);
      expect(await rowAt(7)).toMatchObject({
        status: "confirmed",
        txHash: hash("9"),
      });
      expect(await statusOf(bundleRun)).toBe("unconfirmed");
    });

    it("the sweep never touches a copy inside its window", async () => {
      const bundleRun = await run("running");
      await publicRow(bundleRun, { ageMs: 10_000 });
      sweepChain.view = { transactionCount: 7, latestBlock: 600 };
      await sweep();
      await sweep();
      await sweep();
      expect((await rowAt(7))?.status).toBe("pending");
      expect(
        (await rowAt(7))?.bundleRuns.at(-1)?.public?.misses
      ).toBeUndefined();
    });
  });
});
