// @vitest-environment jsdom
import { createStore, Provider } from "jotai";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import "@/lib/workflow/editor/extensions";
import { ActionConfigRenderer } from "@/components/workflow/config/action-config-renderer";
import { dateInBrowserZone, readUnixTime } from "@/lib/web3/unix-time";
import {
  browserTimeZone,
  formatDateTime,
  formatDateTimeWithZone,
} from "@/lib/web3/unix-time-display";
import {
  setEditorBundlesEnabled,
  setEditorSendModeChains,
} from "@/lib/workflow/editor/send-mode-chains";
import { currentWorkflowIdAtom, selectedNodeAtom } from "@/lib/workflow/store";
import { type ActionConfigField, findActionById } from "@/plugins/registry";

const CHAINS = [
  {
    chainId: 1,
    name: "Ethereum",
    symbol: "ETH",
    usePrivateMempoolRpc: true,
    bundleBuilders: ["flashbots", "titan", "quasar"],
    chainType: "evm",
    isTestnet: false,
    isEnabled: true,
  },
];

const BUNDLE = {
  actionType: "web3/write-contract",
  network: "1",
  sendMode: "bundle",
  usePrivateMempool: false,
  sponsorGas: false,
};

const UNLOCK = 1_796_126_400;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  // Before every date used here; only the clock is fixed, timers run.
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-11-01T00:00:00Z") });
  vi.stubEnv("NEXT_PUBLIC_GAS_SPONSORSHIP_ENABLED", "true");
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) =>
      Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve(
            url === "/api/features" ? { bundleSendEnabled: true } : CHAINS
          ),
      })
    )
  );
  setEditorSendModeChains(CHAINS);
  setEditorBundlesEnabled(true);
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

const KEPT = new Set([
  "network",
  "sendMode",
  "simulateAt",
  "simulateTimestampOffsetSec",
  "simulateTime",
]);

function fieldsOf(actionType: string): ActionConfigField[] {
  const out: ActionConfigField[] = [];
  for (const entry of findActionById(actionType)?.configFields ?? []) {
    if (entry.type === "group") {
      out.push({
        ...entry,
        fields: entry.fields.filter((inner) => KEPT.has(inner.key)),
      });
    } else if (KEPT.has(entry.key)) {
      out.push(entry);
    }
  }
  return out;
}

let latest: Record<string, unknown> = {};
let setFromOutside: (key: string, value: unknown) => void = () => undefined;

function Harness({ initial }: { initial: Record<string, unknown> }) {
  const [config, setConfig] = useState(initial);
  latest = config;
  setFromOutside = (key, value) =>
    setConfig((current) => ({ ...current, [key]: value }));
  return (
    <ActionConfigRenderer
      config={config}
      fields={fieldsOf(String(initial.actionType))}
      onUpdateConfig={(key, value) =>
        setConfig((current) => ({ ...current, [key]: value }))
      }
    />
  );
}

async function render(initial: Record<string, unknown>): Promise<void> {
  const store = createStore();
  store.set(currentWorkflowIdAtom, "wf-1");
  store.set(selectedNodeAtom, "node-1");
  await act(async () => {
    root.render(
      <Provider store={store}>
        <Harness initial={initial} />
      </Provider>
    );
    await Promise.resolve();
  });
}

function byTestId(id: string): HTMLElement | null {
  return document.querySelector(`[data-testid="${id}"]`);
}

function boxText(): string {
  return byTestId("bundle-settings")?.textContent ?? "";
}

function setting(key: string): HTMLInputElement | null {
  return container.querySelector<HTMLInputElement>(`[data-setting="${key}"]`);
}

/** The ids an element's aria-describedby names, each resolved to its text. */
function describedBy(element: Element | null | undefined): string[] {
  return (element?.getAttribute("aria-describedby") ?? "")
    .split(" ")
    .filter(Boolean)
    .map((id) => document.getElementById(id)?.textContent ?? `missing ${id}`);
}

function notBeforeBox(): HTMLElement | null {
  return container.querySelector<HTMLElement>("#notBefore");
}

