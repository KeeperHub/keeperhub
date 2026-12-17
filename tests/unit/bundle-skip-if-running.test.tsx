// @vitest-environment jsdom
import { createStore, Provider } from "jotai";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import "@/lib/workflow/editor/extensions";
import { ActionConfigRenderer } from "@/components/workflow/config/action-config-renderer";
import { isBundleMode, SEND_MODE, type SendMode } from "@/lib/web3/send-mode";
import {
  BUNDLE_SKIP_IF_RUNNING_NOTICE,
  otherBundleStep,
  skipIfRunningForBundle,
  skipIfRunningUndone,
} from "@/lib/workflow/editor/bundle-skip-if-running";
import {
  setEditorBundlesEnabled,
  setEditorSendModeChains,
} from "@/lib/workflow/editor/send-mode-chains";
import {
  currentWorkflowIdAtom,
  nodesAtom,
  selectedNodeAtom,
  type WorkflowNode,
} from "@/lib/workflow/store";
import { type ActionConfigField, findActionById } from "@/plugins/registry";

const SOLANA = "101";
const CHAINS = [
  {
    chainId: 1,
    name: "Ethereum",
    symbol: "ETH",
    usePrivateMempoolRpc: true,
    bundleBuilders: ["flashbots", "titan"],
    chainType: "evm",
    isTestnet: false,
    isEnabled: true,
  },
];

function trigger(config: Record<string, unknown>): WorkflowNode {
  return {
    id: "trigger-1",
    position: { x: 0, y: 0 },
    data: { label: "Trigger", type: "trigger", config },
  };
}

const ACTION: WorkflowNode = {
  id: "node-1",
  position: { x: 0, y: 100 },
  data: { label: "Write", type: "action", config: {} },
};

const MODES = Object.values(SEND_MODE) as SendMode[];

describe("skipIfRunningForBundle", () => {
  const triggers: Record<string, unknown>[] = [
    { triggerType: "Block", network: "1" },
    { triggerType: "Block", network: "1", skipIfRunning: "false" },
    { triggerType: "Block", network: "1", skipIfRunning: false },
    { triggerType: "Block", network: "1", skipIfRunning: "" },
    { triggerType: "Block", network: "1", skipIfRunning: "yes" },
    { triggerType: "Block", network: "1", skipIfRunning: "true" },
    { triggerType: "Block", network: "1", skipIfRunning: true },
    { triggerType: "Block", network: SOLANA },
    { triggerType: "Schedule", network: "1" },
    { triggerType: "Manual" },
  ];

  it("turns the switch on only for a pick into a bundle mode on a Block trigger that has it off", () => {
    for (const config of triggers) {
      for (const from of MODES) {
        for (const to of MODES) {
          const on =
            config.skipIfRunning === true || config.skipIfRunning === "true";
          const expected =
            isBundleMode(to) &&
            !isBundleMode(from) &&
            config.triggerType === "Block" &&
            config.network !== SOLANA &&
            !on;
          const change = skipIfRunningForBundle(
            [ACTION, trigger(config)],
            from,
            to
          );
          expect(
            change !== undefined,
            JSON.stringify({ config, from, to })
          ).toBe(expected);
          if (change) {
            expect(change).toEqual({
              triggerId: "trigger-1",
              before: config.skipIfRunning,
            });
          }
        }
      }
    }
  });

  it("does nothing without a trigger node", () => {
    expect(skipIfRunningForBundle([ACTION], "transaction", "bundle")).toBe(
      undefined
    );
  });

  it("puts back the value it replaced, or drops the key when there was none", () => {
    const now = { triggerType: "Block", skipIfRunning: "true" };
    expect(skipIfRunningUndone(now, undefined)).toStrictEqual({
      triggerType: "Block",
    });
    expect(skipIfRunningUndone(now, "yes")).toEqual({
      triggerType: "Block",
      skipIfRunning: "yes",
    });
    expect(skipIfRunningUndone(now, "false")).toEqual({
      triggerType: "Block",
      skipIfRunning: "false",
    });
  });
});

describe("otherBundleStep", () => {
  function step(id: string, sendMode?: string, type = "action"): WorkflowNode {
    return {
      id,
      position: { x: 0, y: 0 },
      data: {
        label: id,
        type: type as WorkflowNode["data"]["type"],
        config: sendMode === undefined ? {} : { sendMode },
      },
    };
  }

  it("names an action step other than the given one in a bundle mode, and nothing else", () => {
    for (const mode of MODES) {
      const nodes = [
        trigger({ sendMode: SEND_MODE.BUNDLE }),
        step("a", "bundle"),
        step("b", mode),
      ];
      expect(otherBundleStep(nodes, "a"), mode).toBe(
        isBundleMode(mode) ? "b" : undefined
      );
      // The step itself never counts.
      expect(otherBundleStep(nodes, "b"), mode).toBe("a");
    }
    expect(otherBundleStep([step("a", "bundle")], "a")).toBeUndefined();
    expect(otherBundleStep([step("a"), step("b")], "a")).toBeUndefined();
    expect(
      otherBundleStep([step("a"), step("t", "bundle", "trigger")], "a")
    ).toBeUndefined();
  });
});

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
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
  // jsdom has no scrollIntoView, which the open list calls.
  Element.prototype.scrollIntoView ??= () => undefined;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

