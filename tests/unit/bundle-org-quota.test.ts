import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import {
  bundleSendsInHour,
  DEFAULT_ORG_HOURLY_BUNDLE_LIMIT,
  orgHourlyBundleLimit,
} from "@/lib/web3/bundles/org-quota";

const HOUR = 3_600_000;
const NOW = 10 * HOUR;

describe("bundleSendsInHour", () => {
  it("counts each row's sends inside the last hour exactly while a row is not full", () => {
    expect(
      bundleSendsInHour(
        [[NOW - HOUR - 1, NOW - HOUR + 1, NOW - 1], [NOW - 5, NOW + 1], []],
        NOW,
        20
      )
    ).toEqual({ sends: 3, estimated: false });
  });

  it("estimates a full row (older sends dropped) from its rate over the kept span", () => {
    // 20 kept sends in the last 10 minutes: 120 an hour.
    const full = Array.from(
      { length: 20 },
      (_, i) => NOW - 600_000 + i * 30_000
    );
    expect(bundleSendsInHour([full], NOW, 20)).toEqual({
      sends: 120,
      estimated: true,
    });
    // A full row with one send before the hour cannot have dropped any in it.
    expect(
      bundleSendsInHour([[NOW - 2 * HOUR, ...full.slice(1)]], NOW, 20)
    ).toEqual({ sends: 19, estimated: false });
  });

  it("never counts fewer than the sends it kept (oracle over random rows)", () => {
    let seed = 7;
    const next = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed / 2_147_483_648;
    };
    for (let round = 0; round < 200; round++) {
      const rows = Array.from({ length: 1 + Math.floor(next() * 4) }, () =>
        Array.from({ length: Math.floor(next() * 21) }, () =>
          Math.floor(NOW - next() * 2 * HOUR)
        )
      );
      const exact = rows
        .flat()
        .filter((t) => t > NOW - HOUR && t <= NOW).length;
      const counted = bundleSendsInHour(rows, NOW, 20);
      expect(counted.sends).toBeGreaterThanOrEqual(exact);
      // Estimated exactly when it counted more than it kept.
      expect(counted.estimated).toBe(counted.sends > exact);
    }
  });
});

describe("orgHourlyBundleLimit", () => {
  it("reads BUNDLE_SEND_ORG_HOURLY_LIMIT as a positive whole number, else 120", () => {
    expect(orgHourlyBundleLimit("30")).toBe(30);
    for (const raw of [undefined, "", "0", "-5", "1.5", "lots"]) {
      expect(orgHourlyBundleLimit(raw)).toBe(DEFAULT_ORG_HOURLY_BUNDLE_LIMIT);
    }
    expect(DEFAULT_ORG_HOURLY_BUNDLE_LIMIT).toBe(120);
  });
});
