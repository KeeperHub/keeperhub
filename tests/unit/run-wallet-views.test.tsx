// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/wallet/wallet-api", () => ({
  fetchOrgWallets: vi.fn(),
  fetchWorkflowWallet: vi.fn(),
}));
vi.mock("@/lib/auth-client", () => ({
  authClient: { useActiveOrganization: () => ({ data: null }) },
}));

import {
  RunWalletCell,
  StepWalletCell,
} from "@/components/analytics/run-wallet-cell";
import { RunWalletList } from "@/components/executions/execution-share-view";
import { WalletLabelsContext } from "@/components/org-wallets/use-wallet-labels";
import { FallbackChip } from "@/components/workflow/fallback-chip";
import { RunWalletLine } from "@/components/workflow/run-wallet-line";
import type { RunWallet } from "@/lib/org-wallets/run-wallet-view";

const OWN = "0x4b1e9D27C6a0F3e8B5C14d72A9e60f31cB2E07Ad";
const BACKUP = "0x9c2B7e1D4A3f6B8C0d5E2f1A7b4c9E3d6a8f0b1c";
const LABELS = new Map([
  ["w-own", "Keepers"],
  ["w-back", "Treasury"],
]);

function runWallet(fallbackChainIds: number[]): RunWallet {
  return {
    walletId: "w-own",
    address: OWN,
    fallbackWalletId: "w-back",
    fallbackAddress: BACKUP,
    fallbackChainIds,
  };
}

let container: HTMLDivElement;
let root: Root;

function render(node: React.ReactNode): void {
  act(() => {
    root.render(node);
  });
}

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("[]"))
  );
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const text = (testId: string): string =>
  container.querySelector(`[data-testid="${testId}"]`)?.textContent ?? "";

describe("RunWalletLine", () => {
  it("names the run's wallet, and its fallback only once the run moved to it", () => {
    render(
      <WalletLabelsContext value={LABELS}>
        <RunWalletLine wallet={runWallet([])} />
      </WalletLabelsContext>
    );
    expect(text("run-wallet")).toContain("Keepers");
    expect(
      container.querySelector('[data-testid="run-wallet-fallback"]')
    ).toBeNull();

    render(
      <WalletLabelsContext value={LABELS}>
        <RunWalletLine wallet={runWallet([8453])} />
      </WalletLabelsContext>
    );
    expect(text("run-wallet-fallback")).toContain("Fallback sent on Base");
    expect(text("run-wallet-fallback")).toContain("Treasury");
  });

  it("names a chain the static list lacks from the chains registry", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      Response.json([{ chainId: 56, name: "BNB Chain", symbol: "BNB" }])
    );
    render(
      <WalletLabelsContext value={LABELS}>
        <RunWalletLine wallet={runWallet([56])} />
      </WalletLabelsContext>
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(text("run-wallet-fallback")).toContain("Fallback sent on BNB Chain");
  });
});

describe("Public run wallet", () => {
  it("lists the fallback only when it sent, with the chains", () => {
    render(
      <RunWalletList
        wallet={{ address: OWN, fallbackAddress: BACKUP, fallbackChainIds: [] }}
      />
    );
    expect(text("public-run-wallet")).toContain(OWN);
    expect(text("public-run-wallet")).not.toContain(BACKUP);

    render(
      <RunWalletList
        wallet={{
          address: OWN,
          fallbackAddress: BACKUP,
          fallbackChainIds: [8453],
        }}
      />
    );
    expect(text("public-run-wallet")).toContain(BACKUP);
    expect(text("public-run-wallet")).toContain("Sent on Base");
  });
});

describe("Fallback chip", () => {
  it("shows the fallback's name and short address, not only in a tooltip", () => {
    render(
      <WalletLabelsContext value={LABELS}>
        <FallbackChip
          wallet={{ walletId: "w-back", address: BACKUP, source: "fallback" }}
        />
      </WalletLabelsContext>
    );
    expect(text("step-fallback-wallet")).toContain("Sent from fallback");
    expect(text("step-fallback-wallet")).toContain("Treasury");
    expect(text("step-fallback-wallet")).toContain("0x9c2B");
    // It sits inside the step's toggle button, so it must hold no button.
    expect(
      container.querySelector('[data-testid="step-fallback-wallet"] button')
    ).toBeNull();
  });
});

describe("Analytics wallet cells", () => {
  function table(row: React.ReactNode): React.ReactNode {
    return (
      <WalletLabelsContext value={LABELS}>
        <table>
          <tbody>
            <tr>{row}</tr>
          </tbody>
        </table>
      </WalletLabelsContext>
    );
  }

  it("shows the run's wallet by name, and its fallback when it moved", () => {
    render(
      table(<RunWalletCell run={{ wallet: runWallet([8453]) } as never} />)
    );
    expect(text("analytics-run-wallet")).toContain("Keepers");
    expect(text("analytics-run-wallet")).toContain(
      "Fallback Treasury sent on Base"
    );

    render(table(<RunWalletCell run={{ wallet: runWallet([]) } as never} />));
    expect(text("analytics-run-wallet")).not.toContain("Treasury");
  });

  it("falls back to the address without a label, and a dash with no wallet", () => {
    render(
      <table>
        <tbody>
          <tr>
            <RunWalletCell run={{ wallet: runWallet([]) } as never} />
          </tr>
        </tbody>
      </table>
    );
    expect(text("analytics-run-wallet")).toContain("0x4b1e");
    render(table(<RunWalletCell run={{ wallet: null } as never} />));
    expect(container.querySelector("td")?.textContent).toBe("-");
  });

  it("names the wallet a step chose, and marks a fallback send", () => {
    render(
      table(
        <StepWalletCell
          step={
            {
              signingWallet: {
                walletId: "w-back",
                address: BACKUP,
                source: "fallback",
              },
            } as never
          }
        />
      )
    );
    expect(container.textContent).toContain("Sent from fallback: Treasury");
  });
});
