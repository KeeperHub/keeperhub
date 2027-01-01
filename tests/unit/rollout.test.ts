import { afterEach, describe, expect, it, vi } from "vitest";

const { mockLogWarn, mockLogInfo, mockLogSystemError } = vi.hoisted(() => ({
  mockLogWarn: vi.fn(),
  mockLogInfo: vi.fn(),
  mockLogSystemError: vi.fn(),
}));
vi.mock("@/lib/logging", () => ({
  ErrorCategory: { CONFIGURATION: "configuration" },
  logWarn: mockLogWarn,
  logInfo: mockLogInfo,
  logSystemError: mockLogSystemError,
}));

import {
  isEnabledForOrg,
  isRolloutActive,
  splitByRollout,
} from "@/lib/rollout";
import {
  bundlesOfferedToOrg,
  isBundleAutoFeeActive,
  isBundleAutoFeeEnabledForOrg,
  isBundleSendEnabledForOrg,
  reportBundleSetup,
} from "@/lib/web3/bundles/rollout";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("isEnabledForOrg", () => {
  it.each([
    [undefined, false],
    ["", false],
    ["off", false],
    [" all ", true],
    ["orgs:org-a, org-b", true],
    ["orgs:org-b", false],
    ["orgs:", false],
    ["percent:100", true],
    ["percent:0", false],
    ["percent:abc", false],
    ["percent:0x64", false],
    ["percent:1e2", false],
    ["percent: 100", false],
    ["percent:100abc", false],
    ["percent:-5", false],
    ["nonsense", false],
    ["on", false],
    ["true", false],
    ["ALL", false],
  ])("rollout %s -> %s for org-a", (rollout, expected) => {
    expect(isEnabledForOrg("org-a", rollout)).toBe(expected);
  });

  // The parser before it was shared, kept here as the reference.
  function previousParser(org: string, rollout: string | undefined): boolean {
    const value = rollout?.trim() ?? "";
    if (value === "" || value === "off") {
      return false;
    }
    if (value === "all") {
      return true;
    }
    if (value.startsWith("orgs:")) {
      return value
        .slice("orgs:".length)
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean)
        .includes(org);
    }
    if (value.startsWith("percent:")) {
      const percent = Number(value.slice("percent:".length));
      if (!Number.isFinite(percent) || percent <= 0) {
        return false;
      }
      let hash = 0x81_1c_9d_c5;
      for (let i = 0; i < org.length; i += 1) {
        hash ^= org.charCodeAt(i);
        hash = Math.imul(hash, 0x01_00_01_93);
      }
      return (hash >>> 0) % 100 < Math.min(percent, 100);
    }
    return false;
  }

  it.each([
    "off",
    "",
    "all",
    " all ",
    "orgs:org-1",
    "orgs:org-1, org-7,org-42",
    "percent:0",
    "percent:1",
    "percent:10",
    "percent:12.5",
    "percent:50",
    "percent:99",
    "percent:100",
    "percent:150",
  ])("gives failure alerts the same orgs as before for %j", (rollout) => {
    for (let i = 0; i < 300; i += 1) {
      const org = `org-${i}`;
      expect(isEnabledForOrg(org, rollout)).toBe(previousParser(org, rollout));
    }
  });

  it("only ever adds organizations as the percentage grows", () => {
    const ids = Array.from({ length: 200 }, (_, i) => `org-${i}`);
    const at10 = ids.filter((id) => isEnabledForOrg(id, "percent:10"));
    const at50 = new Set(ids.filter((id) => isEnabledForOrg(id, "percent:50")));
    expect(at10.length).toBeGreaterThan(0);
    for (const id of at10) {
      expect(at50.has(id)).toBe(true);
    }
  });
});

describe("isRolloutActive", () => {
  it.each([
    [undefined, false],
    [" ", false],
    ["off", false],
    ["all", true],
    ["orgs:x", true],
    ["percent:5", true],
    ["orgs:", false],
    ["percent:0", false],
    ["percent:0x10", false],
    ["on", false],
    ["true", false],
    ["ALL", false],
    ["garbage", false],
  ])("%s -> %s", (rollout, expected) => {
    expect(isRolloutActive(rollout)).toBe(expected);
  });
});

describe("splitByRollout", () => {
  it("keeps rows of orgs in the rollout; rows with no org are dropped", () => {
    const rows = [{ org: "a" }, { org: "b" }, { org: undefined }];
    const { kept, dropped } = splitByRollout(rows, (r) => r.org, "orgs:a");
    expect(kept).toEqual([{ org: "a" }]);
    expect(dropped).toEqual([{ org: "b" }, { org: undefined }]);
  });
});

