import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

type Holder = { lockedBy: string; lockedAt: Date };

const h = vi.hoisted(() => ({
  // Virtual wall clock: every sleep moves it.
  now: 0,
  sleeps: [] as number[],
  inserted: [] as { lockedAt: Date; expiresAt: Date }[],
  insertWins: false,
  takes: 0,
  // The live holder at the virtual time, and whether it has a bundle row then.
  holderAt: (() => undefined) as (now: number) => Holder | undefined,
  bundleAt: (() => false) as (now: number) => boolean,
  // Whether the wallet sent a bundle on the chain lately.
  sendsBundles: true,
  // The lock frees at this virtual time (taken by the next take after it).
  freeAt: Number.POSITIVE_INFINITY,
  joinResult: "joined" as "joined" | "full" | "workflow-waiting",
  joined: 0,
  left: 0,
  renewed: 0,
  // Whether a renewal finds the waiter's row (false: it lapsed and was cleared).
  renewHolds: true,
  // Bundle-row reads of the holder.
  bundleReads: 0,
}));

vi.mock("@/lib/sleep", () => ({
  sleep: async (ms: number) => {
    h.sleeps.push(ms);
    h.now += ms;
    vi.setSystemTime(h.now);
  },
}));

vi.mock("@/lib/web3/wallet-lock-queue", () => ({
  firstInLine: () => ({}),
  walletLockMaxWaiters: () => 3,
  joinWaitQueue: async () => {
    h.joined += 1;
    return h.joinResult === "joined"
      ? { key: "k", walletAddress: "0x", chainId: 1, renewedAt: h.now }
      : h.joinResult;
  },
  renewWaiter: async () => {
    h.renewed += 1;
    return h.renewHolds;
  },
  leaveWaitQueue: async () => {
    h.left += 1;
  },
}));

vi.mock("@/lib/db", () => ({
  db: {
    insert: () => ({
      values: (row: { lockedAt: Date; expiresAt: Date }) => {
        h.inserted.push(row);
        return {
          onConflictDoNothing: () => ({
            returning: async () =>
              h.insertWins ? [{ walletAddress: "0x" }] : [],
          }),
        };
      },
    }),
    // The prior-holder read names lockedAt; the bundle row read names nonce.
    select: (fields: Record<string, unknown>) => ({
      from: () => ({
        // The session's own reads after the take (reconcile, max pending) find nothing.
        where: () =>
          Object.assign(Promise.resolve([]), {
            orderBy: async () => [],
            limit: async () => {
              if ("lockedAt" in fields) {
                const holder = h.holderAt(h.now);
                return holder
                  ? [{ ...holder, expiresAt: new Date(h.now + 300_000) }]
                  : [];
              }
              if ("nonce" in fields) {
                h.bundleReads += 1;
                return h.bundleAt(h.now) ? [{ nonce: 7 }] : [];
              }
              if ("submittedAt" in fields) {
                return h.sendsBundles ? [{ submittedAt: new Date() }] : [];
              }
              return [];
            },
          }),
      }),
    }),
    update: () => ({
      set: (fields: Record<string, unknown>) => ({
        where: () => ({
          returning: async () => {
            // The take sets lockedBy to the taker; a release sets it to null.
            if (typeof fields.lockedBy === "string") {
              h.takes += 1;
              return h.now >= h.freeAt ? [{ walletAddress: "0x" }] : [];
            }
            return [];
          },
        }),
      }),
    }),
  },
}));

vi.mock("@/lib/logging", () => ({
  ErrorCategory: {
    INFRASTRUCTURE: "infrastructure",
    CONFIGURATION: "configuration",
  },
  logSystemError: vi.fn(),
  logSystemWarn: vi.fn(),
  logUserError: vi.fn(),
  logWarn: vi.fn(),
}));

import { classifyExecutionError } from "@/lib/errors/classify";
import {
  BUNDLE_PRE_RECORD_MS,
  LONGEST_BUNDLE_HOLD_MS,
  MAX_BUNDLE_WINDOW_MS,
} from "@/lib/web3/bundles/bundle-history";
import {
  BUNDLE_WAITER_POLL_MS,
  HOLDER_BUNDLE_CHECK_MS,
  NonceLockWaitEndedError,
  NonceManager,
  WalletBusyError,
} from "@/lib/web3/nonce-manager";

