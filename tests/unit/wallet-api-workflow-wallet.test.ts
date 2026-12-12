import { afterEach, describe, expect, it, vi } from "vitest";

const stepUp = vi.hoisted(() => ({ runWalletStepUp: vi.fn() }));
vi.mock("@/lib/wallet/step-up-client", () => stepUp);

import { slotChoices } from "@/lib/org-wallets/workflow-wallet-shared";
import { saveWorkflowWallet, type WalletChoice } from "@/lib/wallet/wallet-api";

const wallet = (id: string, isPrimary = false): WalletChoice => ({
  id,
  label: id,
  address: `0x${id.padStart(40, "0")}`,
  isPrimary,
});
const WALLETS = [wallet("a1", true), wallet("b2"), wallet("c3")];

afterEach(() => {
  stepUp.runWalletStepUp.mockReset();
  vi.unstubAllGlobals();
});

describe("slotChoices", () => {
  it("offers every wallet on the plan", () => {
    expect(slotChoices(WALLETS, "b2", true)).toEqual(WALLETS);
  });

  it("off the plan, offers only the primary and the wallet the slot has", () => {
    expect(slotChoices(WALLETS, "b2", false).map((w) => w.id)).toEqual([
      "a1",
      "b2",
    ]);
    expect(slotChoices(WALLETS, null, false).map((w) => w.id)).toEqual(["a1"]);
  });
});

describe("saveWorkflowWallet", () => {
  it("PUTs both wallets and the code to the workflow, with any signed challenge", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            workflowId: "wf 1",
            walletId: "b2",
            fallbackWalletId: null,
            changed: true,
          }),
          { status: 200 }
        )
    );
    vi.stubGlobal("fetch", fetchMock);
    stepUp.runWalletStepUp.mockImplementation(
      (send: (extra: object) => Promise<Response>) =>
        send({ signature: "0xsig" })
    );
    const result = await saveWorkflowWallet("wf 1", {
      walletId: "b2",
      fallbackWalletId: null,
      code: "123456",
    });
    expect(result).toMatchObject({ ok: true, data: { changed: true } });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe("/api/workflows/wf%201/wallet");
    expect(init.method).toBe("PUT");
    expect(JSON.parse(String(init.body))).toEqual({
      walletId: "b2",
      fallbackWalletId: null,
      code: "123456",
      signature: "0xsig",
    });
  });

  it("reports no answer when the request cannot be sent", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("Failed to fetch");
      })
    );
    stepUp.runWalletStepUp.mockImplementation(
      (send: (extra: object) => Promise<Response>) => send({})
    );
    const result = await saveWorkflowWallet("wf1", {
      walletId: "b2",
      fallbackWalletId: null,
      code: "123456",
    });
    expect(result).toMatchObject({ ok: false, error: { noAnswer: true } });
  });
});
