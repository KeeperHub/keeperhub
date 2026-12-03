import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  builderShareDetails,
  formatShare,
  SHARES_CAPTION,
  SHARES_NOT_AVAILABLE,
  sharesCaption,
  usableShares,
} from "@/lib/web3/bundles/builder-shares";

const NOW = Date.parse("2026-11-28T12:00:00Z");
const DAY = 24 * 60 * 60 * 1000;
const measured = (daysAgo: number) => ({
  measuredAt: new Date(NOW - daysAgo * DAY).toISOString(),
  shares: { titan: 0.38 },
});

// The labels in rank order, highest first, then the unranked ones.
function order(details: ReturnType<typeof builderShareDetails>): string[] {
  return [...details.entries()]
    .filter(([, detail]) => detail.rank !== undefined)
    .sort(([, a], [, b]) => (b.rank ?? 0) - (a.rank ?? 0))
    .map(([label]) => label);
}

describe("formatShare", () => {
  it("shows a whole percent, <1% below 1%, and words for 0", () => {
    expect(formatShare(0.384)).toEqual({
      text: "38%",
      srText: ", 38% of sampled blocks",
    });
    expect(formatShare(0.004)).toEqual({
      text: "<1%",
      srText: ", under 1% of sampled blocks",
    });
    expect(formatShare(0.01)?.text).toBe("1%");
    expect(formatShare(0)).toEqual({
      text: "none in sampled blocks",
      srText: ", no blocks in the sample",
      muted: true,
    });
  });

  it("shows nothing for an unmeasured share", () => {
    expect(formatShare(null)).toBeUndefined();
    expect(formatShare(undefined)).toBeUndefined();
    expect(formatShare(Number.NaN)).toBeUndefined();
  });
});

describe("builderShareDetails", () => {
  const shares = { buildernet: 0.32, titan: 0.38, eureka: 0, btcs: 0.02 };

  it("shows a builder's share once: on its own label, the others via it", () => {
    const details = builderShareDetails(
      ["flashbots", "buildernet", "titan", "beaverbuild", "btcs", "eureka"],
      shares
    );
    expect(details.get("buildernet")).toMatchObject({ text: "32%" });
    expect(details.get("flashbots")).toMatchObject({
      text: "via BuilderNet",
      srText: ", reaches the same builder as BuilderNet",
      muted: true,
    });
    // beaverbuild forwards bundles into BuilderNet.
    expect(details.get("beaverbuild")).toMatchObject({
      text: "via BuilderNet",
      muted: true,
    });
    // btcs is counted by its tag.
    expect(details.get("btcs")).toMatchObject({ text: "2%" });
    expect(details.get("eureka")).toMatchObject({
      text: "none in sampled blocks",
    });
    expect(order(details)).toEqual([
      "titan",
      "buildernet",
      "flashbots",
      "beaverbuild",
      "btcs",
      "eureka",
    ]);
  });

  it("keeps a builder's via rows with it when another builder ties it", () => {
    const details = builderShareDetails(["flashbots", "buildernet", "titan"], {
      buildernet: 0.3,
      titan: 0.3,
    });
    expect(order(details)).toEqual(["buildernet", "flashbots", "titan"]);
  });

  it("marks a row without a share not measured when others have one", () => {
    const details = builderShareDetails(["titan", "quasar", "custom"], {
      titan: 0.5,
    });
    expect(details.get("quasar")).toEqual({
      text: "not measured",
      srText: ", not measured",
      muted: true,
    });
    expect(details.get("custom")).toMatchObject({ text: "not measured" });
    expect(details.get("quasar")?.rank).toBeUndefined();
  });

  it("names the owner row in a via row when no label is named after the builder", () => {
    const details = builderShareDetails(["flashbots", "beaverbuild"], shares);
    expect(details.get("flashbots")).toMatchObject({ text: "32%" });
    expect(details.get("beaverbuild")).toMatchObject({
      text: "via Flashbots",
      srText: ", reaches the same builder as Flashbots",
    });
  });

  it("puts the share on the first label when none is named after the builder", () => {
    const details = builderShareDetails(["flashbots"], shares);
    expect(details.get("flashbots")).toMatchObject({ text: "32%" });
  });

  it("shows nothing without shares", () => {
    expect(builderShareDetails(["titan"], undefined).size).toBe(0);
  });
});

describe("usableShares and sharesCaption", () => {
  // A zone ahead of UTC, so a local date would show the next day.
  let savedTz: string | undefined;
  beforeEach(() => {
    savedTz = process.env.TZ;
    process.env.TZ = "Asia/Tokyo";
  });
  afterEach(() => {
    if (savedTz === undefined) {
      delete process.env.TZ;
    } else {
      process.env.TZ = savedTz;
    }
  });

  it("drops shares measured over 30 days ago", () => {
    expect(usableShares(measured(29), NOW)).toEqual(measured(29));
    expect(usableShares(measured(30), NOW)).toEqual(measured(30));
    expect(
      usableShares(
        {
          measuredAt: new Date(NOW - 30 * DAY - 1).toISOString(),
          shares: {},
        },
        NOW
      )
    ).toBeUndefined();
    expect(usableShares(null, NOW)).toBeUndefined();
    expect(
      usableShares({ measuredAt: "not a date", shares: {} }, NOW)
    ).toBeUndefined();
  });

  it("captions fresh, old and missing shares, the UTC date always first", () => {
    expect(SHARES_CAPTION).toBe(
      "Share of blocks each builder built, from a sample of one day's blocks; not a chance of inclusion."
    );
    expect(sharesCaption(measured(1), NOW)).toBe(
      `Measured on 27 Nov 2026 (UTC). ${SHARES_CAPTION}`
    );
    expect(sharesCaption(measured(2), NOW)).toBe(
      `Measured on 26 Nov 2026 (UTC). ${SHARES_CAPTION}`
    );
    expect(sharesCaption(measured(3), NOW)).toBe(
      `Measured on 25 Nov 2026 (UTC), may be out of date. ${SHARES_CAPTION}`
    );
    // The day is the UTC one, also just after midnight UTC.
    expect(
      sharesCaption(
        { measuredAt: "2026-11-27T23:30:00Z", shares: {} },
        Date.parse("2026-11-28T00:30:00Z")
      )
    ).toBe(`Measured on 27 Nov 2026 (UTC). ${SHARES_CAPTION}`);
    expect(
      sharesCaption(
        { measuredAt: "2026-11-28T00:00:00Z", shares: {} },
        Date.parse("2026-11-28T00:30:00Z")
      )
    ).toBe(`Measured on 28 Nov 2026 (UTC). ${SHARES_CAPTION}`);
    expect(sharesCaption(undefined, NOW)).toBe(SHARES_NOT_AVAILABLE);
    expect(SHARES_NOT_AVAILABLE).toBe("Block shares are not available.");
  });

  it("writes a three-letter month, also in September", () => {
    expect(
      sharesCaption(
        { measuredAt: "2026-09-07T03:17:00Z", shares: {} },
        Date.parse("2026-09-07T12:00:00Z")
      )
    ).toBe(`Measured on 7 Sep 2026 (UTC). ${SHARES_CAPTION}`);
  });

  it("marks shares out of date only past 2 days", () => {
    const at = (age: number) =>
      sharesCaption(
        { measuredAt: new Date(NOW - age).toISOString(), shares: {} },
        NOW
      );
    expect(at(2 * DAY)).not.toContain("may be out of date");
    expect(at(2 * DAY + 1)).toContain(", may be out of date.");
  });
});