const WALLET = "0x1234567890123456789012345678901234567890";
const START = 1_800_000_000_000;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  h.now = START;
  vi.setSystemTime(START);
  h.sleeps = [];
  h.inserted = [];
  h.insertWins = false;
  h.takes = 0;
  h.holderAt = () => undefined;
  h.bundleAt = () => false;
  h.sendsBundles = true;
  h.freeAt = Number.POSITIVE_INFINITY;
  h.joinResult = "joined";
  h.joined = 0;
  h.left = 0;
  h.renewed = 0;
  h.renewHolds = true;
  h.bundleReads = 0;
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const PLAIN_WAIT_MS = 120_000;
// The waiter's margin past a holder's budget (holder and waiter clocks differ).
const MARGIN_MS = 8000;
// The longest single pause: a bundle holder's poll.
const MAX_PAUSE_MS = 3000;

const at = (offsetMs: number): Date => new Date(START + offsetMs);
const elapsed = (): number => h.now - START;

function startSession(options: { waitUntil?: number } = {}) {
  const provider = { getTransactionCount: async () => 0 };
  return new NonceManager().startSession(
    WALLET,
    1,
    "exec-waiter",
    provider as unknown as import("ethers").Provider,
    options
  );
}

async function waitForLock(): Promise<void> {
  await expect(startSession()).rejects.toThrow(/Wallet is saturated/);
}

function expectEndNear(endMs: number): void {
  expect(elapsed()).toBeGreaterThanOrEqual(endMs);
  expect(elapsed()).toBeLessThanOrEqual(endMs + MAX_PAUSE_MS);
}

