import { afterEach, describe, expect, it, vi } from "vitest";

const stepUp = vi.hoisted(() => ({ runWalletStepUp: vi.fn() }));
vi.mock("@/lib/wallet/step-up-client", () => stepUp);

import { confirmWalletRequest } from "@/lib/wallet/wallet-api";

const FACTORS = { walletEmailCode: "123456", code: "654321" };

afterEach(() => {
  stepUp.runWalletStepUp.mockReset();
  vi.unstubAllGlobals();
});

function failWith(error: unknown): void {
  stepUp.runWalletStepUp.mockRejectedValue(error);
}

describe("confirmWalletRequest failures", () => {
  it("says the user cancelled when the wallet rejects with 4001", async () => {
    failWith(Object.assign(new Error("whatever"), { code: 4001 }));
    const result = await confirmWalletRequest("org", "req", FACTORS);
    expect(result).toMatchObject({
      ok: false,
      error: { message: "You cancelled the signature." },
    });
  });

  it("says the user cancelled on a wallet's denied message", async () => {
    failWith(new Error("MetaMask: User denied message signature."));
    const result = await confirmWalletRequest("org", "req", FACTORS);
    expect(result).toMatchObject({
      error: { message: "You cancelled the signature." },
    });
  });

  it("does not read a signer TypeError as no answer from the server", async () => {
    failWith(new TypeError("provider.request is not a function"));
    const result = await confirmWalletRequest("org", "req", FACTORS);
    expect(result.ok).toBe(false);
    expect(result).toMatchObject({
      error: {
        message:
          "Your wallet could not sign. Check it is connected and try again.",
        detail: "provider.request is not a function",
      },
    });
    if (!result.ok) {
      expect(result.error.noAnswer).toBeUndefined();
    }
  });

  it("reports no answer when the request itself cannot be sent", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("Failed to fetch");
      })
    );
    stepUp.runWalletStepUp.mockImplementation(
      (send: (extra: object) => Promise<Response>) => send({})
    );
    const result = await confirmWalletRequest("org", "req", FACTORS);
    expect(result).toMatchObject({
      error: { message: expect.stringContaining("No answer"), noAnswer: true },
    });
  });
});
