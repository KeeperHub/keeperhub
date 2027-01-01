// @vitest-environment jsdom
// Every Send as, and every bundle setting in each state it can be saved in.
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import "@/lib/workflow/editor/extensions";
import { OverlayProvider } from "@/components/overlays/overlay-provider";
import { ActionConfigRenderer } from "@/components/workflow/config/action-config-renderer";
import { BundleSettingsBox } from "@/components/workflow/config/bundle-settings-box";
import { bundleTipsText } from "@/lib/web3/bundles/editor-text";
import { planTips, toGwei } from "@/lib/web3/bundles/plan";
import { readBundleSettings } from "@/lib/web3/bundles/settings";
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
const FUTURE = "1800000000";
// A group's title with its note.
const TIP_FILLED = "TipAlready filled in";
const SENDING_FILLED = "SendingAlready filled in";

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

let latest: Record<string, unknown> = {};

function Box({
  builders,
  mode,
  initial,
  disabled,
  tipLimitGwei,
}: {
  /** null: the network is not known, so neither are its builders. */
  builders?: string[] | null;
  mode: BundleSendMode;
  initial: Record<string, unknown>;
  disabled?: boolean;
  tipLimitGwei?: number;
}) {
  const [config, setConfig] = useState(initial);
  latest = config;
  return (
    <BundleSettingsBox
      builders={builders === null ? undefined : (builders ?? BUILDERS)}
      config={config}
      disabled={disabled}
      mode={mode}
      onUpdateConfig={(key, value) =>
        setConfig((current) => ({ ...current, [key]: value }))
      }
      tipLimitGwei={tipLimitGwei}
    />
  );
}

function draw(
  mode: BundleSendMode,
  config: Record<string, unknown>,
  builders?: null
): string {
  act(() =>
    root.render(
      <Box
        builders={builders}
        initial={{ sendMode: mode, ...config }}
        mode={mode}
      />
    )
  );
  return container.textContent ?? "";
}

const setting = (key: string): HTMLInputElement | null =>
  container.querySelector(`[data-setting="${key}"]`);

/** The texts an element is described by, in order. */
const describedBy = (element: Element | null): string[] =>
  (element?.getAttribute("aria-describedby") ?? "")
    .split(" ")
    .filter(Boolean)
    .map((id) => document.getElementById(id)?.textContent ?? `missing ${id}`);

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
      expect(text.includes(SENDING_FILLED)).toBe(!wrong);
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

describe.each(MODES)("the two fees with %s", (mode) => {
  const PAIR = "Max Fee is below Priority Fee, so the step would fail.";
  const NUMBER =
    "Use a number above 0 and up to 10000 gwei, such as 1.5, with at most 9 decimals.";
  const T = "{{@a:A.b}}";
  const cases: [unknown, unknown, string | undefined, string | undefined][] = [
    [undefined, undefined, undefined, undefined],
    ["", "", undefined, undefined],
    ["3", undefined, undefined, undefined],
    [undefined, "50", undefined, undefined],
    ["3", "50", undefined, undefined],
    [3, 50, undefined, undefined],
    ["3", "3", undefined, undefined],
    ["0.000000001", "10000", undefined, undefined],
    [T, T, undefined, undefined],
    [T, "50", undefined, undefined],
    ["3", T, undefined, undefined],
    ["50", "30", undefined, PAIR],
    ["0", undefined, NUMBER, undefined],
    [undefined, "0", undefined, NUMBER],
    ["abc", "50", NUMBER, undefined],
    ["3,5", T, NUMBER, undefined],
    ["-3", "abc", NUMBER, NUMBER],
    [T, "-1", undefined, NUMBER],
    ["0.0000000001", undefined, NUMBER, undefined],
    ["10001", undefined, NUMBER, undefined],
    ["3", "10001", undefined, NUMBER],
  ];
  it.each(
    cases.flatMap((fees) =>
      [
        [3, 20],
        [3, 0],
        [1, 20],
      ].map(([blocks, increase]) => [...fees, blocks, increase] as const)
    )
  )(
    "Priority Fee %j, Max Fee %j: errors %j and %j, %s blocks, +%s%%",
    (priorityFeeGwei, maxFeeGwei, first, cap, blocks, increase) => {
      const text = draw(mode, {
        priorityFeeGwei,
        maxFeeGwei,
        bundleBlocks: String(blocks),
        bundleTipIncreasePercent: String(increase),
      });
      for (const [key, error] of [
        ["priorityFeeGwei", first],
        ["maxFeeGwei", cap],
      ] as const) {
        const field = container.querySelector(`#${key}`);
        const said = describedBy(field);
        expect(said[0]).toBe("gwei");
        expect(said.length).toBe(error ? 2 : 1);
        expect(said[1] ?? "").toContain(error ?? "");
        expect(field?.getAttribute("aria-invalid")).toBe(error ? "true" : null);
      }
      // No offers for fees the step refuses.
      expect(
        text.includes("offer.") ||
          text.includes("offer to raise") ||
          text.includes(" then ") ||
          text.includes("Each later block")
      ).toBe(!(first || cap));
    }
  );
});

