// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import "@/lib/workflow/editor/extensions";
import { BundleSettingsBox } from "@/components/workflow/config/bundle-settings-box";
import type { BuilderShares } from "@/lib/web3/bundles/builder-shares";

const NOW = Date.parse("2026-11-28T12:00:00Z");
const DAY = 24 * 60 * 60 * 1000;
// Config order.
const BUILDERS = [
  "flashbots",
  "buildernet",
  "titan",
  "beaverbuild",
  "quasar",
  "btcs",
  "eureka",
];
const SHARES: BuilderShares = {
  measuredAt: new Date(NOW - DAY / 2).toISOString(),
  shares: {
    buildernet: 0.32,
    titan: 0.38,
    quasar: 0.1,
    btcs: 0.004,
    eureka: 0,
  },
};

let container: HTMLDivElement;
let root: Root;
let latest: Record<string, unknown> = {};
let writes: unknown[] = [];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  writes = [];
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

function Harness({
  initial,
  shares,
}: {
  initial: Record<string, unknown>;
  shares: BuilderShares | null | undefined;
}) {
  const [config, setConfig] = useState(initial);
  latest = config;
  return (
    <BundleSettingsBox
      builderShares={shares}
      builders={BUILDERS}
      config={config}
      mode="bundle"
      onUpdateConfig={(key, value) => {
        writes.push(value);
        setConfig((current) => ({ ...current, [key]: value }));
      }}
    />
  );
}

async function render(
  initial: Record<string, unknown>,
  shares: BuilderShares | null | undefined = SHARES
): Promise<void> {
  await act(async () => {
    root.render(<Harness initial={initial} shares={shares} />);
    await Promise.resolve();
  });
}

const byTestId = (id: string): HTMLElement | null =>
  document.querySelector(`[data-testid="${id}"]`);

function trigger(): HTMLButtonElement | null {
  return container.querySelector<HTMLButtonElement>(
    "button[aria-expanded][aria-controls], button[aria-expanded]"
  );
}

async function open(): Promise<HTMLElement> {
  await act(async () => {
    trigger()?.click();
    await Promise.resolve();
  });
  const list = byTestId("bundle-builders-list");
  if (!list) {
    throw new Error("the builders list did not open");
  }
  return list;
}

// The builder rows below "All builders", as shown: [name, visible detail, spoken detail].
function rows(list: HTMLElement): [string, string, string][] {
  return [...list.querySelectorAll("label")].slice(1).map((label) => {
    const spans = [...label.querySelectorAll("span")];
    return [
      spans[0]?.textContent ?? "",
      label.querySelector('[aria-hidden="true"]')?.textContent ?? "",
      label.querySelector(".sr-only")?.textContent ?? "",
    ];
  });
}

async function click(list: HTMLElement, name: string): Promise<void> {
  const box = [...list.querySelectorAll('[role="checkbox"]')].find(
    (candidate) =>
      candidate.parentElement?.querySelector("label span")?.textContent === name
  ) as HTMLButtonElement | undefined;
  if (!box) {
    throw new Error(`no row ${name}`);
  }
  await act(async () => {
    box.click();
    await Promise.resolve();
  });
}

