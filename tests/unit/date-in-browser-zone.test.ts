import { afterEach, describe, expect, it } from "vitest";
import { dateInBrowserZone, readUnixTime } from "@/lib/web3/unix-time";

const ZONE = process.env.TZ;

afterEach(() => {
  process.env.TZ = ZONE;
});

describe("dateInBrowserZone", () => {
  it("adds the zone's offset on that day, summer and winter", () => {
    process.env.TZ = "Europe/Paris";
    expect(dateInBrowserZone("2026-12-01 14:00")).toBe(
      "2026-12-01T14:00:00+01:00"
    );
    expect(dateInBrowserZone(" 2026-07-01T14:00:05 ")).toBe(
      "2026-07-01T14:00:05+02:00"
    );
    process.env.TZ = "America/St_Johns";
    expect(dateInBrowserZone("2026-12-01")).toBe("2026-12-01T00:00:00-03:30");
    process.env.TZ = "UTC";
    expect(dateInBrowserZone("2026-12-01 14:00")).toBe(
      "2026-12-01T14:00:00+00:00"
    );
  });

  it("moves an hour the clocks skip forward, never back", () => {
    process.env.TZ = "Europe/Paris";
    expect(dateInBrowserZone("2026-03-29 02:30")).toBe(
      "2026-03-29T03:30:00+02:00"
    );
  });

  it("leaves any other text alone", () => {
    for (const text of [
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

  it("lets a date that is not real be refused as one", () => {
    const text = dateInBrowserZone("2026-02-31 10:00");
    expect(readUnixTime(text, { strict: true })).toEqual({
      ok: false,
      reason: "This is not a real date and time.",
    });
  });
});