describe.each(MODES)(
  "the fields for a screen reader and a viewer, %s",
  (mode) => {
    const config = { notBefore: "1800000000", bundleBlocks: "3" };
    it("says each number's unit", () => {
      draw(mode, config);
      for (const [key, unit] of [
        ["bundleBlocks", "blocks"],
        ["sendAheadBlocks", "blocks"],
        ["bundleTipIncreasePercent", "%"],
      ]) {
        expect(describedBy(setting(key))[0], key).toBe(unit);
      }
    });

    it("locks every field when the form is read only", () => {
      act(() =>
        root.render(
          <Box disabled initial={{ sendMode: mode, ...config }} mode={mode} />
        )
      );
      for (const key of [
        "bundleBlocks",
        "sendAheadBlocks",
        "bundleTipIncreasePercent",
      ]) {
        expect(setting(key)?.disabled, key).toBe(true);
      }
      for (const key of ["priorityFeeGwei", "maxFeeGwei", "notBefore"]) {
        expect(
          container.querySelector(`#${key}`)?.getAttribute("contenteditable"),
          key
        ).not.toBe("true");
      }
      expect(
        container.querySelector<HTMLButtonElement>(
          "button[aria-controls], button[aria-expanded]"
        )?.disabled
      ).toBe(true);
      const fallback = container.querySelector<HTMLButtonElement>(
        '[data-setting="bundleFallback"]'
      );
      expect(fallback?.disabled).toBe(mode === "bundle" ? true : undefined);
    });
  }
);

describe("the network's tip limit on the page", () => {
  it.each([
    [undefined, "4, then 8, then 16 gwei."],
    [
      5,
      "4, then 5, then 5 gwei. It stops at the network's tip limit of 5 gwei.",
    ],
    [500, "4, then 8, then 16 gwei."],
  ])("%s gwei", (tipLimitGwei, says) => {
    act(() =>
      root.render(
        <Box
          initial={{ priorityFeeGwei: "4", bundleTipIncreasePercent: "100" }}
          mode="bundle"
          tipLimitGwei={tipLimitGwei}
        />
      )
    );
    expect(container.textContent).toContain(says);
  });
});

describe.each(MODES)("Already filled in with %s", (mode) => {
  it.each([
    [{}, true],
    [{ bundleFallback: "public" }, true],
    [{ bundleFallback: "{{@a:A.b}}" }, false],
    [{ bundleBuilders: ["titan"] }, true],
    [{ bundleBuilders: ["titan", "gone"] }, false],
    [{ notBefore: FUTURE, bundleBlocks: "4", sendAheadBlocks: "1" }, true],
    [{ notBefore: FUTURE, bundleBlocks: "4", sendAheadBlocks: "2" }, false],
  ])("%j: %s", (config, filled) => {
    const text = draw(mode, config);
    expect(text.includes(TIP_FILLED)).toBe(true);
    expect(text.includes(SENDING_FILLED)).toBe(filled);
    // The page never calls a value fine that a save or a run refuses.
    if (filled) {
      expect(readBundleSettings(config, "save")).toMatchObject({ ok: true });
    }
  });
});