describe("isBundleSendEnabledForOrg", () => {
  it("is off when BUNDLE_SEND_ROLLOUT is unset", () => {
    vi.stubEnv("BUNDLE_SEND_ROLLOUT", "");
    expect(isBundleSendEnabledForOrg("org-a")).toBe(false);
  });

  it("reads BUNDLE_SEND_ROLLOUT, not the failure-alerts setting", () => {
    vi.stubEnv("FAILURE_ALERTS_ROLLOUT", "all");
    vi.stubEnv("BUNDLE_SEND_ROLLOUT", "orgs:org-a");
    expect(isBundleSendEnabledForOrg("org-a")).toBe(true);
    expect(isBundleSendEnabledForOrg("org-b")).toBe(false);
  });

  it("accepts an explicit value", () => {
    expect(isBundleSendEnabledForOrg("org-a", "all")).toBe(true);
    expect(isBundleSendEnabledForOrg("org-a", "off")).toBe(false);
  });

  it("refuses a percent, with one warning", () => {
    expect(isBundleSendEnabledForOrg("org-a", "percent:100")).toBe(false);
    expect(isBundleSendEnabledForOrg("org-a", " percent:100")).toBe(false);
    expect(mockLogWarn).toHaveBeenCalledTimes(1);
  });
});

describe("isBundleAutoFeeEnabledForOrg", () => {
  it("is off when unset, and reads its own setting", () => {
    vi.stubEnv("BUNDLE_SEND_ROLLOUT", "all");
    vi.stubEnv("BUNDLE_AUTO_FEE_ROLLOUT", "");
    expect(isBundleAutoFeeEnabledForOrg("org-a")).toBe(false);
    expect(isBundleAutoFeeActive()).toBe(false);
    vi.stubEnv("BUNDLE_AUTO_FEE_ROLLOUT", "orgs:org-a");
    expect(isBundleAutoFeeEnabledForOrg("org-a")).toBe(true);
    expect(isBundleAutoFeeEnabledForOrg("org-b")).toBe(false);
    expect(isBundleAutoFeeActive()).toBe(true);
  });

  it("refuses a percent, with one warning naming the setting", () => {
    mockLogWarn.mockClear();
    expect(isBundleAutoFeeEnabledForOrg("org-a", "percent:100")).toBe(false);
    expect(isBundleAutoFeeActive("percent:100")).toBe(false);
    expect(mockLogWarn).toHaveBeenCalledTimes(1);
    expect(mockLogWarn.mock.calls[0][0]).toContain("BUNDLE_AUTO_FEE_ROLLOUT");
  });
});

describe("bundlesOfferedToOrg", () => {
  const KEY = `0x${"33".repeat(32)}`;

  it("needs both the rollout and a usable searcher key", () => {
    vi.stubEnv("BUNDLE_SEND_ROLLOUT", "orgs:org-a");
    vi.stubEnv("BUNDLE_SEARCHER_PRIVATE_KEY", KEY);
    expect(bundlesOfferedToOrg("org-a")).toBe(true);
    expect(bundlesOfferedToOrg("org-b")).toBe(false);
    for (const bad of ["", "0x12", `0x${"00".repeat(32)}`]) {
      vi.stubEnv("BUNDLE_SEARCHER_PRIVATE_KEY", bad);
      expect(bundlesOfferedToOrg("org-a")).toBe(false);
    }
  });
});

describe("reportBundleSetup", () => {
  it("says nothing with the rollout off, one info line with a good key, one error with a bad one", () => {
    vi.stubEnv("BUNDLE_SEARCHER_PRIVATE_KEY", "");
    reportBundleSetup("off");
    expect(mockLogInfo).not.toHaveBeenCalled();
    expect(mockLogSystemError).not.toHaveBeenCalled();

    vi.stubEnv("BUNDLE_SEARCHER_PRIVATE_KEY", `0x${"33".repeat(32)}`);
    reportBundleSetup("all");
    expect(mockLogInfo).toHaveBeenCalledTimes(1);

    vi.stubEnv("BUNDLE_SEARCHER_PRIVATE_KEY", "0xbad");
    reportBundleSetup("orgs:org-a");
    expect(mockLogSystemError).toHaveBeenCalledTimes(1);
    const [, message, error] = mockLogSystemError.mock.calls[0];
    expect(message).toContain("BUNDLE_SEARCHER_PRIVATE_KEY is invalid");
    expect(String(message) + String(error)).not.toContain("0xbad");
  });
});
