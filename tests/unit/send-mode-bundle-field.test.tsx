// @vitest-environment jsdom
import { createStore, Provider } from "jotai";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import "@/lib/workflow/editor/extensions";
import { ActionConfigRenderer } from "@/components/workflow/config/action-config-renderer";
import { SendModeBadge } from "@/components/workflow/nodes/send-mode-badge";
import { invalidateFeatureSnapshot } from "@/hooks/use-features";
import { availableSendModes, SEND_MODE } from "@/lib/web3/send-mode";
import {
  editorChainOf,
  getEditorBundlesEnabled,
  setEditorBundlesEnabled,
  setEditorSendModeChains,
} from "@/lib/workflow/editor/send-mode-chains";
import {
  actionSwitchNotice,
  chooseNetwork,
  pickSendMode,
  sendModeWarning,
} from "@/lib/workflow/editor/send-mode-editor";
import { currentWorkflowIdAtom, selectedNodeAtom } from "@/lib/workflow/store";
import { type ActionConfigField, findActionById } from "@/plugins/registry";

const EVM = { chainType: "evm", isTestnet: false, isEnabled: true };
const CHAINS = [
  {
    chainId: 1,
    name: "Ethereum",
    symbol: "ETH",
    usePrivateMempoolRpc: true,
    bundleBuilders: ["flashbots", "titan", "quasar"],
    ...EVM,
  },
  {
    chainId: 8453,
    name: "Base",
    symbol: "ETH",
    usePrivateMempoolRpc: false,
    bundleBuilders: [],
    ...EVM,
  },
];

const WRITE = { actionType: "web3/write-contract", network: "1" };
const BUNDLE = {
  ...WRITE,
  sendMode: "bundle",
  usePrivateMempool: false,
  sponsorGas: false,
};

let container: HTMLDivElement;
let root: Root;
let latest: Record<string, unknown> = {};

