/**
 * The wallet lock's queue against a real PostgreSQL: behind a bundle, arrival
 * order, the waiter limit, and waiter rows that never outlive their run; behind
 * a normal holder, no queue and no limit.
 *
 * Prerequisites: a migrated database in DATABASE_URL (pnpm db:migrate).
 */
import { and, eq, like, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

vi.unmock("@/lib/db");
vi.mock("server-only", () => ({}));

import {
  organization,
  users,
  workflowExecutions,
  workflows,
} from "@/lib/db/schema";
import { pendingTransactions, walletLocks } from "@/lib/db/schema-extensions";
import { LONGEST_BUNDLE_HOLD_MS } from "@/lib/web3/bundles/bundle-history";
import {
  NonceManager,
  type NonceSession,
  resetNonceManager,
  WalletBusyError,
} from "@/lib/web3/nonce-manager";
import {
  clearLapsedWaiters,
  DEFAULT_WALLET_LOCK_MAX_WAITERS,
  firstInLine,
  joinWaitQueue,
  renewWaiter,
  WAITER_RENEW_MS,
  WALLET_LOCK_MAX_WAITERS_ENV,
} from "@/lib/web3/wallet-lock-queue";

const shouldSkip =
  !process.env.DATABASE_URL || process.env.SKIP_INFRA_TESTS === "true";

const WALLET = "0x00000000000000000000000000000000000a11ce";
const CHAIN_ID = 31_337;
// Rows for the per-workflow rule: two workflows and their runs.
const PREFIX = `wlq_${Date.now().toString(36)}_`;

const provider = {
  getTransactionCount: async () => 0,
  getTransactionReceipt: async () => null,
  getTransaction: async () => null,
};

function start(
  manager: NonceManager,
  executionId: string
): Promise<{ session: NonceSession }> {
  return manager.startSession(
    WALLET,
    CHAIN_ID,
    executionId,
    provider as unknown as import("ethers").Provider
  );
}

const pause = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

describe.skipIf(shouldSkip)("wallet lock queue (real database)", () => {
  let client: ReturnType<typeof postgres>;
  let db: ReturnType<typeof drizzle>;

  const waiterRows = () =>
    db
      .select()
      .from(walletLocks)
      .where(
        and(
          like(walletLocks.walletAddress, `${WALLET}#wait#%`),
          eq(walletLocks.chainId, CHAIN_ID)
        )
      );

  const clear = async (): Promise<void> => {
    await db
      .delete(walletLocks)
      .where(like(walletLocks.walletAddress, `${WALLET}%`));
    await db
      .delete(pendingTransactions)
      .where(eq(pendingTransactions.walletAddress, WALLET));
  };

  // Polls until the wallet has this many waiter rows (a join can land late on a loaded DB).
  const untilWaiters = async (count: number): Promise<void> => {
    const until = Date.now() + 10_000;
    while ((await waiterRows()).length !== count) {
      if (Date.now() > until) {
        throw new Error(`never reached ${count} waiter rows`);
      }
      await pause(25);
    }
  };

  // Record a pending bundle row for this run under the lock it holds.
  const recordBundle = async (
    executionId: string,
    nonce: number
  ): Promise<void> => {
    await db.insert(pendingTransactions).values({
      walletAddress: WALLET,
      chainId: CHAIN_ID,
      nonce,
      txHash: `0x${String(nonce).padStart(2, "0").repeat(32)}`,
      executionId,
      status: "pending",
      lastTargetBlock: 100,
      submittedAt: new Date(),
    });
  };

  // A session that recorded a pending bundle row under its lock; `end` clears its row, then releases.
  const bundleHolder = async (
    executionId: string
  ): Promise<{ end: () => Promise<void> }> => {
    const manager = new NonceManager();
    const { session } = await start(manager, executionId);
    await recordBundle(executionId, 0);
    return {
      end: async () => {
        await db
          .delete(pendingTransactions)
          .where(eq(pendingTransactions.executionId, executionId));
        await manager.endSession(session);
      },
    };
  };

  const seedRuns = async (): Promise<void> => {
    await db.insert(users).values({
      id: `${PREFIX}user`,
      name: "queue owner",
      email: `${PREFIX}@queue.test`,
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(organization).values({
      id: `${PREFIX}org`,
      name: "Queue",
      slug: `${PREFIX}org`.replaceAll("_", "-"),
      createdAt: new Date(),
    });
    for (const name of ["a", "b"]) {
      await db.insert(workflows).values({
        id: `${PREFIX}wf-${name}`,
        name: `${PREFIX}wf-${name}`,
        userId: `${PREFIX}user`,
        organizationId: `${PREFIX}org`,
        nodes: [],
        edges: [],
      });
    }
    for (const [run, workflow] of [
      ["a1", "a"],
      ["a2", "a"],
      ["b1", "b"],
    ]) {
      await db.insert(workflowExecutions).values({
        id: `${PREFIX}${run}`,
        workflowId: `${PREFIX}wf-${workflow}`,
        userId: `${PREFIX}user`,
        status: "running",
      });
    }
  };

  const unseedRuns = async (): Promise<void> => {
    await client`DELETE FROM workflow_executions WHERE workflow_id LIKE ${`${PREFIX}%`}`;
    await client`DELETE FROM workflows WHERE id LIKE ${`${PREFIX}%`}`;
    await client`DELETE FROM organization WHERE id LIKE ${`${PREFIX}%`}`;
    await client`DELETE FROM users WHERE id LIKE ${`${PREFIX}%`}`;
  };

  beforeAll(async () => {
    client = postgres(process.env.DATABASE_URL as string, { max: 5 });
    db = drizzle(client);
    await seedRuns();
  });

  afterAll(async () => {
    await clear();
    await unseedRuns();
    await client.end();
  });

  beforeEach(async () => {
    resetNonceManager();
    await clear();
  });

  afterEach(() => {
    delete process.env[WALLET_LOCK_MAX_WAITERS_ENV];
  });

  it("behind a bundle, gives a freed lock to the earliest waiter, even when a later one retries faster", async () => {
    const holder = await bundleHolder("exec-holder");

    // The early waiter retries slowly; the late one every few ms.
    const slow = new NonceManager({
      maxLockRetries: 10,
      lockRetryDelayMs: 2000,
    });
    const fast = new NonceManager({
      maxLockRetries: 2000,
      lockRetryDelayMs: 10,
    });
    const order: string[] = [];
    const early = start(slow, "exec-early").then(async ({ session }) => {
      order.push("early");
      await pause(200);
      await slow.endSession(session);
    });
    await untilWaiters(1);
    const late = start(fast, "exec-late").then(async ({ session }) => {
      order.push("late");
      await fast.endSession(session);
    });
    await untilWaiters(2);

    await holder.end();
    await Promise.all([early, late]);
    expect(order).toEqual(["early", "late"]);
    expect(await waiterRows()).toHaveLength(0);
  });

  it("behind a bundle, refuses a waiter past the limit at once, while the queued one still gets the lock", async () => {
    process.env[WALLET_LOCK_MAX_WAITERS_ENV] = "1";
    const holder = await bundleHolder("exec-holder");
    const queued = new NonceManager({
      maxLockRetries: 200,
      lockRetryDelayMs: 50,
    });
    const first = start(queued, "exec-first");
    await untilWaiters(1);

    const before = Date.now();
    const refused = await start(new NonceManager(), "exec-second").catch(
      (error: unknown) => error
    );
    expect(refused).toBeInstanceOf(WalletBusyError);
    expect(Date.now() - before).toBeLessThan(2000);

    await holder.end();
    const { session } = await first;
    expect(session.executionId).toBe("exec-first");
    await queued.endSession(session);
    expect(await waiterRows()).toHaveLength(0);
  });

  it("with a limit of 0, a wallet held by a bundle refuses every new sender", async () => {
    process.env[WALLET_LOCK_MAX_WAITERS_ENV] = "0";
    const holder = await bundleHolder("exec-holder");
    await expect(
      start(new NonceManager(), "exec-other")
    ).rejects.toBeInstanceOf(WalletBusyError);
    await holder.end();
    const { session } = await start(new NonceManager(), "exec-after");
    await new NonceManager().endSession(session);
  });

  it("a lapsed waiter row (a crashed run) neither blocks the lock nor counts toward the limit", async () => {
    process.env[WALLET_LOCK_MAX_WAITERS_ENV] = "1";
    await db.insert(walletLocks).values({
      walletAddress: `${WALLET}#wait#exec-crashed#x`,
      chainId: CHAIN_ID,
      lockedBy: "exec-crashed",
      lockedAt: new Date(Date.now() - 120_000),
      expiresAt: new Date(Date.now() - 60_000),
    });
    const holder = await bundleHolder("exec-holder");
    const waiting = new NonceManager({
      maxLockRetries: 200,
      lockRetryDelayMs: 50,
    });
    const next = start(waiting, "exec-next");
    // Joining cleared the lapsed row.
    const until = Date.now() + 10_000;
    while (
      (await waiterRows()).map((row) => row.lockedBy).join() !== "exec-next"
    ) {
      expect(Date.now()).toBeLessThan(until);
      await pause(25);
    }
    await holder.end();
    const { session } = await next;
    await waiting.endSession(session);
  });

  it(`at the default limit (${DEFAULT_WALLET_LOCK_MAX_WAITERS}), the bundle holder and 3 waiters get the lock in arrival order, and a 4th is refused`, async () => {
    const holder = await bundleHolder("exec-holder");
    const order: string[] = [];
    const waiters: Promise<void>[] = [];
    for (const name of ["w1", "w2", "w3"]) {
      const manager = new NonceManager();
      waiters.push(
        start(manager, `exec-${name}`).then(async ({ session }) => {
          order.push(name);
          await pause(50);
          await manager.endSession(session);
        })
      );
      await untilWaiters(waiters.length);
    }
    await expect(start(new NonceManager(), "exec-w4")).rejects.toBeInstanceOf(
      WalletBusyError
    );
    await holder.end();
    await Promise.all(waiters);
    expect(order).toEqual(["w1", "w2", "w3"]);
    expect(await waiterRows()).toHaveLength(0);
  }, 60_000);

  it("behind a normal holder, 6 concurrent sends all get the lock: no queue, no limit", async () => {
    const holder = new NonceManager();
    const { session: held } = await start(holder, "exec-normal");
    let queued = 0;
    const done: string[] = [];
    const sends = Array.from({ length: 6 }, async (_, i) => {
      const manager = new NonceManager();
      const { session } = await start(manager, `exec-send-${i}`);
      queued = Math.max(queued, (await waiterRows()).length);
      await pause(100);
      done.push(session.executionId);
      await manager.endSession(session);
    });
    for (let i = 0; i < 5; i += 1) {
      await pause(100);
      queued = Math.max(queued, (await waiterRows()).length);
    }
    await holder.endSession(held);
    await Promise.all(sends);
    expect(done).toHaveLength(6);
    expect(queued).toBe(0);
  }, 60_000);

  it("a waiter whose row is gone is behind every live waiter, and its renewal says so", async () => {
    const early = await joinWaitQueue(WALLET, CHAIN_ID, "exec-early", 5);
    const lapsed = await joinWaitQueue(WALLET, CHAIN_ID, "exec-lapsed", 5);
    if (typeof early === "string" || typeof lapsed === "string") {
      throw new Error("unexpected refusal");
    }
    const firstFor = async (waiter: typeof early): Promise<boolean> => {
      const [row] = await db.execute<{ ok: boolean }>(
        sql`SELECT ${firstInLine(WALLET, CHAIN_ID, waiter)} AS ok`
      );
      return row?.ok === true;
    };
    expect(await firstFor(early)).toBe(true);
    expect(await firstFor(lapsed)).toBe(false);
    // The early waiter's row is cleared (it lapsed): the later one is first now.
    await db
      .delete(walletLocks)
      .where(eq(walletLocks.walletAddress, early.key));
    expect(await firstFor(lapsed)).toBe(true);
    // The cleared one is behind the live waiter, never ahead of it.
    expect(await firstFor(early)).toBe(false);
    early.renewedAt = Date.now() - WAITER_RENEW_MS;
    lapsed.renewedAt = Date.now() - WAITER_RENEW_MS;
    expect(await renewWaiter(early)).toBe(false);
    expect(await renewWaiter(lapsed)).toBe(true);
  });

  it("an arrival takes a free lock at once when nobody waits, and never queues", async () => {
    const manager = new NonceManager();
    const { session } = await start(manager, "exec-alone");
    expect(await waiterRows()).toHaveLength(0);
    await manager.endSession(session);
  });

  it("behind a bundle, a second waiting run of the same workflow is refused at once; another workflow's run and the same run's other branch still queue", async () => {
    const holder = await bundleHolder("exec-holder");
    const queued: Promise<void>[] = [];
    const waitFor = (executionId: string): void => {
      const manager = new NonceManager({
        maxLockRetries: 200,
        lockRetryDelayMs: 100,
      });
      queued.push(
        start(manager, executionId).then(({ session }) =>
          manager.endSession(session)
        )
      );
    };
    waitFor(`${PREFIX}a1`);
    await untilWaiters(1);

    const before = Date.now();
    const refused = await start(new NonceManager(), `${PREFIX}a2`).catch(
      (error: unknown) => error
    );
    expect(refused).toBeInstanceOf(WalletBusyError);
    expect((refused as Error).message).toContain(
      "Wallet is busy: a run of this workflow already waits to send from"
    );
    expect(Date.now() - before).toBeLessThan(2000);

    waitFor(`${PREFIX}b1`);
    await untilWaiters(2);
    // A second branch of a1 is the same run, not a second one.
    waitFor(`${PREFIX}a1`);
    await untilWaiters(3);

    await holder.end();
    await Promise.all(queued);
    expect(await waiterRows()).toHaveLength(0);
  }, 60_000);

  it("a queued run outlasts a full-window bundle holder and then a bundle holder ahead of it in the queue", async () => {
    const first = await bundleHolder("exec-h1");
    // The holder keeps its full window: its longest hold ends 8 s from now.
    await db
      .update(walletLocks)
      .set({ lockedAt: new Date(Date.now() - LONGEST_BUNDLE_HOLD_MS) })
      .where(
        and(
          eq(walletLocks.walletAddress, WALLET),
          eq(walletLocks.chainId, CHAIN_ID)
        )
      );
    // Each waiter's own budget (2 s) runs out while the first holder still holds.
    const budget = { maxLockRetries: 10, lockRetryDelayMs: 200 };
    const ahead = new NonceManager(budget);
    const aheadDone = start(ahead, "exec-w1").then(async ({ session }) => {
      // A bundle step too: it holds past the first holder's window.
      await recordBundle("exec-w1", 1);
      await pause(6000);
      await db
        .delete(pendingTransactions)
        .where(eq(pendingTransactions.executionId, "exec-w1"));
      await ahead.endSession(session);
    });
    await untilWaiters(1);
    const behind = new NonceManager(budget);
    const behindDone = start(behind, "exec-w2").then(async ({ session }) => {
      await behind.endSession(session);
      return "sent";
    });
    await untilWaiters(2);
    await pause(3000);
    await first.end();
    await aheadDone;
    expect(await behindDone).toBe("sent");
    expect(await waiterRows()).toHaveLength(0);
  }, 60_000);

  it("a renewal that finds its row lapsed deletes it, and the reaper's sweep clears lapsed waiter rows on every wallet", async () => {
    const waiter = await joinWaitQueue(WALLET, CHAIN_ID, "exec-lapsing", 5);
    if (typeof waiter === "string") {
      throw new Error("unexpected refusal");
    }
    await db
      .update(walletLocks)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(walletLocks.walletAddress, waiter.key));
    waiter.renewedAt = Date.now() - WAITER_RENEW_MS;
    expect(await renewWaiter(waiter)).toBe(false);
    expect(await waiterRows()).toHaveLength(0);

    const other = `${WALLET.slice(0, -4)}beef`;
    await db.insert(walletLocks).values([
      {
        walletAddress: `${WALLET}#wait#exec-dead#x`,
        chainId: CHAIN_ID,
        lockedBy: "exec-dead",
        lockedAt: new Date(Date.now() - 120_000),
        expiresAt: new Date(Date.now() - 60_000),
      },
      {
        walletAddress: `${other}#wait#exec-dead#y`,
        chainId: CHAIN_ID,
        lockedBy: "exec-dead",
        lockedAt: new Date(Date.now() - 120_000),
        expiresAt: new Date(Date.now() - 60_000),
      },
    ]);
    const live = await joinWaitQueue(WALLET, CHAIN_ID, "exec-live", 5);
    // A lapsed lock row (not a waiter) is never touched.
    await db.insert(walletLocks).values({
      walletAddress: other,
      chainId: CHAIN_ID,
      lockedBy: null,
      lockedAt: null,
      expiresAt: new Date(Date.now() - 60_000),
    });
    expect(await clearLapsedWaiters()).toBeGreaterThanOrEqual(1);
    const left = await db
      .select({ key: walletLocks.walletAddress })
      .from(walletLocks)
      .where(
        and(
          like(walletLocks.walletAddress, `${WALLET.slice(0, -4)}%`),
          eq(walletLocks.chainId, CHAIN_ID)
        )
      );
    expect(left.map((row) => row.key).sort()).toEqual(
      [typeof live === "string" ? "" : live.key, other].sort()
    );
    await db.delete(walletLocks).where(eq(walletLocks.walletAddress, other));
  });
});