function sendAsField(): ActionConfigField[] {
  return (findActionById("web3/write-contract")?.configFields ?? []).filter(
    (entry) =>
      entry.type !== "group" &&
      (entry.key === "network" || entry.key === "sendMode")
  );
}

// Changes the step's config from outside the field, as Sponsor gas or a notice's Undo does.
let setStepConfig: (next: Record<string, unknown>) => void = () => undefined;

function Harness() {
  const [config, setConfig] = useState<Record<string, unknown>>({
    actionType: "web3/write-contract",
    network: "1",
    sponsorGas: false,
  });
  setStepConfig = (next) => setConfig((current) => ({ ...current, ...next }));
  return (
    <ActionConfigRenderer
      config={config}
      fields={sendAsField()}
      onUpdateConfig={(key, value) =>
        setConfig((current) => ({ ...current, [key]: value }))
      }
    />
  );
}

type Store = ReturnType<typeof createStore>;

async function render(
  triggerConfig: Record<string, unknown>,
  others: WorkflowNode[] = []
): Promise<Store> {
  const store = createStore();
  store.set(currentWorkflowIdAtom, "wf-1");
  store.set(selectedNodeAtom, "node-1");
  store.set(nodesAtom, [trigger(triggerConfig), ACTION, ...others]);
  await act(async () => {
    root.render(
      <Provider store={store}>
        <Harness />
      </Provider>
    );
    await Promise.resolve();
  });
  return store;
}

function triggerConfig(store: Store): Record<string, unknown> | undefined {
  return store.get(nodesAtom).find((node) => node.id === "trigger-1")?.data
    .config;
}

function notice(): HTMLElement | null {
  return document.querySelector(
    '[data-testid="bundle-skip-if-running-notice"]'
  );
}

async function pick(label: string): Promise<void> {
  await act(async () => {
    document
      .getElementById("sendMode")
      ?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true })
      );
    await Promise.resolve();
  });
  const option = [...document.body.querySelectorAll('[role="option"]')].find(
    (candidate) => candidate.textContent?.startsWith(label)
  );
  expect(option, label).toBeDefined();
  await act(async () => {
    option?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true })
    );
    await Promise.resolve();
  });
}

