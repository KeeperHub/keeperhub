/**
 * The one timer of the Analytics page. It asks a pause after the last answer,
 * never while a request is running or the tab is hidden, and doubles the pause
 * after each error.
 */

export const LIVE_POLL_PAUSE_MS = 10_000;
export const LIVE_POLL_MAX_PAUSE_MS = 60_000;

/** Resolves to false when the server could not answer. */
type LiveRequest = () => Promise<boolean>;

export type LivePoll = {
  /** Runs a request the timer has to wait for, also one the reader made. */
  track: (request: LiveRequest) => Promise<void>;
  stop: () => void;
};

/** `next` says what to ask when the pause is over; null asks nothing. */
export function startLivePoll(next: () => LiveRequest | null): LivePoll {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running = 0;
  let failures = 0;
  let lastAnswerAt = Date.now();
  let stopped = false;

  const arm = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (stopped || running > 0 || document.hidden) {
      return;
    }
    const pause = Math.min(
      LIVE_POLL_PAUSE_MS * 2 ** failures,
      LIVE_POLL_MAX_PAUSE_MS
    );
    timer = setTimeout(fire, Math.max(0, lastAnswerAt + pause - Date.now()));
  };

  const track = async (request: LiveRequest): Promise<void> => {
    running += 1;
    arm();
    let answered = false;
    try {
      answered = await request();
    } finally {
      running -= 1;
      failures = answered ? 0 : failures + 1;
      lastAnswerAt = Date.now();
      arm();
    }
  };

  function fire(): void {
    timer = null;
    const request = next();
    if (request) {
      track(request).catch(() => {
        /* counted as an error in track */
      });
      return;
    }
    lastAnswerAt = Date.now();
    arm();
  }

  document.addEventListener("visibilitychange", arm);
  arm();

  return {
    track,
    stop: (): void => {
      stopped = true;
      document.removeEventListener("visibilitychange", arm);
      arm();
    },
  };
}