describe("nonce lock waits in wall-clock time", () => {
  it("keeps the plain 120 s wait when no bundle holds the wallet", async () => {
    h.holderAt = () => ({
      lockedBy: "exec-normal",
      lockedAt: at(-BUNDLE_PRE_RECORD_MS - 60_000),
    });
    await waitForLock();
    expectEndNear(PLAIN_WAIT_MS);
    expect(PLAIN_WAIT_MS).toBeLessThan(LONGEST_BUNDLE_HOLD_MS);
  });

  it("behind a normal holder retries every 200 ms (within 10 %), as before the queue, and never queues", async () => {
    h.holderAt = () => ({ lockedBy: "exec-normal", lockedAt: at(-600_000) });
    await waitForLock();
    // The last pause may be cut short at the budget's end.
    for (const pause of h.sleeps.slice(0, -1)) {
      expect(pause).toBeGreaterThanOrEqual(180);
      expect(pause).toBeLessThanOrEqual(220);
    }
    expect(h.takes).toBeGreaterThan(540);
    expect(h.takes).toBeLessThanOrEqual(667);
    expect(h.joined).toBe(0);
    expect(h.renewed).toBe(0);
    // The holder's bundle row is read about once a second, not on every retry.
    expect(h.bundleReads).toBeLessThanOrEqual(PLAIN_WAIT_MS / 1000 + 2);
  });

  it("joins the queue once a normal holder is followed by a bundle holder", async () => {
    h.holderAt = (now) =>
      now < START + 30_000
        ? { lockedBy: "exec-normal", lockedAt: at(-600_000) }
        : { lockedBy: "exec-bundle", lockedAt: at(30_000) };
    h.bundleAt = (now) => now >= START + 30_000;
    h.freeAt = START + 60_000;
    await startSession();
    expect(h.joined).toBe(1);
    expect(h.left).toBe(1);
  });

  it("joins again, at the back, when its waiter row lapsed and was cleared", async () => {
    h.holderAt = () => ({ lockedBy: "exec-bundle", lockedAt: at(0) });
    h.bundleAt = () => true;
    h.renewHolds = false;
    h.freeAt = START + 12_000;
    await startSession();
    expect(h.joined).toBeGreaterThan(1);
    expect(h.joined).toBe(h.renewed + 1);
  });

  it("waits out the longest hold of a bundle holding the wallet before it fails", async () => {
    h.holderAt = () => ({ lockedBy: "exec-bundle", lockedAt: at(0) });
    h.bundleAt = () => true;
    await waitForLock();
    expectEndNear(LONGEST_BUNDLE_HOLD_MS + MARGIN_MS);
  });

  it("behind a bundle, checks every quarter slot or so, never every 200 ms", async () => {
    h.holderAt = () => ({ lockedBy: "exec-bundle", lockedAt: at(0) });
    h.bundleAt = () => true;
    await waitForLock();
    // 1.5 to 3 s, except the two cut short at a budget's end (120 s, then the hold's).
    const short = h.sleeps.filter((pause) => pause < 1500);
    expect(short.length).toBeLessThanOrEqual(2);
    expect(Math.max(...h.sleeps)).toBeLessThanOrEqual(MAX_PAUSE_MS);
    expect(h.takes).toBeLessThan(
      (LONGEST_BUNDLE_HOLD_MS + MARGIN_MS) / 1500 + 2
    );
  });

  it("takes the lock as soon as a bundle holder releases it early", async () => {
    h.holderAt = () => ({ lockedBy: "exec-bundle", lockedAt: at(0) });
    h.bundleAt = () => true;
    h.freeAt = START + 12_000;
    await startSession();
    expect(elapsed()).toBeGreaterThanOrEqual(12_000);
    expect(elapsed()).toBeLessThanOrEqual(12_000 + MAX_PAUSE_MS);
    expect(h.left).toBe(1);
  });

  it("waits once for a new holder still inside its pre-record budget, then fails when it recorded no bundle", async () => {
    // A young holder took the lock at 100 s; at 120 s it is still preparing.
    h.holderAt = (now) => ({
      lockedBy: now < START + 100_000 ? "exec-old" : "exec-young",
      lockedAt: now < START + 100_000 ? at(-600_000) : at(100_000),
    });
    await waitForLock();
    expectEndNear(100_000 + BUNDLE_PRE_RECORD_MS + MARGIN_MS);
  });

  it("keeps the plain wait behind a young holder on a wallet that sends no bundles here", async () => {
    h.holderAt = () => ({ lockedBy: "exec-young", lockedAt: at(100_000) });
    h.sendsBundles = false;
    await waitForLock();
    expectEndNear(PLAIN_WAIT_MS);
  });

  it("waits out the hold of a holder that recorded its bundle while the waiter waited for it", async () => {
    h.holderAt = () => ({ lockedBy: "exec-young", lockedAt: at(100_000) });
    // Its row lands after the preparing wait was granted.
    h.bundleAt = (now) => now >= START + 130_000;
    await waitForLock();
    expectEndNear(100_000 + LONGEST_BUNDLE_HOLD_MS + MARGIN_MS);
  });

  it("waits for a holder's pre-record budget only once, whoever holds the lock next", async () => {
    h.holderAt = (now) =>
      now < START + 140_000
        ? { lockedBy: "exec-young", lockedAt: at(100_000) }
        : { lockedBy: "exec-young-2", lockedAt: at(140_000) };
    await waitForLock();
    expectEndNear(100_000 + BUNDLE_PRE_RECORD_MS + MARGIN_MS);
  });

  it("keeps a dead holder's lock past any bundle window it left", async () => {
    h.insertWins = true;
    // Stops right after the lock is taken: the chain read fails.
    const provider = {
      getTransactionCount: async () => {
        throw new Error("rpc down");
      },
    };
    await expect(
      new NonceManager().startSession(
        WALLET,
        1,
        "exec-holder",
        provider as unknown as import("ethers").Provider
      )
    ).rejects.toThrow("rpc down");
    const [lock] = h.inserted;
    expect(lock.expiresAt.getTime() - lock.lockedAt.getTime()).toBeGreaterThan(
      MAX_BUNDLE_WINDOW_MS
    );
    // Taken at once: it never queued.
    expect(h.joined).toBe(0);
  });
});

describe("the wait constants", () => {
  it("pins the queue limit, the waiter lease and the poll behind a bundle", async () => {
    const queue = await vi.importActual<
      typeof import("@/lib/web3/wallet-lock-queue")
    >("@/lib/web3/wallet-lock-queue");
    expect(queue.DEFAULT_WALLET_LOCK_MAX_WAITERS).toBe(3);
    expect(queue.WAITER_TTL_MS).toBe(30_000);
    expect(queue.WAITER_RENEW_MS).toBe(10_000);
    expect(BUNDLE_WAITER_POLL_MS).toBe(3000);
    expect(HOLDER_BUNDLE_CHECK_MS).toBe(1000);
  });
});

