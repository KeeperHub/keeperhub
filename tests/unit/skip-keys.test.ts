import { describe, expect, it } from "vitest";
import {
  addSkipKey,
  hasSkipKey,
  REPEAT_WINDOW_MS,
  readSkipKeys,
  SKIP_OTHER_KEYS_MAX,
  SKIP_RUNS_MAX,
  type SkipKeys,
  splitKey,
} from "@/lib/workflow/skip-keys";

const empty = (): SkipKeys => readSkipKeys(null);

/** Seeded generator so a failure reproduces. */
function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return state / 2_147_483_648;
  };
}

describe("splitKey", () => {
  it("splits numbered keys and leaves others whole", () => {
    expect(splitKey("block:wf:1:123")).toEqual({
      stream: "block:wf:1",
      n: 123,
    });
    expect(splitKey("slot:wf:1:0")).toEqual({ stream: "slot:wf:1", n: 0 });
    expect(splitKey("custom:abc")).toBeNull();
    expect(splitKey("12")).toBeNull();
    expect(splitKey("block:wf:1:")).toBeNull();
    expect(splitKey("block:wf:1:1234567890123456")).toBeNull();
    expect(splitKey(`${"x".repeat(201)}:1`)).toBeNull();
  });
});

describe("skip key set", () => {
  it("never answers a key it was not given and always one it was (seeded oracle)", () => {
    for (let seed = 1; seed <= 40; seed++) {
      const next = random(seed);
      let keys = empty();
      const counted = new Set<string>();
      let block = 1000;
      // Few irregularities, so no run is dropped by the cap and the set is exact.
      for (let i = 0; i < 400; i++) {
        const roll = next();
        if (roll < 0.01) {
          block += 2 + Math.floor(next() * 5);
        } else if (roll < 0.02) {
          block -= 1 + Math.floor(next() * 3);
        } else {
          block += 1;
        }
        const key = `block:wf:1:${block}`;
        expect(hasSkipKey(keys, key)).toBe(counted.has(key));
        if (!counted.has(key)) {
          keys = addSkipKey(keys, key, 1_000_000 + i);
          counted.add(key);
        }
      }
      for (let n = 900; n <= block + 20; n++) {
        const key = `block:wf:1:${n}`;
        expect(hasSkipKey(keys, key)).toBe(counted.has(key));
      }
    }
  });

  it("keeps a regular stream (every block or every Nth) as one run", () => {
    let keys = empty();
    for (let n = 10; n <= 3000; n += 1) {
      keys = addSkipKey(keys, `block:wf:1:${n}`, n);
    }
    expect(keys.runs["block:wf:1"]).toEqual([[10, 3000, 1, 3000]]);
    let every5 = empty();
    for (let n = 100; n <= 600; n += 5) {
      every5 = addSkipKey(every5, `slot:wf:1:${n}`, n);
    }
    expect(every5.runs["slot:wf:1"]).toEqual([[100, 600, 5, 600]]);
    expect(hasSkipKey(every5, "slot:wf:1:105")).toBe(true);
    expect(hasSkipKey(every5, "slot:wf:1:106")).toBe(false);
  });

  it("stays bounded under scattered keys and never answers a false repeat", () => {
    const next = random(7);
    let keys = empty();
    const counted = new Set<string>();
    for (let i = 0; i < 2000; i++) {
      const key =
        next() < 0.5
          ? `block:wf:1:${Math.floor(next() * 100_000)}`
          : `x:${Math.floor(next() * 100_000)}a`;
      if (hasSkipKey(keys, key)) {
        // Dropping old entries may forget a key, never invent one.
        expect(counted.has(key)).toBe(true);
        continue;
      }
      keys = addSkipKey(keys, key, i);
      counted.add(key);
    }
    const runs = Object.values(keys.runs).flat();
    expect(runs.length).toBeLessThanOrEqual(SKIP_RUNS_MAX);
    expect(keys.other.length).toBeLessThanOrEqual(SKIP_OTHER_KEYS_MAX);
    expect(JSON.stringify(keys).length).toBeLessThan(2000);
  });

  it("drops entries last touched before the repeat window", () => {
    let keys = addSkipKey(empty(), "block:wf:1:5", 0);
    keys = addSkipKey(keys, "other-key", 0);
    keys = addSkipKey(keys, "block:wf:1:9", REPEAT_WINDOW_MS + 1);
    expect(keys.runs["block:wf:1"]).toEqual([[9, 9, 1, REPEAT_WINDOW_MS + 1]]);
    expect(keys.other).toEqual([]);
  });

  it("reads malformed output as an empty set", () => {
    expect(
      readSkipKeys({ runs: { s: [[1, 2, 0, 3], "x"] }, other: [1] })
    ).toEqual(empty());
    expect(readSkipKeys("text")).toEqual(empty());
  });
});