describe.each(MODES)("If not won with %s", (mode) => {
  it.each([
    [undefined, false],
    ["", false],
    ["stop", false],
    ["public", false],
    ["PUBLIC", true],
    [" public ", true],
    ["{{@a:A.b}}", true],
  ])("%j, refused by a save: %s", (bundleFallback, refused) => {
    const text = draw(mode, { bundleFallback });
    expect(readBundleSettings({ bundleFallback }, "save").ok).toBe(!refused);
    // Bundle and public does not use it, but shows a wrong one to be fixed.
    expect(setting("bundleFallback") !== null).toBe(
      refused || mode === "bundle"
    );
    expect(text.includes("Pick Stop or Send publicly.")).toBe(refused);
    expect(text.includes("Your first offer, the lowest, goes out")).toBe(
      mode === "bundle" && bundleFallback === "public"
    );
  });
});

describe.each(MODES)("the Tip group's note with %s", (mode) => {
  it.each([
    [{}, true],
    [{ priorityFeeGwei: "3", maxFeeGwei: "50" }, true],
    [{ priorityFeeGwei: "{{@a:A.b}}", maxFeeGwei: "{{@a:A.b}}" }, true],
    [{ priorityFeeGwei: "0" }, false],
    [{ maxFeeGwei: "abc" }, false],
    [{ priorityFeeGwei: "5", maxFeeGwei: "2" }, false],
    [{ bundleTipIncreasePercent: "101" }, false],
  ])("%j: %s", (config, filled) => {
    expect(draw(mode, config).includes(TIP_FILLED)).toBe(filled);
  });
});

describe("the tip line: same offer, one block, Max Fee, public copy", () => {
  const CAP =
    "Max Fee also covers the network fee, so the tip paid can be lower.";
  const COPY = "The public copy keeps the first tip.";
  it.each(
    MODES.flatMap((mode) =>
      [0, 20].flatMap((increase) =>
        [1, 2, 5].flatMap((blocks) =>
          [undefined, "50", "{{@a:A.b}}"].map(
            (maxFeeGwei) => [mode, increase, blocks, maxFeeGwei] as const
          )
        )
      )
    )
  )(
    "%s, +%s%%, %s blocks, Max Fee %s",
    (mode, increase, blocks, maxFeeGwei) => {
      const text = draw(mode, {
        priorityFeeGwei: "3",
        maxFeeGwei,
        bundleTipIncreasePercent: String(increase),
        bundleBlocks: String(blocks),
      });
      const rises = increase > 0 && blocks > 1;
      expect(text.includes(CAP)).toBe(maxFeeGwei !== undefined);
      expect(text.includes(COPY)).toBe(rises && mode === "bundle-and-public");
      expect(text.includes("Only one block, so")).toBe(blocks === 1);
      expect(text.includes("Every block gets the same offer.")).toBe(
        blocks > 1 && increase === 0
      );
    }
  );
});

