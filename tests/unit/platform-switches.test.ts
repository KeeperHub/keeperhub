import { beforeEach, describe, expect, it, vi } from "vitest";

// Rows the switches query answers with, or an error it throws.
let rows: { name: string }[] = [];
let failWith: Error | undefined;
const reads = vi.fn();

vi.mock("@/lib/db", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: async () => {
          reads();
          if (failWith) {
            throw failWith;
          }
          return rows;
        },
      }),
    }),
  },
}));
vi.mock("@/lib/logging", () => ({
  ErrorCategory: { DATABASE: "database" },
  logSystemWarn: vi.fn(),
}));

import {
  isSwitchedOff,
  OFF_BEFORE_FIRST_READ,
  resetPlatformSwitchCache,
  SWITCH_CACHE_MS,
  switchState,
} from "@/lib/platform-switches";

describe("platform switches", () => {
  beforeEach(() => {
    rows = [];
    failWith = undefined;
    reads.mockClear();
    resetPlatformSwitchCache();
  });

  it("reads a switch off from its row and every other one as on", async () => {
    rows = [{ name: "bundle_send" }];
    expect(await isSwitchedOff("bundle_send", 0)).toBe(true);
    expect(await isSwitchedOff("skip_if_running", 0)).toBe(false);
    expect(reads).toHaveBeenCalledTimes(1);
  });

  it("keeps a read for SWITCH_CACHE_MS, 15 s", () => {
    expect(SWITCH_CACHE_MS).toBe(15_000);
  });

  it("reuses one read within the cache period and reads again after it", async () => {
    expect(await isSwitchedOff("bundle_send", 0)).toBe(false);
    rows = [{ name: "bundle_send" }];
    expect(await isSwitchedOff("bundle_send", SWITCH_CACHE_MS - 1)).toBe(false);
    expect(await isSwitchedOff("bundle_send", SWITCH_CACHE_MS)).toBe(true);
    expect(reads).toHaveBeenCalledTimes(2);
  });

  it("shares one read between concurrent callers", async () => {
    await Promise.all([
      isSwitchedOff("bundle_send", 0),
      isSwitchedOff("missed_slot_runs", 0),
    ]);
    expect(reads).toHaveBeenCalledTimes(1);
  });

  it("before any read worked, a failed read stops bundle sends only; later it keeps the last answer", async () => {
    failWith = new Error("db down");
    expect(await isSwitchedOff("bundle_send", 0)).toBe(true);
    expect(await isSwitchedOff("skip_if_running", 0)).toBe(false);
    expect(await isSwitchedOff("missed_slot_runs", 0)).toBe(false);
    expect(OFF_BEFORE_FIRST_READ).toEqual(["bundle_send"]);
    failWith = undefined;
    expect(await isSwitchedOff("bundle_send", SWITCH_CACHE_MS)).toBe(false);
    failWith = new Error("db down");
    expect(await isSwitchedOff("bundle_send", 2 * SWITCH_CACHE_MS)).toBe(false);
    failWith = undefined;
    rows = [{ name: "bundle_send" }];
    expect(await isSwitchedOff("bundle_send", 3 * SWITCH_CACHE_MS)).toBe(true);
    failWith = new Error("db down");
    expect(await isSwitchedOff("bundle_send", 4 * SWITCH_CACHE_MS)).toBe(true);
  });

  it("tells an operator's off from an off that only means no read has worked yet", async () => {
    failWith = new Error("db down");
    expect(await switchState("bundle_send", 0)).toBe("unread");
    expect(await switchState("skip_if_running", 0)).toBe("on");
    failWith = undefined;
    expect(await switchState("bundle_send", SWITCH_CACHE_MS)).toBe("on");
    rows = [{ name: "bundle_send" }];
    expect(await switchState("bundle_send", 2 * SWITCH_CACHE_MS)).toBe("off");
    // A later failed read keeps the operator's last answer, still an operator's off.
    failWith = new Error("db down");
    expect(await switchState("bundle_send", 3 * SWITCH_CACHE_MS)).toBe("off");
  });

  it("a read that worked first says off as the operator's own", async () => {
    rows = [{ name: "bundle_send" }];
    expect(await switchState("bundle_send", 0)).toBe("off");
  });
});
