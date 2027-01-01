// @vitest-environment jsdom
// Every Send as, and every bundle setting in each state it can be saved in.
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import "@/lib/workflow/editor/extensions";
import { ActionConfigRenderer } from "@/components/workflow/config/action-config-renderer";
import { BundleSettingsBox } from "@/components/workflow/config/bundle-settings-box";
import { bundleTipsText } from "@/lib/web3/bundles/editor-text";
import { planTips, toGwei } from "@/lib/web3/bundles/plan";
import type { BundleSendMode } from "@/lib/web3/send-mode";
import {
  setEditorBundlesEnabled,
  setEditorSendModeChains,
} from "@/lib/workflow/editor/send-mode-chains";
import { findActionById } from "@/plugins/registry";

const BUILDERS = ["flashbots", "titan", "quasar"];
const MODES = ["bundle", "bundle-and-public"] as const;
const GWEI = BigInt(1_000_000_000);
const MAX_FEE_GWEI = 10_000;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubEnv("TZ", "Europe/Paris");
  vi.stubEnv("NEXT_PUBLIC_GAS_SPONSORSHIP_ENABLED", "true");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "fetch",
    vi.fn(() => new Promise(() => undefined))
  );
  vi.useFakeTimers({ now: new Date("2027-01-05T10:00:00Z") });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function Box({
  mode,
  initial,
}: {
  mode: BundleSendMode;
  initial: Record<string, unknown>;
}) {
  const [config, setConfig] = useState(initial);
  return (
    <BundleSettingsBox
      builders={BUILDERS}
      config={config}
      mode={mode}
      onUpdateConfig={(key, value) =>
        setConfig((current) => ({ ...current, [key]: value }))
      }
    />
  );
}

function draw(mode: BundleSendMode, config: Record<string, unknown>): string {
  act(() =>
    root.render(<Box initial={{ sendMode: mode, ...config }} mode={mode} />)
  );
  return container.textContent ?? "";
}

const setting = (key: string): HTMLInputElement | null =>
  container.querySelector(`[data-setting="${key}"]`);

// Each pair: the saved value, and whether the page must mark it.
const NUMBERS: [string, unknown, boolean][] = [
  ["bundleBlocks", undefined, false],
  ["bundleBlocks", "", false],
  ["bundleBlocks", "1", false],
  ["bundleBlocks", 3, false],
  ["bundleBlocks", "5", false],
  ["bundleBlocks", "0", true],
  ["bundleBlocks", "6", true],
  ["bundleBlocks", "2.5", true],
  ["bundleBlocks", "{{@a:A.b}}", true],
  ["bundleTipIncreasePercent", undefined, false],
  ["bundleTipIncreasePercent", "0", false],
  ["bundleTipIncreasePercent", "20", false],
  ["bundleTipIncreasePercent", "100", false],
  ["bundleTipIncreasePercent", "101", true],
  ["bundleTipIncreasePercent", "-1", true],
  ["bundleTipIncreasePercent", "{{@a:A.b}}", true],
  ["sendAheadBlocks", undefined, false],
  ["sendAheadBlocks", "0", false],
  ["sendAheadBlocks", "2", false],
  ["sendAheadBlocks", "3", false],
  ["sendAheadBlocks", "4", true],
  ["sendAheadBlocks", "abc", true],
  ["sendAheadBlocks", "{{@a:A.b}}", true],
];

describe.each(MODES)("number settings with %s", (mode) => {
  it.each(NUMBERS)("%s = %j, marked: %s", (key, value, wrong) => {
    const later =
      key === "sendAheadBlocks"
        ? { notBefore: "1800000000", bundleBlocks: "1" }
        : {};
    const text = draw(mode, { ...later, [key]: value });
    expect(setting(key)?.getAttribute("aria-invalid")).toBe(
      wrong ? "true" : null
    );
    expect(text.includes("Use a whole number from")).toBe(wrong);
    if (key !== "bundleTipIncreasePercent") {
      expect(text.includes("Already filled in")).toBe(!wrong);
    }
  });

  it.each([1, 2, 3, 4, 5])("%s blocks: how long it takes", (blocks) => {
    const text = draw(mode, { bundleBlocks: String(blocks) });
    expect(text).toContain(`Tries for about ${blocks * 12} seconds.`);
  });

  it.each(
    [1, 2, 3, 4, 5].flatMap((blocks) =>
      [0, 1, 2, 3].map((ahead) => [blocks, ahead])
    )
  )("Try for %s with Send ahead %s", (blocks, ahead) => {
    draw(mode, {
      bundleBlocks: String(blocks),
      sendAheadBlocks: String(ahead),
      notBefore: "1800000000",
    });
    const over = blocks + ahead > 5 ? "true" : null;
    expect(setting("bundleBlocks")?.getAttribute("aria-invalid")).toBe(over);
    expect(setting("sendAheadBlocks")?.getAttribute("aria-invalid")).toBe(over);
  });
});

