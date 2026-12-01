import { ReactFlowProvider } from "@xyflow/react";
import { createStore, Provider } from "jotai";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OverlayProvider } from "@/components/overlays/overlay-provider";
import { Web3ConnectionSelect } from "@/components/workflow/config/web3-connection-select";
import { ActionNode } from "@/components/workflow/nodes/action-node";
import { integrationsLoadedAtom } from "@/lib/integrations-store";
import { SENDER_NOT_CHOSEN } from "@/lib/safe/sender-not-chosen";

// No step that reads a Web3 Connection needs a connection today; this flag
// makes its plugin need one, so both warnings can meet.
const registry = vi.hoisted(() => ({ needsConnection: false }));
vi.mock("@/plugins/registry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/plugins/registry")>();
  return {
    ...actual,
    getIntegration: (type: Parameters<typeof actual.getIntegration>[0]) => {
      const plugin = actual.getIntegration(type);
      return plugin && registry.needsConnection
        ? { ...plugin, requiresCredentials: true }
        : plugin;
    },
  };
});

afterEach(() => {
  registry.needsConnection = false;
});

function renderStep(
  web3Connection: string,
  actionType = "web3/transfer-funds"
): string {
  const props = {
    id: "swap-1",
    selected: false,
    data: {
      label: "Swap USDC",
      type: "action",
      config: {
        actionType,
        network: "1",
        web3Connection,
      },
    },
  } as unknown as Parameters<typeof ActionNode>[0];
  const store = createStore();
  store.set(integrationsLoadedAtom, true);
  return renderToStaticMarkup(
    <Provider store={store}>
      <OverlayProvider>
        <ReactFlowProvider>
          <ActionNode {...props} />
        </ReactFlowProvider>
      </OverlayProvider>
    </Provider>
  );
}

function renderPicker(value: string, safesAllowed = true): string {
  return renderToStaticMarkup(
    <Web3ConnectionSelect
      network="1"
      onChange={() => undefined}
      safesAllowed={safesAllowed}
      value={value}
    />
  );
}

describe("a copied step that needs a sender", () => {
  it("is marked on the canvas until a sender is picked", () => {
    const marked = renderStep(SENDER_NOT_CHOSEN);
    expect(marked).toContain('data-testid="step-needs-sender"');
    expect(marked).toContain('<span class="sr-only">Pick a sender</span>');
    // Its own icon, not the missing-connection triangle.
    expect(marked).toContain("lucide-wallet");
    expect(marked).not.toContain("lucide-triangle-alert");

    for (const picked of ["default", "eoa", "safe:own-safe"]) {
      expect(renderStep(picked)).not.toContain("step-needs-sender");
    }
  });

  it("keeps the missing-connection warning when the connection is missing too", () => {
    registry.needsConnection = true;
    const both = renderStep(SENDER_NOT_CHOSEN);
    expect(both).toContain('data-testid="step-needs-sender"');
    expect(both).toContain('title="Pick a sender and a connection"');
    expect(both).toContain(
      '<span class="sr-only">Pick a sender and a connection</span>'
    );
    expect(both).toContain("lucide-triangle-alert");
    expect(both).not.toContain("lucide-wallet");

    // A picked sender leaves the plain missing-connection warning.
    const connectionOnly = renderStep("default");
    expect(connectionOnly).toContain("lucide-triangle-alert");
    expect(connectionOnly).not.toContain("step-needs-sender");
    expect(connectionOnly).not.toContain("Pick a sender");
  });

  it("is inert on Batch Write Contract: no badge, no field error", () => {
    expect(
      renderStep(SENDER_NOT_CHOSEN, "web3/batch-write-contract")
    ).not.toContain("step-needs-sender");
    const picker = renderPicker(SENDER_NOT_CHOSEN, false);
    expect(picker).not.toContain('aria-invalid="true"');
    expect(picker).not.toContain("web3Connection-error");
    expect(picker).not.toContain("Pick a sender");
  });

  it("is not marked on a step whose action never reads its Web3 Connection", () => {
    for (const actionType of ["aave-v3/supply", "web3/sign-typed-data"]) {
      expect(renderStep(SENDER_NOT_CHOSEN, actionType)).not.toContain(
        "step-needs-sender"
      );
    }
  });

  it("shows the field error in its Web3 Connection picker until one is picked", () => {
    const waiting = renderPicker(SENDER_NOT_CHOSEN);
    expect(waiting).toContain('aria-invalid="true"');
    expect(waiting).toContain("Pick a sender");
    expect(waiting).toContain('id="web3Connection-error"');
    // The marker value is never offered as a stale Safe option.
    expect(waiting).not.toContain("Unavailable");
    // Matched by the wallet record, not on-chain ownership; a new sender
    // changes msg.sender, so the field says what to check.
    expect(waiting).toContain(
      "This step used a Safe that isn&#x27;t in your organization&#x27;s wallets."
    );
    expect(waiting).toContain(
      "The step will send from the wallet you pick; check it holds the funds or roles the step needs."
    );
    expect(waiting).not.toContain("does not own");

    const picked = renderPicker("eoa");
    expect(picked).not.toContain('aria-invalid="true"');
    expect(picked).not.toContain("web3Connection-error");
    expect(picked).not.toContain("The step will send from the wallet you pick");
  });
});