describe("builder shares in the Block builders picker", () => {
  it("sorts the rows by share, with one share per builder and its via rows after it", async () => {
    await render({});
    expect(rows(await open())).toEqual([
      ["Titan", "38%", ", 38% of sampled blocks"],
      ["BuilderNet", "32%", ", 32% of sampled blocks"],
      [
        "Flashbots",
        "via BuilderNet",
        ", reaches the same builder as BuilderNet",
      ],
      [
        "beaverbuild",
        "via BuilderNet",
        ", reaches the same builder as BuilderNet",
      ],
      ["Quasar", "10%", ", 10% of sampled blocks"],
      ["BTCS", "<1%", ", under 1% of sampled blocks"],
      ["Eureka", "none in sampled blocks", ", no blocks in the sample"],
    ]);
  });

  it("mutes only the words, never a percentage", async () => {
    await render({});
    const muted = Object.fromEntries(
      [...(await open()).querySelectorAll('label [aria-hidden="true"]')].map(
        (detail) => [
          detail.textContent,
          detail.classList.contains("text-muted-foreground"),
        ]
      )
    );
    expect(muted).toEqual({
      "38%": false,
      "32%": false,
      "via BuilderNet": true,
      "10%": false,
      "<1%": false,
      "none in sampled blocks": true,
    });
  });

  it("ties the caption to the open list", async () => {
    await render({});
    expect(byTestId("bundle-builders-note")).toBeNull();
    const list = await open();
    const note = byTestId("bundle-builders-note");
    expect(note?.textContent).toBe(
      "Measured on 28 Nov 2026 (UTC). Share of blocks each builder built, from a sample of one day's blocks; not a chance of inclusion."
    );
    expect(
      list.querySelector("fieldset")?.getAttribute("aria-describedby")
    ).toBe(note?.id);
  });

  it("stores picks made on the sorted rows in config order", async () => {
    await render({ bundleBuilders: ["beaverbuild"] });
    const list = await open();
    await click(list, "Titan");
    await click(list, "BuilderNet");
    expect(latest.bundleBuilders).toEqual([
      "buildernet",
      "titan",
      "beaverbuild",
    ]);
    await click(list, "Titan");
    expect(latest.bundleBuilders).toEqual(["buildernet", "beaverbuild"]);
  });

  it("stores the rest in config order when unticking one of all", async () => {
    await render({});
    const list = await open();
    await click(list, "Titan");
    expect(latest.bundleBuilders).toEqual([
      "flashbots",
      "buildernet",
      "beaverbuild",
      "quasar",
      "btcs",
      "eureka",
    ]);
  });

  it("stores every builder in config order when leaving All builders", async () => {
    await render({});
    await click(await open(), "All builders");
    expect(latest.bundleBuilders).toEqual(BUILDERS);
  });

  it("leaves the saved value alone when the shares change", async () => {
    await render({ bundleBuilders: ["titan", "quasar"] });
    await render(
      { bundleBuilders: ["titan", "quasar"] },
      { measuredAt: SHARES.measuredAt, shares: { quasar: 0.9, titan: 0.01 } }
    );
    expect(writes).toEqual([]);
    expect(latest.bundleBuilders).toEqual(["titan", "quasar"]);
    expect(
      rows(await open())
        .map(([name]) => name)
        .slice(0, 2)
    ).toEqual(["Quasar", "Titan"]);
  });

  it("keeps an unlisted pick last, flagged, with no share", async () => {
    await render({ bundleBuilders: ["gone", "titan"] });
    const shown = rows(await open());
    expect(shown.at(-1)).toEqual(["gone (not on this network)", "", ""]);
  });

  it("notes old shares and shows none once they are 30 days old", async () => {
    const old = (days: number): BuilderShares => ({
      ...SHARES,
      measuredAt: new Date(NOW - days * DAY).toISOString(),
    });
    await render({}, old(3));
    await open();
    expect(byTestId("bundle-builders-note")?.textContent).toMatch(
      /^Measured on 25 Nov 2026 \(UTC\), may be out of date\. Share of blocks/
    );
    await act(async () => {
      root.unmount();
      await Promise.resolve();
    });
    root = createRoot(container);
    await render({}, old(31));
    const list = await open();
    expect(byTestId("bundle-builders-note")?.textContent).toBe(
      "Block shares are not available."
    );
    expect(rows(list).map(([, detail]) => detail)).toEqual(
      BUILDERS.map(() => "")
    );
  });

  it("says when nothing is measured, in config order", async () => {
    await render({}, null);
    const list = await open();
    expect(byTestId("bundle-builders-note")?.textContent).toBe(
      "Block shares are not available."
    );
    expect(rows(list).map(([name]) => name)).toEqual([
      "Flashbots",
      "BuilderNet",
      "Titan",
      "beaverbuild",
      "Quasar",
      "BTCS",
      "Eureka",
    ]);
  });
});