describe("picking a bundle mode on a Block-triggered workflow", () => {
  it("turns Skip if running on with a notice, and Undo turns it back off", async () => {
    const store = await render({ triggerType: "Block", network: "1" });
    await pick("Bundle to block builders");
    expect(triggerConfig(store)?.skipIfRunning).toBe("true");
    expect(notice()?.textContent).toContain(BUNDLE_SKIP_IF_RUNNING_NOTICE);

    // Between bundle modes the switch is left alone and the notice stays.
    await pick("Bundle and public");
    expect(notice()).not.toBeNull();

    const undo = [...(notice()?.querySelectorAll("button") ?? [])].find(
      (button) => button.textContent?.startsWith("Undo")
    );
    await act(async () => {
      undo?.click();
      await Promise.resolve();
    });
    expect(triggerConfig(store)).toStrictEqual({
      triggerType: "Block",
      network: "1",
    });
    expect(notice()).toBeNull();
    expect(document.getElementById("sendMode")?.textContent).toBe(
      "Bundle and public"
    );
  });

  it("puts the switch back and hides the notice once the step leaves the bundle modes", async () => {
    for (const before of [undefined, "false"]) {
      const config =
        before === undefined
          ? { triggerType: "Block", network: "1" }
          : { triggerType: "Block", network: "1", skipIfRunning: before };
      // A fresh step each time.
      act(() => root.unmount());
      root = createRoot(container);
      const store = await render(config);
      await pick("Bundle to block builders");
      expect(triggerConfig(store)?.skipIfRunning).toBe("true");
      await pick("Normal transaction");
      expect(notice()).toBeNull();
      expect(triggerConfig(store)).toStrictEqual(config);
      // Picking Bundle again turns it on again, with the notice.
      await pick("Bundle and public");
      expect(triggerConfig(store)?.skipIfRunning).toBe("true");
      expect(notice()).not.toBeNull();
    }
  });

  it("puts the switch back when the step leaves the bundle modes from outside the field", async () => {
    const store = await render({ triggerType: "Block", network: "1" });
    await pick("Bundle to block builders");
    await act(async () => {
      setStepConfig({ sendMode: "transaction" });
      await Promise.resolve();
    });
    expect(document.getElementById("sendMode")?.textContent).toBe(
      "Normal transaction"
    );
    expect(triggerConfig(store)).toStrictEqual({
      triggerType: "Block",
      network: "1",
    });
    expect(notice()).toBeNull();
  });

  it("leaves a switch the user changed since alone when the step leaves the bundle modes", async () => {
    const store = await render({ triggerType: "Block", network: "1" });
    await pick("Bundle to block builders");
    const changed = { ...triggerConfig(store), skipIfRunning: "false" };
    act(() => {
      store.set(nodesAtom, [trigger(changed), ACTION]);
    });
    expect(notice()).toBeNull();
    await pick("Normal transaction");
    expect(triggerConfig(store)).toStrictEqual(changed);
  });

  it("Dismiss only hides the notice: leaving Bundle later still puts the switch back", async () => {
    const store = await render({ triggerType: "Block", network: "1" });
    await pick("Bundle to block builders");
    const dismiss = notice()?.querySelector<HTMLButtonElement>(
      'button[aria-label="Dismiss"]'
    );
    expect(dismiss).not.toBeNull();
    await act(async () => {
      dismiss?.click();
      await Promise.resolve();
    });
    expect(notice()).toBeNull();
    expect(triggerConfig(store)?.skipIfRunning).toBe("true");
    // Between bundle modes the dismissed notice stays hidden.
    await pick("Bundle and public");
    expect(notice()).toBeNull();
    await pick("Normal transaction");
    expect(triggerConfig(store)).toStrictEqual({
      triggerType: "Block",
      network: "1",
    });
  });

  it("keeps the switch on while another step still sends bundles, and puts it back when that last step leaves", async () => {
    const other: WorkflowNode = {
      id: "node-2",
      position: { x: 0, y: 200 },
      data: {
        label: "Write 2",
        type: "action",
        config: { actionType: "web3/write-contract", network: "1" },
      },
    };
    const store = await render({ triggerType: "Block", network: "1" }, [other]);
    await pick("Bundle to block builders");
    expect(triggerConfig(store)?.skipIfRunning).toBe("true");
    // The second step picks Bundle; the switch is on already, so it is left alone.
    act(() => {
      store.set(
        nodesAtom,
        store.get(nodesAtom).map((node) =>
          node.id === "node-2"
            ? {
                ...node,
                data: {
                  ...node.data,
                  config: { ...node.data.config, sendMode: SEND_MODE.BUNDLE },
                },
              }
            : node
        )
      );
    });
    await pick("Normal transaction");
    expect(notice()).toBeNull();
    expect(triggerConfig(store)?.skipIfRunning).toBe("true");
    // The second step, opened in Bundle, holds the hidden notice; leaving Bundle puts the switch back.
    act(() => {
      store.set(selectedNodeAtom, "node-2");
      setStepConfig({ sendMode: SEND_MODE.BUNDLE });
    });
    expect(notice()).toBeNull();
    await pick("Normal transaction");
    expect(triggerConfig(store)).toStrictEqual({
      triggerType: "Block",
      network: "1",
    });
  });

  it("keeps the switch on when a duplicate of the step still sends bundles", async () => {
    const store = await render({ triggerType: "Block", network: "1" });
    await pick("Bundle and public");
    expect(triggerConfig(store)?.skipIfRunning).toBe("true");
    // A duplicate copies the step's config, bundle mode included.
    const duplicate: WorkflowNode = {
      id: "node-1-copy",
      position: { x: 0, y: 200 },
      data: {
        label: "Write (copy)",
        type: "action",
        config: {
          actionType: "web3/write-contract",
          network: "1",
          sendMode: SEND_MODE.BUNDLE_AND_PUBLIC,
        },
      },
    };
    act(() => {
      store.set(nodesAtom, [...store.get(nodesAtom), duplicate]);
    });
    await pick("Normal transaction");
    expect(notice()).toBeNull();
    expect(triggerConfig(store)?.skipIfRunning).toBe("true");
  });

  it("says what it turned on and why", () => {
    expect(BUNDLE_SKIP_IF_RUNNING_NOTICE).toBe(
      'Turned on "Skip if the previous run is still running" in the Block trigger, so new blocks do not start runs while a bundle holds the wallet.'
    );
  });

  it("leaves a switch already on, and other triggers, alone", async () => {
    for (const config of [
      { triggerType: "Block", network: "1", skipIfRunning: "true" },
      { triggerType: "Schedule", network: "1" },
    ]) {
      const store = await render(config);
      await pick("Bundle to block builders");
      expect(triggerConfig(store)).toStrictEqual(config);
      expect(notice()).toBeNull();
    }
  });
});