describe("the public copy: what the page says", () => {
  it.each([
    ["bundle", undefined, false],
    ["bundle", "stop", false],
    ["bundle", "public", true],
    ["bundle", "{{@a:A.b}}", false],
    ["bundle-and-public", undefined, true],
    ["bundle-and-public", "stop", true],
    ["bundle-and-public", "public", true],
  ] as const)("%s, If not won %s: public %s", (mode, fallback, isPublic) => {
    const text = draw(mode, { bundleFallback: fallback });
    expect(text.includes("With a public copy out")).toBe(isPublic);
    expect(text.includes("After a miss, the step ends about 50")).toBe(
      !isPublic
    );
    expect(text.includes("Everybody can see the public copy.")).toBe(
      mode === "bundle-and-public"
    );
    expect(text.includes("If not won")).toBe(mode === "bundle");
  });
});

describe("Block builders", () => {
  it.each([
    [undefined, "All", false],
    [[], "All", false],
    [["titan"], "1 of 3", false],
    [["titan", "quasar"], "2 of 3", false],
    [BUILDERS, "3 of 3", false],
    [["titan", "gone"], "1 of 3", true],
    [["gone"], "0 of 3", true],
    [42, "All", false],
  ])("%j shows %s", (value, summary, missing) => {
    const text = draw("bundle", { bundleBuilders: value });
    const button = container.querySelector("button[aria-expanded]");
    const named = (button?.getAttribute("aria-labelledby") ?? "")
      .split(" ")
      .map((id) => document.getElementById(id)?.textContent);
    expect(named).toEqual(["Block builders", summary]);
    expect(text.includes("Not on this network")).toBe(missing);
    expect(button?.hasAttribute("aria-describedby")).toBe(missing);
  });
});

describe.each(MODES)("Not before with %s", (mode) => {
  const ASK = "Type a date and a time";
  const WAITS = "The step does not wait for this time.";
  const PASSED = "This time has passed, so every run starts at once.";
  it.each([
    [undefined, []],
    ["", []],
    ["1800000000", [WAITS, "your time zone (Europe/Paris)"]],
    [1_800_000_000, [WAITS]],
    ["1700000000", [PASSED]],
    ["2027-12-01T14:00:00+01:00", [WAITS, "14:00:00"]],
    ["2026-12-01T14:00:00Z", [PASSED, "15:00:00"]],
    ["{{@a:A.b}}", [WAITS]],
    ["tomorrow", [ASK]],
    ["2027-12-01", [ASK]],
    ["2027-12-01 14:00", ["Add a time zone, such as Z for UTC"]],
    ["2027-02-31T14:00:00Z", ["This is not a real date and time."]],
  ])("%j", (notBefore, says) => {
    const text = draw(mode, { notBefore });
    for (const part of says) {
      expect(text).toContain(part);
    }
    if (says.length === 0) {
      expect(text).not.toContain(WAITS);
      expect(text).not.toContain("Send ahead");
    }
    const wrong =
      container.querySelector('[data-testid="time-field-notBefore-error"]') !==
      null;
    expect(text.includes("Already filled in")).toBe(!wrong);
    expect(text.includes("Starts in the first block after")).toBe(
      says.length > 0 && !wrong
    );
  });
});