describe("Not before in the bundle box", () => {
  it("is empty by default, and Send ahead is hidden", async () => {
    await render(BUNDLE);
    const box = notBeforeBox();
    expect(box?.getAttribute("role")).toBe("textbox");
    expect(box?.getAttribute("aria-invalid")).toBeNull();
    const label = document.getElementById(
      box?.getAttribute("aria-labelledby") ?? ""
    );
    expect(label?.textContent).toBe("Not before");
    expect(describedBy(box)).toEqual([]);
    expect(setting("sendAheadBlocks")).toBeNull();
    expect(boxText()).toContain("Tries for about 36 seconds.");
    expect(byTestId("time-field-notBefore-reads-as")).toBeNull();
  });

  it("reads a date with a zone, shows Send ahead and lists the offers", async () => {
    await render({
      ...BUNDLE,
      notBefore: "2026-12-01T12:00:00Z",
      bundleTipIncreasePercent: "20",
      priorityFeeGwei: "5",
    });
    const readsAs = byTestId("time-field-notBefore-reads-as");
    expect(readsAs?.textContent).toBe(
      `${formatDateTimeWithZone(UNLOCK)}, your time zone (${browserTimeZone()}).`
    );
    expect(describedBy(notBeforeBox())[0]).toBe(readsAs?.textContent);
    expect(notBeforeBox()?.getAttribute("aria-invalid")).toBeNull();

    const ahead = setting("sendAheadBlocks");
    expect(ahead).not.toBeNull();
    expect(ahead?.placeholder).toBe("0");
    expect(describedBy(ahead)).toEqual([
      "blocks",
      "Never aims for a block before the time above. After a missed block slot it can start a little later.",
    ]);
    expect(boxText()).toContain("5, then 6, then 7.2 gwei.");
  });

  it("reads unix seconds as they are", async () => {
    await render({ ...BUNDLE, notBefore: "1796126400" });
    expect(byTestId("time-field-notBefore-reads-as")?.textContent).toContain(
      formatDateTime(1_796_126_400)
    );
  });

  it("refuses milliseconds, tied to the field", async () => {
    await render({ ...BUNDLE, notBefore: "1796126400000" });
    const box = notBeforeBox();
    expect(box?.getAttribute("aria-invalid")).toBe("true");
    const error = byTestId("time-field-notBefore-error");
    expect(error?.textContent).toBe(
      "This looks like milliseconds. Use seconds: 1796126400."
    );
    expect(error?.className).toContain("text-red-400");
    expect(describedBy(box)[0]).toBe(error?.textContent);
    expect(byTestId("time-field-notBefore-reads-as")).toBeNull();
  });

  it("asks for a zone on a saved date without one", async () => {
    await render({ ...BUNDLE, notBefore: "2026-12-01 12:00" });
    expect(byTestId("time-field-notBefore-error")?.textContent).toBe(
      "Add a time zone, such as Z for UTC: 2026-12-01T12:00:00Z."
    );
  });

  it("reads a typed date without a zone in the browser's, and saves it with the zone", async () => {
    await render(BUNDLE);
    const box = notBeforeBox();
    await act(async () => {
      box?.focus();
      if (box) {
        box.textContent = "2026-12-01 14:00";
      }
      box?.dispatchEvent(new Event("input", { bubbles: true }));
      await Promise.resolve();
    });
    const local = Date.parse("2026-12-01T14:00:00") / 1000;
    expect(latest.notBefore).toBe(dateInBrowserZone("2026-12-01 14:00"));
    expect(readUnixTime(latest.notBefore, { strict: true })).toEqual({
      ok: true,
      seconds: local,
    });
    // The typed text stays while it is edited.
    expect(box?.textContent).toBe("2026-12-01 14:00");
    await act(async () => {
      box?.blur();
      // The editor takes the blur in a later task.
      await new Promise((resolve) => setTimeout(resolve, 250));
    });
    expect(notBeforeBox()?.textContent).toBe(latest.notBefore);
    expect(byTestId("time-field-notBefore-reads-as")?.textContent).toBe(
      `${formatDateTimeWithZone(local)}, your time zone (${browserTimeZone()}).`
    );
  });

  async function typeIn(text: string, key = "notBefore"): Promise<void> {
    const box = document.getElementById(key);
    await act(async () => {
      box?.focus();
      if (box) {
        box.textContent = text;
      }
      box?.dispatchEvent(new Event("input", { bubbles: true }));
      await Promise.resolve();
    });
  }

  async function leave(key = "notBefore"): Promise<void> {
    await act(async () => {
      document.getElementById(key)?.blur();
      await new Promise((resolve) => setTimeout(resolve, 250));
    });
  }

  it("judges a half-typed date only once it is left", async () => {
    await render(BUNDLE);
    await typeIn("2027-12-01 14");
    expect(byTestId("time-field-notBefore-error")).toBeNull();
    await leave();
    expect(byTestId("time-field-notBefore-error")?.textContent).toContain(
      "Type a date and a time"
    );
  });

  it.each([
    ["priorityFeeGwei", "0", "Use a number above 0"],
    ["maxFeeGwei", "0.", "Use a number above 0"],
    ["maxFeeGwei", "2", "Max Fee is below Priority Fee"],
  ])("judges %s only once it is left: %s", async (key, text, error) => {
    await render({ ...BUNDLE, priorityFeeGwei: "3" });
    await typeIn(text, key);
    expect(latest[key]).toBe(text);
    expect(byTestId(`${key}-error`)).toBeNull();
    await leave(key);
    expect(byTestId(`${key}-error`)?.textContent).toContain(error);
  });

  it.each(["priorityFeeGwei", "maxFeeGwei", "notBefore"])(
    "a click on the name of %s puts the cursor in it",
    async (key) => {
      await render(BUNDLE);
      const name = document.querySelector<HTMLElement>(`label[for="${key}"]`);
      act(() => name?.click());
      expect(document.activeElement?.id).toBe(key);
    }
  );

  it("gives a corrected typo the browser's zone, never UTC", async () => {
    await render(BUNDLE);
    await typeIn("2027-02-29 14:00");
    await leave();
    expect(latest.notBefore).toBe("2027-02-29 14:00");
    expect(byTestId("time-field-notBefore-error")?.textContent).toBe(
      "This is not a real date and time."
    );
    await typeIn(String(latest.notBefore).replace("-29", "-28"));
    await leave();
    expect(latest.notBefore).toBe(dateInBrowserZone("2027-02-28 14:00"));
  });

  it("keeps the typed text when the whole window loses the focus", async () => {
    await render(BUNDLE);
    await typeIn("2027-12-01 14:00");
    await act(async () => {
      // The field stays the active element, as in a browser.
      notBeforeBox()?.dispatchEvent(
        new FocusEvent("focusout", { bubbles: true })
      );
      await new Promise((resolve) => setTimeout(resolve, 250));
    });
    expect(notBeforeBox()?.textContent).toBe("2027-12-01 14:00");
  });

  it("keeps the zone of a saved date when only its hour is edited", async () => {
    await render({ ...BUNDLE, notBefore: "2027-12-01T14:00:00+05:45" });
    await typeIn("2027-12-01T15:00:00+05:45");
    await leave();
    expect(latest.notBefore).toBe("2027-12-01T15:00:00+05:45");
  });

  it("shows a value changed from outside instead of the typed one", async () => {
    await render(BUNDLE);
    await typeIn("2027-12-01 14:00");
    await act(async () => {
      setFromOutside("notBefore", "1900000000");
      notBeforeBox()?.blur();
      await new Promise((resolve) => setTimeout(resolve, 250));
    });
    expect(notBeforeBox()?.textContent).toBe("1900000000");
    // Judged at once, also while the field still has the focus.
    await typeIn("2027-12-01 15:00");
    await act(async () => {
      setFromOutside("notBefore", "tomorrow");
      await Promise.resolve();
    });
    expect(byTestId("time-field-notBefore-error")).not.toBeNull();
  });

  it("leaves a template to the run, and shows Send ahead for it", async () => {
    await render({
      ...BUNDLE,
      notBefore: "{{@read-1:Read Contract.result}}",
    });
    expect(byTestId("time-field-notBefore-error")).toBeNull();
    expect(byTestId("time-field-notBefore-reads-as")).toBeNull();
    expect(notBeforeBox()?.getAttribute("aria-invalid")).toBeNull();
    expect(setting("sendAheadBlocks")).not.toBeNull();
  });
});

