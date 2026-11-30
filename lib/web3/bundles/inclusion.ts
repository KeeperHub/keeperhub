import {
  BUNDLE_BLOCK_MS,
  BUNDLE_WINDOW_MARGIN_BLOCKS,
  findMinedHash,
  type MinedHash,
  type ReceiptView,
} from "./bundle-history";

const POLL_MS = 1000;

// The inclusion watch's poll: a quarter slot, so a decision still lands within the block it is read in.
const WATCH_POLL_MS = 3000;

/** Test hooks for a send's timing; production leaves them unset. */
type SendTiming = { timing?: { pollMs?: number; slotMs?: number } };

export function pollMsOf(input: SendTiming): number {
  return input.timing?.pollMs ?? POLL_MS;
}

/** The poll of a watch decided by new heads (inclusion, the targets passing). */
export function watchPollMsOf(input: SendTiming): number {
  return input.timing?.pollMs ?? WATCH_POLL_MS;
}

export function slotMsOf(input: SendTiming): number {
  return input.timing?.slotMs ?? BUNDLE_BLOCK_MS;
}

export function sleepFor(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

/** Reads the watcher needs; each may throw on an RPC failure. */
export type InclusionReads = {
  latestBlock: () => Promise<number>;
  // The wallet's mined transaction count as of `block`, so both reads agree.
  minedCountAt: (block: number) => Promise<number>;
  receipt: (hash: string) => Promise<ReceiptView>;
};

export type InclusionResult =
  | { kind: "included"; mined: MinedHash }
  // The nonce was used, but by none of our hashes, for several blocks.
  | { kind: "used-elsewhere" }
  | { kind: "not-included" }
  // The window passed before the chain decided it (or could be read).
  | { kind: "undecided"; error?: unknown }
  // With stopAtFirstMiss only: the first unused read past the margin; the miss is not decided yet.
  | { kind: "miss-pending" };

/** What a watch without stopAtFirstMiss can end with. */
export type SettledInclusion = Exclude<
  InclusionResult,
  { kind: "miss-pending" }
>;

/** A read was still out at its deadline: its answer is ignored. */
export class DeadlinePassedError extends Error {
  override readonly name = "DeadlinePassedError" as const;
}

/**
 * `work`, or a DeadlinePassedError once `deadline` (epoch ms) passes first.
 * Past the deadline, only an answer already settled gets through.
 */
export async function beforeDeadline<T>(
  work: Promise<T>,
  deadline: number
): Promise<T> {
  // A read still out at the deadline must not surface as an unhandled rejection.
  work.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new DeadlinePassedError("Deadline passed")),
      Math.max(0, deadline - Date.now())
    );
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

// Blocks a receipt index may lag the nonce before the nonce counts as used elsewhere.
const RECEIPT_LAG_BLOCKS = 2;

// passedAt: the earliest block seen used, set only while the last read showed the nonce used; readAt: the last head read.
// missHead: the head of an unused read past the margin, while a miss awaits its second read on a higher head.
export type WatchState = {
  passedAt?: number;
  readAt?: number;
  missHead?: number;
};

// If the nonce was already used RECEIPT_LAG_BLOCKS back, count the lag from there, so the decision waits on the chain,
// not on when the watch looked. Trusting that count is safe: recheckUsedElsewhere still needs a hash we did not sign.
async function earliestPassedAt(
  reads: InclusionReads,
  at: {
    nonce: number;
    // The head just read, the count there, and passedAt so far.
    block: number;
    countAtHead: number;
    known: number | undefined;
  }
): Promise<number> {
  const { nonce, block, countAtHead, known } = at;
  const back = block - RECEIPT_LAG_BLOCKS;
  if (known !== undefined && known <= back) {
    return known;
  }
  try {
    const earlier = back >= 0 ? await reads.minedCountAt(back) : undefined;
    // A count above the head's cannot come from one chain (mixed nodes or an ignored tag): skip it. An ignored tag that
    // passes this: the extra poll (one WATCH_POLL_MS) narrows it; the recheck's proof is what makes it safe.
    if (earlier !== undefined && earlier > nonce && earlier <= countAtHead) {
      return back;
    }
  } catch {
    // Failed after executeWithFailover's retries, bounded by the window end: count from the heads seen.
  }
  return known ?? block;
}

