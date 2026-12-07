import { dispatch } from "./dispatch.js";
import {
  SCHEDULE_PROGRESS_ANNOTATION,
  TICK_INTERVAL_MS,
  parseScheduleProgress,
  passWindowStart,
  takeoverWindowStart,
} from "./schedule-progress.js";

// How far past the minute boundary (:00) each tick fires. 2 s ensures cron
// occurrences (which land at :00) are always comfortably in the past without
// pushing the trigger time close to the 5-second SLA ceiling.
export const TICK_OFFSET_MS = Number(process.env.TICK_OFFSET_MS ?? 2_000);

/**
 * Returns the number of milliseconds until the next tick target:
 * the start of the next wall-clock minute plus TICK_OFFSET_MS.
 *
 * Example: if now is 09:00:42.500 and TICK_OFFSET_MS=2000 the next target
 * is 09:01:02.000, so this returns ~19_500 ms.
 */
function msUntilNextTick(): number {
  const msIntoMinute = Date.now() % TICK_INTERVAL_MS;
  if (msIntoMinute < TICK_OFFSET_MS) {
    // Still early in the current minute: fire at TICK_OFFSET_MS of this minute.
    return TICK_OFFSET_MS - msIntoMinute;
  }
  // Past the target for this minute: wait to the same offset in the next minute.
  return TICK_INTERVAL_MS - msIntoMinute + TICK_OFFSET_MS;
}

/**
 * Drives the aligned minute-boundary dispatch loop, but only while this
 * instance is the leader. `start()` is called on acquiring leadership and
 * `stop()` on losing it, so a standby holds an idle ticker and never dispatches.
 */
export class ScheduleTicker {
  // Start of the next window; moves to a pass's `now` only when it succeeds.
  private windowStart = new Date(0);
  // `now` of this term's last pass, whether it succeeded or failed.
  private attemptedThrough: Date | null = null;
  // Failed passes in a row this term; only a run of them is clamped.
  private consecutiveFailures = 0;
  // Progress for the next leader: what was handed to us until one of our
  // passes finishes, then the end of that pass.
  private handedOn: Date | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = true;
  // Bumped on every start; a tick from an earlier term is stale.
  private term = 0;

  constructor(private readonly isLeader: () => boolean) {}

  start(annotations: Readonly<Record<string, string>>): void {
    if (!this.stopped) {
      return;
    }
    this.stopped = false;
    this.term += 1;
    const now = new Date();
    this.handedOn = parseScheduleProgress(
      annotations[SCHEDULE_PROGRESS_ANNOTATION],
      now,
    );
    this.windowStart = takeoverWindowStart(this.handedOn, now);
    this.attemptedThrough = null;
    this.consecutiveFailures = 0;
    console.log("[Dispatcher] Became leader, running initial dispatch...");
    void this.tick();
  }

  stop(): void {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    console.log("[Dispatcher] Stopped dispatching (no longer leader)");
  }

  /** Lease annotations handing the finished progress to the next leader. */
  progressAnnotations(): Record<string, string> {
    if (!this.handedOn) {
      return {};
    }
    return {
      [SCHEDULE_PROGRESS_ANNOTATION]: this.handedOn.toISOString(),
    };
  }

  private scheduleNext(): void {
    if (this.stopped) {
      return;
    }
    const delay = msUntilNextTick();
    this.timer = setTimeout(() => {
      void this.tick();
    }, delay);
  }

  private async tick(): Promise<void> {
    if (this.stopped) {
      return;
    }
    const term = this.term;
    const now = new Date();
    const from = passWindowStart(
      this.windowStart,
      this.attemptedThrough,
      this.consecutiveFailures,
    );
    const finished = await this.runOnce(from, now);
    // Leadership flapped mid-pass: the new term owns progress and the timer.
    if (term !== this.term) {
      return;
    }
    this.attemptedThrough = now;
    if (finished) {
      this.windowStart = now;
      this.handedOn = now;
      this.consecutiveFailures = 0;
    } else {
      this.consecutiveFailures += 1;
    }
    this.scheduleNext();
  }

  /** Runs one pass; true only when dispatch() covered the whole window. */
  private async runOnce(from: Date, now: Date): Promise<boolean> {
    // Defense in depth: a timer may fire in the narrow window between losing
    // leadership and stop() landing. Never dispatch unless we still hold it.
    if (!this.isLeader()) {
      console.warn("[Dispatcher] Skipping dispatch: not leader");
      return false;
    }
    try {
      await dispatch(from, now);
      return true;
    } catch (error) {
      console.error("[Dispatcher] Dispatch failed:", error);
      return false;
    }
  }
}
