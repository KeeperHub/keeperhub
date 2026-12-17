import { beforeEach, describe, expect, it } from "vitest";
import {
  builderRps,
  DEFAULT_BUILDER_RPS,
  resetBuilderTurns,
  takeBuilderTurn,
} from "@/lib/web3/bundles/builder-rate";

describe("takeBuilderTurn", () => {
  let clock = 0;
  const slept: number[] = [];
  const turn = (key = "a", rps = 20, maxWaitMs = 1000) =>
    takeBuilderTurn(key, {
      rps,
      maxWaitMs,
      now: () => clock,
      sleep: async (ms) => {
        slept.push(ms);
      },
    });

  beforeEach(() => {
    resetBuilderTurns();
    clock = 0;
    slept.length = 0;
  });

  it("lets a second's worth through at once, then spaces requests 1/rps apart", async () => {
    for (let i = 0; i < 20; i++) {
      expect(await turn()).toBe(true);
    }
    expect(slept).toEqual([]);
    expect(await turn()).toBe(true);
    expect(await turn()).toBe(true);
    expect(slept).toEqual([50, 100]);
  });

  it("refuses a turn more than the longest wait away, reserving nothing", async () => {
    for (let i = 0; i < 40; i++) {
      await turn();
    }
    // 40 taken at t=0: the next is due 1,050 ms past the burst.
    expect(await turn("a", 20, 1000)).toBe(false);
    clock = 100;
    expect(await turn("a", 20, 1000)).toBe(true);
    expect(slept.at(-1)).toBe(950);
  });

  it("never lets more than rps per second plus the burst through over time (oracle)", async () => {
    let allowed = 0;
    for (clock = 0; clock < 10_000; clock += 7) {
      if (await turn("a", 20, 0)) {
        allowed += 1;
      }
    }
    // 10 s at 20/s, plus the first second's burst.
    expect(allowed).toBeLessThanOrEqual(20 * 10 + 20);
    expect(allowed).toBeGreaterThanOrEqual(20 * 10);
  });

  it("keeps a budget per builder", async () => {
    for (let i = 0; i < 40; i++) {
      await turn("a");
    }
    expect(await turn("a")).toBe(false);
    expect(await turn("b")).toBe(true);
  });

  it("with under one a second, the first goes at once", async () => {
    expect(await turn("a", 0.5)).toBe(true);
    expect(slept).toEqual([]);
    expect(await turn("a", 0.5)).toBe(false);
  });
});

describe("builderRps", () => {
  it("reads BUNDLE_BUILDER_RPS, else 20", () => {
    expect(builderRps("5")).toBe(5);
    expect(builderRps("2.5")).toBe(2.5);
    for (const raw of [undefined, "", "0", "-1", "abc"]) {
      expect(builderRps(raw)).toBe(DEFAULT_BUILDER_RPS);
    }
  });
});
