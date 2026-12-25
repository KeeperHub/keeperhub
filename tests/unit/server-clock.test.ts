import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { noteServerDate, serverNow } from "@/lib/server-clock";

const DEVICE = Date.parse("2026-12-22T21:00:00.000Z");
const header = (offsetMs: number): string =>
  new Date(DEVICE + offsetMs).toUTCString();

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(DEVICE);
  noteServerDate(header(0));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("serverNow", () => {
  it("follows the server when the device's clock is wrong", () => {
    noteServerDate(header(300_000));
    expect(serverNow()).toBe(DEVICE + 300_000);
    noteServerDate(header(0));
    expect(serverNow()).toBe(DEVICE);
  });

  it("does not jump for the seconds a header is rounded by", () => {
    noteServerDate(header(-1000));
    expect(serverNow()).toBe(DEVICE);
    noteServerDate(header(300_000));
    noteServerDate(header(299_000));
    expect(serverNow()).toBe(DEVICE + 300_000);
  });

  it("keeps the last time without a usable header", () => {
    noteServerDate(header(300_000));
    noteServerDate(null);
    noteServerDate("not a date");
    expect(serverNow()).toBe(DEVICE + 300_000);
  });
});
