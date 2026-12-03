/**
 * The dispatch keys one Skipped row has counted, kept small: numbered keys
 * ("block:<wf>:<chain>:<n>", "slot:...:<n>") as arithmetic runs per stream,
 * other keys as a short list. Membership is exact: a run holds only counted numbers.
 */

// A repeat of a dispatch (HTTP retry within ~17 s, leader overlap, late block) comes well within this.
export const REPEAT_WINDOW_MS = 2 * 60 * 1000;
// Caps that keep a row a few hundred bytes; regular blocks or intervals stay one run.
export const SKIP_RUNS_MAX = 16;
export const SKIP_OTHER_KEYS_MAX = 16;
const STREAM_MAX_LENGTH = 200;
const NUMBER_MAX_DIGITS = 15;
const DIGITS_RE = /^\d+$/;

/** [first, last, step, epoch ms of the last key added]: first, first+step, ..., last. */
export type SkipRun = [number, number, number, number];

export type SkipKeys = {
  runs: Record<string, SkipRun[]>;
  other: [string, number][];
};

// Same rule as hasSkipKey, for the lookup across rows (strict: an array of arrays).
export const SKIP_RUN_PATH =
  "strict $[*] ? (@[0] <= $n && @[1] >= $n && ($n - @[0]) % @[2] == 0)";
export const SKIP_OTHER_PATH = "strict $[*] ? (@[0] == $k)";

/** The stream and number of a numbered key, or null for any other key. */
export function splitKey(key: string): { stream: string; n: number } | null {
  const at = key.lastIndexOf(":");
  if (at <= 0 || at > STREAM_MAX_LENGTH) {
    return null;
  }
  const digits = key.slice(at + 1);
  if (
    digits.length === 0 ||
    digits.length > NUMBER_MAX_DIGITS ||
    !DIGITS_RE.test(digits)
  ) {
    return null;
  }
  return { stream: key.slice(0, at), n: Number(digits) };
}

const isRun = (value: unknown): value is SkipRun =>
  Array.isArray(value) &&
  value.length === 4 &&
  value.every((part) => Number.isSafeInteger(part)) &&
  (value[2] as number) > 0;

/** The key set of a Skipped row's output; anything malformed reads as empty. */
export function readSkipKeys(output: unknown): SkipKeys {
  const keys: SkipKeys = { runs: {}, other: [] };
  if (!output || typeof output !== "object") {
    return keys;
  }
  const { runs, other } = output as { runs?: unknown; other?: unknown };
  if (runs && typeof runs === "object" && !Array.isArray(runs)) {
    for (const [stream, list] of Object.entries(runs)) {
      if (Array.isArray(list)) {
        const valid = list.filter(isRun);
        if (valid.length > 0) {
          keys.runs[stream] = valid.map((run) => [...run] as SkipRun);
        }
      }
    }
  }
  if (Array.isArray(other)) {
    for (const entry of other) {
      if (
        Array.isArray(entry) &&
        typeof entry[0] === "string" &&
        Number.isSafeInteger(entry[1])
      ) {
        keys.other.push([entry[0], entry[1]]);
      }
    }
  }
  return keys;
}

const inRun = ([first, last, step]: SkipRun, n: number): boolean =>
  first <= n && n <= last && (n - first) % step === 0;

/** Whether the set has counted this key. */
export function hasSkipKey(keys: SkipKeys, key: string): boolean {
  const split = splitKey(key);
  if (!split) {
    return keys.other.some(([counted]) => counted === key);
  }
  return (keys.runs[split.stream] ?? []).some((run) => inRun(run, split.n));
}

/** The set with this (uncounted) key added, entries older than the repeat window dropped. */
export function addSkipKey(
  keys: SkipKeys,
  key: string,
  nowMs: number
): SkipKeys {
  const fresh = (t: number) => t > nowMs - REPEAT_WINDOW_MS;
  const runs: Record<string, SkipRun[]> = {};
  for (const [stream, list] of Object.entries(keys.runs)) {
    const kept = list.filter((run) => fresh(run[3]));
    if (kept.length > 0) {
      runs[stream] = kept.map((run) => [...run] as SkipRun);
    }
  }
  let other = keys.other.filter(([, t]) => fresh(t));
  const split = splitKey(key);
  if (split) {
    const list = runs[split.stream] ?? [];
    runs[split.stream] = list;
    // The newest run that this number continues, if any.
    const run = [...list]
      .sort((a, b) => b[3] - a[3])
      .find(([first, last, step]) =>
        first === last ? split.n > last : split.n === last + step
      );
    if (run) {
      if (run[0] === run[1]) {
        run[2] = split.n - run[0];
      }
      run[1] = split.n;
      run[3] = nowMs;
    } else {
      list.push([split.n, split.n, 1, nowMs]);
    }
  } else {
    other = [...other, [key, nowMs]];
  }
  return {
    runs: capRuns(runs),
    other: other.slice(-SKIP_OTHER_KEYS_MAX),
  };
}

/** Keeps the SKIP_RUNS_MAX most recently touched runs across streams. */
function capRuns(runs: Record<string, SkipRun[]>): Record<string, SkipRun[]> {
  const all = Object.entries(runs).flatMap(([stream, list]) =>
    list.map((run) => ({ stream, run }))
  );
  if (all.length <= SKIP_RUNS_MAX) {
    return runs;
  }
  const kept = new Set(
    all
      .sort((a, b) => b.run[3] - a.run[3])
      .slice(0, SKIP_RUNS_MAX)
      .map(({ run }) => run)
  );
  const capped: Record<string, SkipRun[]> = {};
  for (const [stream, list] of Object.entries(runs)) {
    const left = list.filter((run) => kept.has(run));
    if (left.length > 0) {
      capped[stream] = left;
    }
  }
  return capped;
}