describe("the wallet's queue", () => {
  it("fails at once with a wallet-busy error when the queue behind a bundle is full, sending nothing", async () => {
    h.holderAt = () => ({ lockedBy: "exec-bundle", lockedAt: at(0) });
    h.bundleAt = () => true;
    h.joinResult = "full";
    const failure = await startSession().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(WalletBusyError);
    expect((failure as Error).message).toBe(
      `Wallet is busy: ${WALLET.toLowerCase()} already has 3 runs or writes waiting to send on chain 1 while a bundle step holds it, so nothing was sent. A wallet sends one transaction at a time, a bundle step holds it until its bundle lands or its blocks pass, and at most one run of each workflow waits behind it. Send less often from this wallet, or spread the writes over more wallets; for a Block trigger, turn on "Skip if the previous run is still running".`
    );
    expect(h.sleeps).toEqual([]);
    expect(h.left).toBe(0);
    // A limit of 1 reads in the singular.
    expect(new WalletBusyError(WALLET, 1, 1).message).toContain(
      "already has 1 run or write waiting to send on chain 1"
    );
  });

  it("says a run of the same workflow already waits when that is why it is refused", async () => {
    h.holderAt = () => ({ lockedBy: "exec-bundle", lockedAt: at(0) });
    h.bundleAt = () => true;
    h.joinResult = "workflow-waiting";
    const failure = await startSession().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(WalletBusyError);
    expect((failure as Error).message).toBe(
      `Wallet is busy: a run of this workflow already waits to send from ${WALLET.toLowerCase()} on chain 1 while a bundle step holds it, so nothing was sent. A wallet sends one transaction at a time, a bundle step holds it until its bundle lands or its blocks pass, and at most one run of each workflow waits behind it. Send less often from this wallet, or spread the writes over more wallets; for a Block trigger, turn on "Skip if the previous run is still running".`
    );
    expect(h.sleeps).toEqual([]);
  });

  it("with no waiting allowed says so instead of counting 0, and every text is a user error", () => {
    const texts = [
      new WalletBusyError(WALLET, 1, 3).message,
      new WalletBusyError(WALLET, 1, 1).message,
      new WalletBusyError(WALLET, 1, 3, "workflow-waiting").message,
      new WalletBusyError(WALLET, 1, 0).message,
    ];
    expect(texts[3]).toContain(
      `Wallet is busy: no run or write may wait to send from ${WALLET} on chain 1 while a bundle step holds it, so nothing was sent.`
    );
    expect(texts[3]).not.toContain("0 runs");
    // No run may wait, so the advice does not promise one per workflow.
    expect(texts[3]).toContain(
      'A wallet sends one transaction at a time, a bundle step holds it until its bundle lands or its blocks pass. Send less often from this wallet, or spread the writes over more wallets; for a Block trigger, turn on "Skip if the previous run is still running".'
    );
    expect(texts[3]).not.toContain("waits behind it");
    for (const text of texts.slice(0, 3)) {
      expect(text).toContain(
        "and at most one run of each workflow waits behind it."
      );
    }
    for (const text of texts) {
      expect(classifyExecutionError(text), text).toEqual({
        errorCategory: "configuration",
        errorType: "user",
        code: null,
      });
    }
  });

  it("leaves the queue when it gives up", async () => {
    h.holderAt = () => ({ lockedBy: "exec-bundle", lockedAt: at(0) });
    h.bundleAt = () => true;
    await waitForLock();
    expect(h.joined).toBe(1);
    expect(h.left).toBe(1);
    expect(h.renewed).toBeGreaterThan(0);
  });
});

describe("a lock wait bounded by the caller", () => {
  it("stops at the wait limit with its own error, before the plain budget", async () => {
    h.holderAt = () => ({ lockedBy: "exec-bundle", lockedAt: at(0) });
    h.bundleAt = () => true;
    await expect(startSession({ waitUntil: START })).rejects.toBeInstanceOf(
      NonceLockWaitEndedError
    );
    // One try: the limit had passed, so it never queued or slept.
    expect(h.inserted).toHaveLength(1);
    expect(h.sleeps).toEqual([]);
    expect(h.joined).toBe(0);
  });

  it("never sleeps past the wait limit", async () => {
    h.holderAt = () => ({ lockedBy: "exec-bundle", lockedAt: at(0) });
    h.bundleAt = () => true;
    await expect(
      startSession({ waitUntil: START + 10_000 })
    ).rejects.toBeInstanceOf(NonceLockWaitEndedError);
    expect(Math.abs(elapsed() - 10_000)).toBeLessThan(2);
    expect(h.left).toBe(1);
  });
});