describe("the offer line against the step's own plan", () => {
  const unset = undefined;
  const cases = [0.004, 0.05, 3, 8, 600].flatMap((first) =>
    [1, 20, 100].flatMap((increase) =>
      [unset, 5, 50].flatMap((maxFee) =>
        [unset, 5, 500].flatMap((limit) =>
          [2, 3, 5].map(
            (blocks) => [first, increase, maxFee, limit, blocks] as const
          )
        )
      )
    )
  );
  it.each(cases)(
    "Priority Fee %s, +%s%%, Max Fee %s, limit %s, %s blocks",
    (first, increase, maxFee, limit, blocks) => {
      const wei = (gwei: number): bigint =>
        (BigInt(Math.round(gwei * 1000)) * GWEI) / BigInt(1000);
      const plan = planTips({
        latest: 0,
        parent: null,
        firstTip: wei(first),
        maxFee: wei(maxFee ?? MAX_FEE_GWEI),
        increasePercent: increase,
        blocks: Array.from({ length: blocks }, (_, i) => i + 1),
        tipLimit: limit === undefined ? undefined : wei(limit),
      });
      const text = bundleTipsText({
        blocks,
        increasePercent: increase,
        priorityFeeGwei: String(first),
        maxFeeGwei: maxFee === undefined ? "" : String(maxFee),
        tipLimitGwei: limit,
      });
      const shown = text.slice(0, text.indexOf(" gwei.")).split(", then ");
      expect(shown.length).toBe(blocks);
      for (const [i, target] of plan.targets.entries()) {
        const real = Number(toGwei(target.tip));
        expect(Math.abs(Number(shown[i]) - real)).toBeLessThanOrEqual(
          0.006 * Math.min(1, real)
        );
      }
      expect(text.includes("Max Fee also covers the network fee")).toBe(
        maxFee !== undefined
      );
    }
  );

  it.each([
    [unset, unset, "the network's tip limit."],
    [unset, 500, "the network's tip limit of 500 gwei."],
    ["50", 500, "your Max Fee of 50 gwei."],
    ["50", unset, "your Max Fee of 50 gwei."],
    ["600", 500, "the network's tip limit of 500 gwei."],
    ["{{@a:A.b}}", 500, "the network's tip limit of 500 gwei."],
  ])(
    "no first tip, Max Fee %s, limit %s: up to %s",
    (maxFeeGwei, tipLimitGwei, ends) => {
      for (const priorityFeeGwei of [unset, "", "{{@a:A.b}}", "abc"]) {
        const text = bundleTipsText({
          blocks: 3,
          increasePercent: 20,
          priorityFeeGwei,
          maxFeeGwei,
          tipLimitGwei,
        });
        expect(text).toContain(`up to ${ends}`);
      }
    }
  );
});

describe("the five write steps with every Send as", () => {
  const CHAIN = {
    chainId: 1,
    name: "Ethereum",
    symbol: "ETH",
    chainType: "evm",
    isTestnet: false,
    isEnabled: true,
    usePrivateMempoolRpc: true,
    bundleBuilders: BUILDERS,
  };
  const KEYS = ["sendMode", "priorityFeeGwei", "maxFeeGwei", "failOnError"];
  const steps = [
    "transfer-funds",
    "transfer-token",
    "approve-token",
    "write-contract",
    "batch-write-contract",
  ];
  const sends = [undefined, "normal", "private-relay", ...MODES];
  it.each(steps.flatMap((step) => sends.map((send) => [step, send] as const)))(
    "%s, Send as %s",
    (step, sendMode) => {
      setEditorSendModeChains([CHAIN]);
      setEditorBundlesEnabled(true);
      const fields = (findActionById(`web3/${step}`)?.configFields ?? [])
        .map((entry) =>
          entry.type === "group"
            ? {
                ...entry,
                defaultExpanded: true,
                fields: entry.fields.filter((f) => KEYS.includes(f.key)),
              }
            : entry
        )
        .filter((entry) => entry.type === "group" || KEYS.includes(entry.key));
      act(() =>
        root.render(
          <ActionConfigRenderer
            config={{
              actionType: `web3/${step}`,
              network: "1",
              sendMode,
              sponsorGas: false,
            }}
            fields={fields}
            onUpdateConfig={() => undefined}
          />
        )
      );
      const isBundle =
        step === "write-contract" && MODES.some((mode) => mode === sendMode);
      const box = container.querySelector('[data-testid="bundle-settings"]');
      expect(box !== null).toBe(isBundle);
      const hasFees = ["write-contract", "batch-write-contract"].includes(step);
      for (const key of ["priorityFeeGwei", "maxFeeGwei"]) {
        expect(container.querySelectorAll(`#${key}`).length).toBe(
          hasFees ? 1 : 0
        );
        expect(box?.querySelector(`#${key}`) != null).toBe(isBundle);
      }
      expect(
        container.textContent?.includes(
          "Priority Fee and Max Fee are in the group Tip"
        )
      ).toBe(isBundle);
    }
  );
});