describe("Send ahead", () => {
  it("names both fields when Send ahead + Try for is over 5", async () => {
    await render({
      ...BUNDLE,
      notBefore: "1796126400",
      bundleBlocks: "4",
      sendAheadBlocks: "2",
    });
    const error = byTestId("sendAheadBlocks-shared-error");
    expect(error?.textContent).toBe(
      "Send ahead (2) + Try for (4) is 6. Together they can be at most 5, so lower one of them."
    );
    const ahead = setting("sendAheadBlocks");
    expect(ahead?.getAttribute("aria-invalid")).toBe("true");
    expect(describedBy(ahead)).toContain(error?.textContent);
    // Try for shows its own short line, tied to it.
    const blocks = setting("bundleBlocks");
    const short = byTestId("bundleBlocks-shared-error");
    expect(short?.textContent).toBe(
      "Try for and Send ahead together: at most 5 blocks (now 6)."
    );
    expect(short?.className).toContain("text-red-400");
    expect(blocks?.getAttribute("aria-invalid")).toBe("true");
    expect(describedBy(blocks)[1]).toBe(short?.textContent);
  });

  it("fits at 5, with 0 sending only from the first allowed block", async () => {
    await render({
      ...BUNDLE,
      notBefore: "1796126400",
      bundleBlocks: "5",
      sendAheadBlocks: "0",
    });
    expect(byTestId("sendAheadBlocks-shared-error")).toBeNull();
    expect(byTestId("bundleBlocks-shared-error")).toBeNull();
    expect(setting("bundleBlocks")?.getAttribute("aria-invalid")).toBeNull();
    expect(describedBy(setting("sendAheadBlocks"))[1]).toContain(
      "Never aims for a block before the time above. After a missed block slot it can start a little later."
    );
  });

  it("says builders hold the bundle early above 0", async () => {
    await render({ ...BUNDLE, notBefore: "1796126400", sendAheadBlocks: "2" });
    expect(describedBy(setting("sendAheadBlocks"))).toEqual([
      "blocks",
      "The builders get the offer up to 2 blocks earlier.",
    ]);
  });

  it("has no sum rule without Not before", async () => {
    await render({ ...BUNDLE, bundleBlocks: "5", sendAheadBlocks: "3" });
    expect(setting("sendAheadBlocks")).toBeNull();
    expect(setting("bundleBlocks")?.getAttribute("aria-invalid")).toBeNull();
  });

  it("stays shown without Not before while it holds a value a save refuses", async () => {
    await render({ ...BUNDLE, sendAheadBlocks: "9" });
    const ahead = setting("sendAheadBlocks");
    expect(ahead?.getAttribute("aria-invalid")).toBe("true");
    expect(describedBy(ahead)[1]).toBe("Use a whole number from 0 to 3.");
  });
});

