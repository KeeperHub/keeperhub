import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import {
  hasIrreversibleEffect,
  isMutatingActionType,
} from "@/lib/mcp/action-type";
import { hasWalletStep, walletStepReason } from "@/lib/mcp/wallet-steps";
import { LEGACY_ACTION_MAPPINGS } from "@/plugins/legacy-mappings";
import { getAllActions } from "@/plugins/registry";

const node = (actionType: string) => ({ data: { config: { actionType } } });

// What a step's source holds when it signs or sends from the wallet.
const SIGNS_RE =
  /initializeWalletSigner|withNonceSession|initializeSolanaWallet|solanaSigner|signTempoTx|signPayment|signTypedData/;

function stepSource(integration: string, file: string): string {
  const base = join(process.cwd(), "plugins", integration, "steps", file);
  return [`${base}.ts`, `${base}-core.ts`]
    .filter((path) => existsSync(path))
    .map((path) => readFileSync(path, "utf8"))
    .join("\n");
}

describe("hasWalletStep", () => {
  it("knows every plugin action that signs from the wallet", () => {
    const signing = getAllActions().filter((action) =>
      SIGNS_RE.test(stepSource(action.integration, action.stepImportPath))
    );
    expect(signing.length).toBeGreaterThan(10);
    expect(
      signing.map((a) => a.id).filter((id) => !hasWalletStep([node(id)]))
    ).toEqual([]);
  });

  it("names the step that has to go", () => {
    const nodes = [
      node("web3/read-contract"),
      { data: { label: "Pay out", config: { actionType: "Transfer Funds" } } },
    ];
    expect(walletStepReason(nodes)).toContain('The step "Pay out" sends');
    expect(walletStepReason([node("Transfer Funds")])).toMatch(/^A step sends/);
  });

  it("judges an old step name as the step it runs", () => {
    for (const [old, current] of Object.entries(LEGACY_ACTION_MAPPINGS)) {
      expect([old, hasWalletStep([node(old)])]).toEqual([
        old,
        hasWalletStep([node(current)]),
      ]);
    }
    expect(hasWalletStep([node("Transfer Funds")])).toBe(true);
    expect(hasWalletStep([node("Write Contract")])).toBe(true);
  });

  it("knows a protocol's write actions from its reads", () => {
    expect(hasWalletStep([node("uniswap/swap-exact-input")])).toBe(true);
    expect(hasWalletStep([node("sky/approve-usds")])).toBe(true);
    expect(hasWalletStep([node("aave-v3/get-user-account-data")])).toBe(false);
  });

  it("counts a signature as a wallet step but not as a chain write", () => {
    for (const id of ["web3/sign-typed-data", "agent-gateway/sign-payment"]) {
      expect([id, hasWalletStep([node(id)])]).toEqual([id, true]);
      expect([id, isMutatingActionType(id)]).toEqual([id, false]);
      expect([id, hasIrreversibleEffect(id)]).toEqual([id, true]);
    }
  });

  it("finds one wallet step among others", () => {
    expect(
      hasWalletStep([node("web3/read-contract"), node("web3/transfer-funds")])
    ).toBe(true);
  });

  it.each([
    ["reads", [node("web3/read-contract"), node("web3/check-balance")]],
    ["messages", [node("discord/send-message")]],
    ["odd input", [null, 1, {}, { data: null }]],
    ["no nodes", undefined],
  ])("leaves %s alone", (_name, nodes) => {
    expect(hasWalletStep(nodes)).toBe(false);
  });
});