describe.each(MODES)("Block builders with %s", (mode) => {
  it.each([
    [undefined, "All", false],
    [[], "All", false],
    [["titan"], "1 of 3", false],
    [["titan", "quasar"], "2 of 3", false],
    [BUILDERS, "3 of 3", false],
    [["titan", "gone"], "1 of 3", true],
    [["gone"], "0 of 3", true],
    [["gone", "old"], "0 of 3", true],
    [["titan", "gone", "old"], "1 of 3", true],
    // What the step cannot read is never shown as All.
    [42, "Not readable", false],
    ["titan", "Not readable", false],
    ["{{@a:A.b}}", "Not readable", false],
    [
      Array.from({ length: 17 }, (_, i) => `builder-${i}`),
      "Not readable",
      false,
    ],
    ['["titan"]', "1 of 3", false],
  ])("%j shows %s", (value, summary, missing) => {
    const text = draw(mode, { bundleBuilders: value });
    const button = container.querySelector("button[aria-expanded]");
    const named = (button?.getAttribute("aria-labelledby") ?? "")
      .split(" ")
      .map((id) => document.getElementById(id)?.textContent);
    expect(named).toEqual(["Block builders", summary]);
    expect(text.includes("Not on this network")).toBe(missing);
    const unreadable = summary === "Not readable";
    expect(text.includes("This list cannot be read")).toBe(unreadable);
    expect(text.includes("The step fails until you pick a builder")).toBe(
      summary === "0 of 3"
    );
    expect(describedBy(button).length).toBe(missing || unreadable ? 1 : 0);
    expect(text.includes(SENDING_FILLED)).toBe(!(missing || unreadable));
  });

  const UNREADABLE = [42, "titan", "{{@a:A.b}}", { a: 1 }];

  const unknownNetwork: [unknown, string, boolean][] = [
    [undefined, "All", false],
    [["titan"], "1 picked", true],
    ...UNREADABLE.map((value): [unknown, string, boolean] => [
      value,
      "Not readable",
      true,
    ]),
  ];
  it.each(unknownNetwork)(
    "%j while the network is not known: %s",
    (value, summary, opens) => {
      const text = draw(mode, { bundleBuilders: value }, null);
      const button = container.querySelector<HTMLButtonElement>(
        "button[aria-expanded]"
      );
      expect(button?.textContent).toBe(summary);
      expect(button?.disabled).toBe(!opens);
      expect(
        text.includes(
          "Open it and choose All builders, or pick a network first."
        )
      ).toBe(summary === "Not readable");
    }
  );

  const open = (): HTMLElement[] => {
    act(() =>
      container
        .querySelector<HTMLButtonElement>("button[aria-expanded]")
        ?.click()
    );
    return [...document.querySelectorAll<HTMLElement>("[role=checkbox]")];
  };

  it.each(UNREADABLE)("%j is repaired with one tick", (value) => {
    draw(mode, { bundleBuilders: value });
    const rows = open();
    expect(rows.length).toBe(BUILDERS.length + 1);
    expect(rows.map((row) => row.getAttribute("aria-checked"))).toEqual(
      rows.map(() => "false")
    );
    act(() => rows[1].click());
    expect(latest.bundleBuilders).toHaveLength(1);
  });

  it.each([
    ["known", undefined],
    ["not known", null],
  ] as const)("All clears an unreadable list, network %s", (_, builders) => {
    draw(mode, { bundleBuilders: 42 }, builders as null);
    const [all] = open();
    act(() => all.click());
    expect(latest.bundleBuilders).toBeUndefined();
    expect(container.textContent).not.toContain("This list cannot be read");
  });
});

describe.each(MODES)("Send ahead and Not before with %s", (mode) => {
  const times = [
    ["future", FUTURE],
    ["passed", "1700000000"],
    ["template", "{{@a:A.b}}"],
  ] as const;
  const says = [
    "Never aims for a block before the time above. After a missed block slot it can start a little later.",
    "up to 1 block earlier",
    "up to 2 blocks earlier",
    "up to 3 blocks earlier",
  ];
  it.each(
    times.flatMap(([name, notBefore]) =>
      says.flatMap((text, ahead) =>
        [1, 2].map((blocks) => [name, ahead, blocks, notBefore, text] as const)
      )
    )
  )("%s time, %s ahead, %s blocks", (name, ahead, blocks, notBefore, text) => {
    const page = draw(mode, {
      notBefore,
      sendAheadBlocks: String(ahead),
      bundleBlocks: String(blocks),
    });
    for (const line of says) {
      expect(page.includes(line), line).toBe(
        name !== "passed" && line === text
      );
    }
  });
});