beforeEach(() => {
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
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const KEPT = new Set([
  "priorityFeeGwei",
  "maxFeeGwei",
  "network",
  "sendMode",
  "bundleBlocks",
  "bundleTipIncreasePercent",
  "bundleBuilders",
  "sponsorGas",
  "simulateAt",
  "simulateTimestampOffsetSec",
]);

// Network, Send as with its box, and Advanced with Sponsor gas and Simulate at.
function allFields(actionType: string): ActionConfigField[] {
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

function Harness({ initial }: { initial: Record<string, unknown> }) {
  const [config, setConfig] = useState(initial);
  latest = config;
  return (
    <ActionConfigRenderer
      config={config}
      fields={allFields(String(initial.actionType))}
      onUpdateConfig={(key, value) =>
        setConfig((current) => {
          const next = { ...current };
          if (value === undefined) {
            delete next[key];
          } else {
            next[key] = value;
          }
          return next;
        })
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

function openAdvanced(): void {
  const toggle = [...container.querySelectorAll("button")].find((candidate) =>
    candidate.textContent?.trim().startsWith("Advanced")
  );
  act(() => toggle?.click());
}

describe("Bundle in the Send as menu", () => {
  const offered = (network: string): string[] =>
    availableSendModes(editorChainOf(network)).map((option) => option.value);

  it("is offered on a network with builders for an organization in the rollout", () => {
    expect(offered("1")).toContain(SEND_MODE.BUNDLE);
    expect(offered("8453")).not.toContain(SEND_MODE.BUNDLE);
  });

  it("is not offered outside the rollout, or while it is not known", () => {
    setEditorBundlesEnabled(false);
    expect(offered("1")).not.toContain(SEND_MODE.BUNDLE);
    setEditorBundlesEnabled(undefined);
    expect(offered("1")).not.toContain(SEND_MODE.BUNDLE);
  });

  it("is only on Write Contract", () => {
    for (const action of [
      "web3/transfer-funds",
      "web3/approve-token",
      "web3/batch-write-contract",
    ]) {
      const send = findActionById(action)
        ?.configFields.flatMap((entry) =>
          entry.type === "group" ? entry.fields : [entry]
        )
        .find((entry) => entry.key === "sendMode");
      expect(
        send?.options?.map((option) => option.value),
        action
      ).not.toContain("bundle");
    }
  });
});

describe("picking Bundle", () => {
  it("turns Sponsor gas off with its notice and writes no bundle settings", () => {
    const change = pickSendMode({ ...WRITE, sponsorGas: true }, "bundle");
    // The box shows the defaults as placeholders; the run uses them when unset.
    expect(Object.fromEntries(change.writes)).toEqual({
      sendMode: "bundle",
      usePrivateMempool: false,
      sponsorGas: false,
    });
    expect(change.notice).toBe(
      "Sponsor gas turned off: bundles are paid from your wallet."
    );
    expect(Object.fromEntries(change.undo)).toMatchObject({
      sendMode: undefined,
    });
  });
});

describe("the bundle box", () => {
  it("moves the fees from Advanced into Tip, and back for another Send as", async () => {
    await render({ ...BUNDLE, priorityFeeGwei: "3", maxFeeGwei: "50" });
    const inBox = (key: string) =>
      byTestId("bundle-settings")?.querySelector(`#${key}`) ?? null;
    expect(inBox("priorityFeeGwei")?.textContent).toBe("3");
    expect(inBox("maxFeeGwei")?.textContent).toBe("50");
    openAdvanced();
    for (const key of ["priorityFeeGwei", "maxFeeGwei"]) {
      expect(container.querySelectorAll(`#${key}`).length, key).toBe(1);
    }
    act(() => root.unmount());
    root = createRoot(container);
    await render({ ...WRITE, sendMode: "private-relay", priorityFeeGwei: "3" });
    openAdvanced();
    expect(byTestId("bundle-settings")).toBeNull();
    expect(container.querySelector("#priorityFeeGwei")?.textContent).toBe("3");
  });

  it("names its two groups and says when it is used", async () => {
    await render(BUNDLE);
    const groups = [
      ...(byTestId("bundle-settings")?.querySelectorAll('[role="group"]') ??
        []),
    ].map(
      (group) =>
        document.getElementById(group.getAttribute("aria-labelledby") ?? "")
          ?.textContent
    );
    expect(groups).toEqual(["Tip", "Sending"]);
    expect(byTestId("bundle-settings")?.textContent).toContain(
      "Only used when Send as is Bundle, except Priority Fee and Max Fee: they also count if you pick something else."
    );
  });

  it("shows under Send as, and hides Simulate at", async () => {
    await render({ ...BUNDLE, bundleBlocks: "3", simulateAt: "next-block" });
    const box = byTestId("bundle-settings");
    expect(box?.getAttribute("role")).toBe("group");
    expect(box?.textContent).toContain("Try for");
    expect(box?.textContent).toContain("Tip increase per block");
    expect(byTestId("bundle-settings-note")?.textContent).toContain(
      "put a deadline in it"
    );
    expect(
      byTestId("bundle-settings-note")?.querySelector("a")?.getAttribute("href")
    ).toBe("https://docs.keeperhub.com/plugins/web3#what-builders-can-do");
    openAdvanced();
    expect(container.querySelector("#simulateAt")).toBeNull();
    expect(container.querySelector("#simulateTimestampOffsetSec")).toBeNull();
    expect(container.querySelector("#sponsorGas")).not.toBeNull();
  });

  it("is not drawn for another Send as", async () => {
    await render({ ...WRITE, sendMode: "private-relay" });
    expect(byTestId("bundle-settings")).toBeNull();
    openAdvanced();
    expect(container.querySelector("#simulateAt")).not.toBeNull();
  });

  it("says what out-of-range blocks need, and hides the tips until both are in range", async () => {
    await render({
      ...BUNDLE,
      bundleBlocks: "9",
      bundleTipIncreasePercent: "20",
      priorityFeeGwei: "5",
      maxFeeGwei: "6.5",
    });
    const blocks = container.querySelector<HTMLInputElement>(
      '[data-setting="bundleBlocks"]'
    );
    expect(blocks?.getAttribute("aria-invalid")).toBe("true");
    const text = byTestId("bundle-settings")?.textContent ?? "";
    expect(text).toContain("Use a whole number from 1 to 5.");
    expect(text).not.toContain("then");
    expect(text).not.toContain("Tries");
  });

  it("lists the tips each block gets, capped at a set Max Fee", async () => {
    await render({
      ...BUNDLE,
      bundleBlocks: "3",
      bundleTipIncreasePercent: "20",
      priorityFeeGwei: "5",
      maxFeeGwei: "6.5",
    });
    expect(byTestId("bundle-settings")?.textContent).toContain(
      "5, then 6, then 6.5 gwei. Max Fee stops it there."
    );
  });

  it("picks builders, keeps at least one, and goes back to all", async () => {
    await render(BUNDLE);
    const trigger = byTestId(
      "bundle-settings"
    )?.querySelector<HTMLButtonElement>("button[aria-expanded]");
    expect(trigger?.getAttribute("aria-expanded")).toBe("false");
    await act(async () => {
      trigger?.click();
      await Promise.resolve();
    });
    const list = byTestId("bundle-builders-list");
    expect(list).not.toBeNull();
    const box = (name: string) =>
      [...(list?.querySelectorAll('[role="checkbox"]') ?? [])].find(
        (candidate) => candidate.parentElement?.textContent?.trim() === name
      ) as HTMLButtonElement | undefined;
    // Display names; the stored values stay the ids.
    await act(async () => {
      box("Titan")?.click();
      await Promise.resolve();
    });
    expect(latest.bundleBuilders).toEqual(["flashbots", "quasar"]);
    await act(async () => {
      box("Flashbots")?.click();
      await Promise.resolve();
    });
    expect(latest.bundleBuilders).toEqual(["quasar"]);
    // The last one stays focusable and announced, but cannot be unticked.
    const last = box("Quasar");
    expect(last?.disabled).toBe(false);
    expect(last?.getAttribute("aria-disabled")).toBe("true");
    expect(last?.getAttribute("aria-describedby")).toBeTruthy();
    await act(async () => {
      last?.click();
      await Promise.resolve();
    });
    expect(latest.bundleBuilders).toEqual(["quasar"]);
    expect(byTestId("bundle-builders-list")?.textContent).toContain(
      "At least one of the builders is needed."
    );
    expect(byTestId("bundle-builders-list")?.textContent).toContain(
      "Includes builders the network adds later."
    );
    await act(async () => {
      box("All builders")?.click();
      await Promise.resolve();
    });
    expect(latest.bundleBuilders).toBeUndefined();
  });

  it("flags a picked builder the network does not list", async () => {
    await render({ ...BUNDLE, bundleBuilders: ["titan", "gone"] });
    expect(byTestId("bundle-settings")?.textContent).toContain(
      "Not on this network: gone. Runs skip it; changing these settings is refused until it is removed."
    );
    expect(byTestId("bundle-settings")?.textContent).toContain("1 of 3");
  });

  it("does not flag builders while the network's list is not known (a template)", async () => {
    await render({
      ...BUNDLE,
      network: "{{@t:Trigger.chainId}}",
      bundleBuilders: ["titan", "quasar"],
    });
    const text = byTestId("bundle-settings")?.textContent ?? "";
    expect(text).not.toContain("Not on this network");
    expect(byTestId("bundle-builders-unchecked")?.textContent).toBe(
      "The network's builders are checked when the step runs."
    );
    expect(
      byTestId("bundle-settings")?.querySelector(".text-red-400")
    ).toBeNull();
  });
});

describe("the organization's bundle flag", () => {
  function featuresAnswer(enabled: boolean) {
    let answer: (value: unknown) => void = () => undefined;
    const pending = new Promise((resolve) => {
      answer = resolve;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        url === "/api/features"
          ? pending.then(() => ({
              ok: true,
              json: () => Promise.resolve({ bundleSendEnabled: enabled }),
            }))
          : Promise.resolve({ ok: true, json: () => Promise.resolve(CHAINS) })
      )
    );
    return () => answer(undefined);
  }

  it("re-renders Send as when the flag arrives after mount", async () => {
    const arrive = featuresAnswer(false);
    invalidateFeatureSnapshot();
    setEditorBundlesEnabled(undefined);
    await render(BUNDLE);
    expect(container.textContent).not.toContain("Bundles are not turned on");
    await act(async () => {
      arrive();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(container.textContent).toContain(
      "Bundles are not turned on for this organization"
    );
  });

  it("is read again for the new organization after an org switch", async () => {
    setEditorBundlesEnabled(true);
    await render(BUNDLE);
    expect(container.textContent).not.toContain("Bundles are not turned on");
    const arrive = featuresAnswer(false);
    await act(async () => {
      invalidateFeatureSnapshot();
      await Promise.resolve();
    });
    // Unknown meanwhile: neither offered nor warned.
    expect(getEditorBundlesEnabled()).toBeUndefined();
    await act(async () => {
      arrive();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(getEditorBundlesEnabled()).toBe(false);
    expect(container.textContent).toContain(
      "Bundles are not turned on for this organization"
    );
  });
});

describe("warnings and changes around Bundle", () => {
  it("sets Normal with a builders notice on a network without them", () => {
    const base = CHAINS[1];
    const change = chooseNetwork(BUNDLE, base, "network");
    expect(Object.fromEntries(change.writes)).toMatchObject({
      sendMode: "transaction",
    });
    expect(change.notice).toBe(
      "Send as changed to Normal transaction (public mempool): Base has no block builders that take bundles."
    );
  });

  it("keeps Bundle on a network change while the rollout is not known", () => {
    setEditorBundlesEnabled(undefined);
    expect(chooseNetwork(BUNDLE, CHAINS[0], "network").writes).toEqual([]);
  });

  it("warns that a Safe connection or the rollout stops the step", () => {
    expect(
      sendModeWarning({ ...BUNDLE, web3Connection: "safe:s1" })
    ).toMatchObject({ fails: true, unsupported: true });
    setEditorBundlesEnabled(false);
    expect(sendModeWarning(BUNDLE)?.text).toBe(
      "Bundles are not turned on for this organization, so this step fails before sending."
    );
    expect(
      sendModeWarning({ ...BUNDLE, web3Connection: "safe:s1" })?.text
    ).toBe(
      'Send as: Bundle (sendMode: "bundle") cannot send through a Safe or Roles connection yet. Use your wallet (EOA) connection, or set Send as to Normal transaction (sendMode: "transaction").'
    );
    setEditorBundlesEnabled(undefined);
    expect(sendModeWarning(BUNDLE)).toBeUndefined();
  });

  it("says why an action switch set Normal", () => {
    const change = actionSwitchNotice(BUNDLE, {
      ...BUNDLE,
      actionType: "web3/batch-write-contract",
      sendMode: "transaction",
    });
    expect(change?.notice).toBe(
      "Send as changed to Normal transaction (public mempool): only Write Contract can send as a bundle."
    );
  });

  it("shows a BUNDLE badge on the canvas", async () => {
    await act(async () => {
      root.render(<SendModeBadge config={BUNDLE} />);
      await Promise.resolve();
    });
    const badge = byTestId("send-mode-badge");
    expect(badge?.textContent).toContain("BUNDLE");
    expect(badge?.getAttribute("title")).toBe(
      "Send as: Bundle to block builders"
    );
  });
});

const BUNDLE_AND_PUBLIC = { ...BUNDLE, sendMode: "bundle-and-public" };
const PUBLIC_HINT =
  "Sent to the block builders and to the public mempool too, from the first target block (or Not before, when set). Only one copy can be mined. If the public copy is mined and reverts, your wallet pays its gas. Anyone can see the public copy, and it stays valid until the wallet's next transaction. Each builder sees the calldata and gets valid signed transactions.";
const RISK_HINT =
  "Your first offer, the lowest, goes out publicly. Everybody can see it and trade around it. It can land later, and it can cost gas even if you lose.";

function describedText(element: Element | null | undefined): string[] {
  return (element?.getAttribute("aria-describedby") ?? "")
    .split(" ")
    .filter(Boolean)
    .map((id) => document.getElementById(id)?.textContent ?? `missing ${id}`);
}

function fallbackTrigger(): HTMLElement | null {
  return container.querySelector('[data-setting="bundleFallback"]');
}

describe("what builders can do", () => {
  const TRUST = /valid signed transactions|read your call|sees the calldata/g;

  it("is always on the page in the box note", async () => {
    for (const sendMode of ["bundle", "bundle-and-public"]) {
      act(() => root.unmount());
      root = createRoot(container);
      await render({ ...BUNDLE, sendMode, notBefore: "4102444800" });
      const note = byTestId("bundle-settings-note");
      expect(note?.textContent?.match(TRUST), sendMode).not.toBeNull();
      expect(
        [...(note?.querySelectorAll("a") ?? [])].map((link) => link.textContent)
      ).toEqual(["What builders can do"]);
      expect(
        byTestId("not-before-start")?.querySelector("a")?.getAttribute("href")
      ).toBe(
        "https://docs.keeperhub.com/plugins/web3#send-ahead-with-not-before"
      );
    }
  });

  it("is left out of the menu descriptions, which stay short enough for a phone", () => {
    for (const option of availableSendModes(editorChainOf("1"))) {
      expect(option.description.match(TRUST), option.value).toBeNull();
      if (option.value !== SEND_MODE.PRIVATE_RELAY) {
        expect(option.description.length, option.value).toBeLessThanOrEqual(
          110
        );
      }
    }
  });
});

describe("Bundle and public in the Send as menu", () => {
  it("is offered where Bundle is, with its label, hint, badge and Sponsor gas notice", () => {
    const option = availableSendModes(editorChainOf("1")).find(
      (candidate) => candidate.value === "bundle-and-public"
    );
    expect(option).toMatchObject({
      label: "Bundle and public",
      shortLabel: "Bundle and public",
      badge: "BUNDLE + PUBLIC",
      sponsorOffNotice:
        "Sponsor gas turned off: bundles are paid from your wallet.",
    });
    expect(option?.hint ?? option?.description).toBe(PUBLIC_HINT);
    const offered = (network: string) =>
      availableSendModes(editorChainOf(network)).map((entry) => entry.value);
    expect(offered("8453")).not.toContain("bundle-and-public");
    setEditorBundlesEnabled(false);
    expect(offered("1")).not.toContain("bundle-and-public");
  });

  it("is only on Write Contract", () => {
    const values = (action: string) =>
      findActionById(action)
        ?.configFields.flatMap((entry) =>
          entry.type === "group" ? entry.fields : [entry]
        )
        .find((entry) => entry.key === "sendMode")
        ?.options?.map((option) => option.value);
    expect(values("web3/write-contract")).toContain("bundle-and-public");
    expect(values("web3/transfer-funds")).not.toContain("bundle-and-public");
    expect(values("web3/batch-write-contract")).not.toContain(
      "bundle-and-public"
    );
  });

  it("turns Sponsor gas off with the bundle notice when picked", () => {
    const change = pickSendMode(
      { ...WRITE, sponsorGas: true },
      "bundle-and-public"
    );
    expect(Object.fromEntries(change.writes)).toEqual({
      sendMode: "bundle-and-public",
      usePrivateMempool: false,
      sponsorGas: false,
    });
    expect(change.notice).toBe(
      "Sponsor gas turned off: bundles are paid from your wallet."
    );
  });

  it("explains itself behind the small i, which opens by tap", async () => {
    await render(BUNDLE_AND_PUBLIC);
    const help = container.querySelector<HTMLButtonElement>(
      '[aria-label="About Send as"]'
    );
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe = () => undefined;
        unobserve = () => undefined;
        disconnect = () => undefined;
      }
    );
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
    await act(async () => {
      help?.click();
      await Promise.resolve();
    });
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(
      PUBLIC_HINT
    );
  });

  it("draws the bundle box without If not won", async () => {
    await render({ ...BUNDLE_AND_PUBLIC, bundleFallback: "public" });
    const box = byTestId("bundle-settings");
    expect(box?.textContent).toContain("Try for");
    expect(box?.textContent).toContain("Tip increase per block");
    expect(box?.textContent).not.toContain("If not won");
    expect(fallbackTrigger()).toBeNull();
    expect(byTestId("bundle-fallback-risk")).toBeNull();
  });

  it("shows a BUNDLE + PUBLIC badge on the canvas", async () => {
    await act(async () => {
      root.render(<SendModeBadge config={BUNDLE_AND_PUBLIC} />);
      await Promise.resolve();
    });
    const badge = byTestId("send-mode-badge");
    expect(badge?.firstChild?.textContent).toBe("BUNDLE + PUBLIC");
    expect(badge?.getAttribute("title")).toBe("Send as: Bundle and public");
    expect(byTestId("send-mode-warning-badge")).toBeNull();
  });
});

describe("If not won", () => {
  const field = () =>
    findActionById("web3/write-contract")
      ?.configFields.flatMap((entry) =>
        entry.type === "group" ? entry.fields : [entry]
      )
      .find((entry) => entry.key === "bundleFallback");

  it("is a Stop / Send publicly select shown only for Bundle, with no default", () => {
    expect(field()).toMatchObject({
      label: "If not won",
      type: "select",
      options: [
        { label: "Stop", value: "stop" },
        { label: "Send publicly", value: "public" },
      ],
      showWhen: { field: "sendMode", equals: "bundle" },
    });
    // A default would be written onto every new Write Contract step.
    expect(field()?.defaultValue).toBeUndefined();
  });

  it("shows Stop when unset, after the tips, with its help read with it", async () => {
    await render(BUNDLE);
    const trigger = fallbackTrigger();
    expect(trigger?.textContent).toBe("Stop");
    expect(trigger?.getAttribute("aria-invalid")).toBeNull();
    expect(describedText(trigger)).toEqual([]);
    expect(byTestId("bundle-fallback-risk")).toBeNull();
    // Order in the box: the tips, then If not won, then the note.
    const settings = [
      ...(byTestId("bundle-settings")?.querySelectorAll("[data-setting]") ??
        []),
    ].map((element) => element.getAttribute("data-setting"));
    expect(settings.at(-1)).toBe("bundleFallback");
    expect(settings.at(-2)).toBe("bundleBlocks");
    expect(
      [...container.querySelectorAll("label")].find(
        (label) => label.textContent === "If not won"
      )?.htmlFor
    ).toBe(trigger?.id);
  });

  it("with Send publicly, warns that a mined public copy that reverts is paid for", async () => {
    await render({ ...BUNDLE, bundleFallback: "public" });
    const trigger = fallbackTrigger();
    expect(trigger?.textContent).toBe("Send publicly");
    expect(byTestId("bundle-fallback-risk")?.textContent).toBe(RISK_HINT);
    expect(describedText(trigger)).toEqual([RISK_HINT]);
  });

  it("flags a saved value that is neither choice", async () => {
    await render({ ...BUNDLE, bundleFallback: "{{Read.value}}" });
    const trigger = fallbackTrigger();
    expect(trigger?.getAttribute("aria-invalid")).toBe("true");
    expect(trigger?.textContent).toBe("{{Read.value}}");
    expect(describedText(trigger)).toEqual(["Pick Stop or Send publicly."]);
  });

  it("writes the picked choice", async () => {
    // jsdom has no scrollIntoView, which the open list calls.
    Element.prototype.scrollIntoView ??= () => undefined;
    await render(BUNDLE);
    const trigger = fallbackTrigger();
    await act(async () => {
      trigger?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true })
      );
      await Promise.resolve();
    });
    const option = [...document.body.querySelectorAll('[role="option"]')].find(
      (candidate) => candidate.textContent === "Send publicly"
    );
    expect(option).toBeDefined();
    await act(async () => {
      option?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true })
      );
      await Promise.resolve();
    });
    expect(latest.bundleFallback).toBe("public");
    expect(byTestId("bundle-fallback-risk")?.textContent).toBe(RISK_HINT);
  });
});