describe("Read Contract, Simulate at a time", () => {
  const READ = { actionType: "web3/read-contract", network: "1" };

  function openAdvanced(): void {
    const toggle = [...container.querySelectorAll("button")].find(
      (candidate) => candidate.textContent?.trim() === "Advanced"
    );
    act(() => toggle?.click());
  }

  it("shows Time only for At a time", async () => {
    await render({ ...READ, simulateAt: "latest" });
    openAdvanced();
    expect(container.querySelector("#simulateAt")).not.toBeNull();
    expect(container.querySelector("#simulateTime")).toBeNull();
  });

  it("asks for a time while it is empty, with the hint under it", async () => {
    await render({ ...READ, simulateAt: "time" });
    openAdvanced();
    const box = container.querySelector("#simulateTime");
    expect(box?.getAttribute("aria-invalid")).toBe("true");
    expect(describedBy(box)).toEqual([
      "Enter a time, or set Simulate at to Latest block.",
      "Unix seconds, such as 1796126400, or a date with a time zone, such as 2026-12-01T12:00:00Z. Can be a template, such as {{Next work time.result}}. The check runs on the latest state with this time as the block time, and the first block number that cannot be earlier. Transactions sent before then are not seen. A time in the past checks the next block.",
    ]);
    expect(
      document.getElementById(box?.getAttribute("aria-labelledby") ?? "")
        ?.textContent
    ).toBe("Time");
  });

  it("reads a date, and refuses milliseconds", async () => {
    await render({
      ...READ,
      simulateAt: "time",
      simulateTime: "2026-12-01T12:00:00Z",
    });
    openAdvanced();
    expect(byTestId("time-field-simulateTime-reads-as")?.textContent).toBe(
      `Reads as ${formatDateTime(UNLOCK)} in your time zone (1796126400).`
    );
    act(() => root.unmount());
    root = createRoot(container);
    await render({
      ...READ,
      simulateAt: "time",
      simulateTime: "1796126400000",
    });
    openAdvanced();
    expect(byTestId("time-field-simulateTime-error")?.textContent).toBe(
      "This looks like milliseconds. Use seconds: 1796126400."
    );
  });
});