describe("the hints in empty fields", () => {
  it.each(["priorityFeeGwei", "maxFeeGwei", "notBefore"])(
    "%s uses the brighter color",
    (key) => {
      draw("bundle", {});
      const hint = document.getElementById(key)?.querySelector("span");
      expect(hint?.className).toContain("text-foreground/70");
    }
  );
});

describe.each(MODES)("Not before with %s", (mode) => {
  const ASK = "Type a date and a time";
  const WAITS = "The step does not wait for this time.";
  const PASSED = "This time has passed, so every run starts at once.";
  const cases: [unknown, string[]][] = [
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
    ["2027-02-31 14:00", ["This is not a real date and time."]],
  ];
  it.each(cases)("%j", (notBefore, says) => {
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
    expect(text.includes(SENDING_FILLED)).toBe(!wrong);
    expect(text.includes(WAITS)).toBe(
      says.length > 0 && !wrong && !says.includes(PASSED)
    );
    expect(text.includes("Never aims for a block before the time above")).toBe(
      says.length > 0 && !wrong && !says.includes(PASSED)
    );
  });
});

describe("the offer line against the step's own plan", () => {
  const unset = undefined;
  const cases = [0.004, 0.05, 3, 8, 600]
    .flatMap((first) =>
      [1, 20, 100].flatMap((increase) =>
        [unset, 5, 50].flatMap((maxFee) =>
          [unset, 5, 500].flatMap((limit) =>
            [2, 3, 5].map(
              (blocks) => [first, increase, maxFee, limit, blocks] as const
            )
          )
        )
      )
    )
    .filter(([first, , maxFee]) => maxFee === undefined || maxFee >= first);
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
      for (const priorityFeeGwei of [unset, "", "{{@a:A.b}}"]) {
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

const FIRST_HEADING: Record<string, string> = {
  "transfer-funds": "What to send",
  "transfer-token": "What to send",
  "approve-token": "What to approve",
  "write-contract": "What to call",
  "batch-write-contract": "What to call",
};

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
  // "normal" is no value of Send as, so it reads as Normal transaction.
  const sends = [
    undefined,
    "transaction",
    "normal",
    "private-relay",
    "old private relay",
    ...MODES,
  ];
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
              ...(sendMode === "old private relay"
                ? { usePrivateMempool: true }
                : { sendMode }),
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

  it.each(
    Object.keys(FIRST_HEADING).flatMap((step) =>
      [true, false].map((relay) => [step, relay] as const)
    )
  )("%s draws its headings once, private sending here: %s", (step, relay) => {
    setEditorSendModeChains([
      {
        ...CHAIN,
        usePrivateMempoolRpc: relay,
        bundleBuilders: relay ? BUILDERS : [],
      },
    ]);
    setEditorBundlesEnabled(true);
    act(() =>
      root.render(
        <OverlayProvider>
          <ActionConfigRenderer
            config={{ actionType: `web3/${step}`, network: "1" }}
            fields={(findActionById(`web3/${step}`)?.configFields ?? []).filter(
              (entry) => entry.type === "group" || entry.section !== undefined
            )}
            onUpdateConfig={() => undefined}
          />
        </OverlayProvider>
      )
    );
    const starts = [
      ...container.querySelectorAll('[data-testid="config-section"]'),
    ];
    expect(starts.every((start) => start.querySelector("hr"))).toBe(true);
    // Batch Write Contract has one way to send, so Send as is hidden.
    const hasSendAs = relay && step !== "batch-write-contract";
    expect(
      starts.map((start) => start.querySelector("h3")?.textContent ?? "line")
    ).toEqual([
      FIRST_HEADING[step],
      ...(hasSendAs ? ["How to send it"] : []),
      "line",
    ]);
  });
});
