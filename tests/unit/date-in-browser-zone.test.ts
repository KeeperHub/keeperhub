import { afterEach, describe, expect, it, vi } from "vitest";
import { dateInBrowserZone, readUnixTime } from "@/lib/web3/unix-time";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("dateInBrowserZone", () => {
  it("adds the zone's offset on that day, summer and winter", () => {
    vi.stubEnv("TZ", "Europe/Paris");
    expect(dateInBrowserZone("2026-12-01 14:00")).toBe(
      "2026-12-01T14:00:00+01:00"
    );
    expect(dateInBrowserZone(" 2026-07-01T14:00:05 ")).toBe(
      "2026-07-01T14:00:05+02:00"
    );
    vi.stubEnv("TZ", "America/St_Johns");
    expect(dateInBrowserZone("2026-12-01 00:00")).toBe(
      "2026-12-01T00:00:00-03:30"
    );
    vi.stubEnv("TZ", "UTC");
    expect(dateInBrowserZone("2026-12-01 14:00")).toBe(
      "2026-12-01T14:00:00+00:00"
    );
  });

  it("moves an hour the clocks skip forward, never back", () => {
    vi.stubEnv("TZ", "Europe/Paris");
    expect(dateInBrowserZone("2026-03-29 02:30")).toBe(
      "2026-03-29T03:30:00+02:00"
    );
  });

  it.each([
    ["Europe/Paris", "2026-10-25 02:30", "2026-10-25T02:30:00+01:00"],
    ["America/New_York", "2026-11-01 01:30", "2026-11-01T01:30:00-05:00"],
    ["Australia/Lord_Howe", "2026-04-05 01:45", "2026-04-05T01:45:00+10:30"],
    ["Asia/Kathmandu", "2026-06-01 09:00", "2026-06-01T09:00:00+05:45"],
  ])("%s: %s, the later one of an hour that comes twice", (zone, text, out) => {
    vi.stubEnv("TZ", zone);
    expect(dateInBrowserZone(text)).toBe(out);
  });

  it("rounds a fraction up, so it is never early", () => {
    vi.stubEnv("TZ", "UTC");
    expect(dateInBrowserZone("2026-12-31 23:59:59.1")).toBe(
      "2027-01-01T00:00:00+00:00"
    );
    expect(dateInBrowserZone("2026-12-01 14:00:00.0")).toBe(
      "2026-12-01T14:00:00+00:00"
    );
  });

  it("leaves any other text alone", () => {
    for (const text of [
      "2026-12-01",
      "",
      "1796126400",
      "2026-12-01T12:00:00Z",
      "2026-12-01T12:00:00+02:00",
      "{{Read.result}}",
      "tomorrow",
    ]) {
      expect(dateInBrowserZone(text), text).toBeUndefined();
    }
  });

  it.each([
    "2026-02-31 10:00",
    "2027-02-29 14:00",
    "2026-12-01 24:00",
    "2026-12-01 14:60",
  ])("adds no zone to %s, which is not real", (text) => {
    expect(dateInBrowserZone(text)).toBeUndefined();
  });

  it.each([
    ["2026-12-01 14:00 UTC", "2026-12-01T14:00Z"],
    ["2026-12-01 14:00 Z", "2026-12-01T14:00Z"],
    ["2026-12-01 14:00 +01:00", "2026-12-01T14:00+01:00"],
    ["2026-12-01 14:00:00.5 UTC", "2026-12-01T14:00:00.5Z"],
    ["2026-12-01 14:00:30 -0330", "2026-12-01T14:00:30-0330"],
    ["2026-12-01 14:00utc", "2026-12-01T14:00Z"],
    ["2026-12-01T14:00:05 GMT", "2026-12-01T14:00:05Z"],
  ])("reads the zone of %s in any browser zone", (text, out) => {
    vi.stubEnv("TZ", "America/New_York");
    expect(dateInBrowserZone(text)).toBe(out);
    expect(readUnixTime(out, { strict: true }).ok).toBe(true);
  });

  it("takes the later time where the clocks go back two hours", () => {
    vi.stubEnv("TZ", "Antarctica/Troll");
    expect(dateInBrowserZone("2027-10-31 01:00")).toBe(
      "2027-10-31T01:00:00+00:00"
    );
  });

  it("leaves a year below 100 as typed", () => {
    expect(dateInBrowserZone("0050-01-01 10:00")).toBeUndefined();
  });
});