type PollOptions = {
  nonce: number;
  hashes: readonly string[];
  lastTarget: number;
  // A public copy is out: the pool can mine it after the targets, so never not-included.
  publicOut?: boolean;
  // Return miss-pending on the first unused read past the margin (the fallback's check starts there).
  stopAtFirstMiss?: boolean;
};

// One poll: a block, the nonce at that block, then receipts once it passed. A head already read with the nonce unused
// adds nothing, so only the head is read again; once it passed, the count and receipts are read again.
async function poll(
  options: PollOptions,
  reads: InclusionReads,
  state: WatchState
): Promise<InclusionResult | undefined> {
  const block = await reads.latestBlock();
  const sameHead = block === state.readAt;
  // A head switching back to the used block at the same height is noticed once the head moves.
  if (sameHead && state.passedAt === undefined) {
    return;
  }
  // Read again on the same head too: a sibling block at that height (a reorg, another node) may not use the nonce.
  const count = await reads.minedCountAt(block);
  if (count > options.nonce) {
    state.missHead = undefined;
    const { mined } = await findMinedHash(options.hashes, reads.receipt);
    if (mined) {
      return { kind: "included", mined };
    }
    // Never decide used-elsewhere on the poll that first sees the nonce used: our receipts get one more read
    // (the same head will do).
    const seenBefore = state.passedAt !== undefined;
    // A reorg that swaps which transaction used the nonce keeps passedAt; recheckUsedElsewhere re-reads our receipts.
    const passedAt =
      sameHead && state.passedAt !== undefined
        ? state.passedAt
        : await earliestPassedAt(reads, {
            nonce: options.nonce,
            block,
            countAtHead: count,
            known: state.passedAt,
          });
    state.passedAt = passedAt;
    state.readAt = block;
    return seenBefore && block >= passedAt + RECEIPT_LAG_BLOCKS
      ? { kind: "used-elsewhere" }
      : undefined;
  }
  // Not used at this head: after a reorg or a lagging node, the next sighting is a first sight again. Reads flapping
  // between used and unused decide neither outcome: undecided at the window end.
  state.passedAt = undefined;
  state.readAt = block;
  const pastMargin =
    !options.publicOut &&
    block > options.lastTarget + BUNDLE_WINDOW_MARGIN_BLOCKS;
  if (!pastMargin) {
    state.missHead = undefined;
    return;
  }
  // A miss: two unused reads past the margin with no used read between, the second on a higher head. A node stale
  // across heads can still decide it: accepted, as a late landing re-settles the run and used-elsewhere needs proof.
  if (state.missHead !== undefined && block > state.missHead) {
    return { kind: "not-included" };
  }
  if (state.missHead === undefined) {
    state.missHead = block;
    return options.stopAtFirstMiss ? { kind: "miss-pending" } : undefined;
  }
  return;
}

type WatchOptions = PollOptions & { pollMs: number; windowEnd: number };
type Sleep = (ms: number) => Promise<void>;

/**
 * Watch for one of a bundle's hashes to be mined at `nonce`, polling every
 * `pollMs` until the chain decides it or `windowEnd` (epoch ms) passes.
 * Read errors keep it polling; wall time alone never says "not included".
 * With `publicOut` it ends only included, used elsewhere or undecided. Pass the
 * `state` of a watch that stopped at miss-pending to go on from where it was.
 */
export function watchInclusion(
  options: WatchOptions & { stopAtFirstMiss: true },
  reads: InclusionReads,
  sleep?: Sleep,
  state?: WatchState
): Promise<InclusionResult>;
export function watchInclusion(
  options: WatchOptions & { stopAtFirstMiss?: false },
  reads: InclusionReads,
  sleep?: Sleep,
  state?: WatchState
): Promise<SettledInclusion>;
export async function watchInclusion(
  options: WatchOptions,
  reads: InclusionReads,
  sleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  state: WatchState = {}
): Promise<InclusionResult> {
  let lastError: unknown;
  for (;;) {
    try {
      // A read stuck in RPC failover must not hold the lock past the window.
      const result = await beforeDeadline(
        poll(options, reads, state),
        options.windowEnd
      );
      if (result) {
        return result;
      }
      lastError = undefined;
    } catch (error) {
      lastError = error;
    }
    if (Date.now() >= options.windowEnd) {
      return { kind: "undecided", error: lastError };
    }
    await sleep(Math.min(options.pollMs, options.windowEnd - Date.now()));
    if (Date.now() >= options.windowEnd) {
      return { kind: "undecided", error: lastError };
    }
  }
}
