import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

vi.mock("@/lib/web3/wallet-helpers", () => ({
  initializeSolanaWallet: vi.fn(),
  initializeWalletSigner: vi.fn(),
  getOrganizationWalletAddress: vi.fn(),
}));
vi.mock("@/lib/web3/chain-adapter", () => ({ getChainAdapter: vi.fn() }));
vi.mock("@/lib/web3/resolve-org-context", () => ({
  resolveOrganizationContext: vi.fn().mockResolvedValue({
    success: true,
    organizationId: "org-1",
    userId: "u1",
  }),
}));
vi.mock("@/lib/rpc/engine", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/rpc/engine")>();
  const { PrivateRelayUnavailableError } = await import(
    "@/lib/rpc/providers/transport-error"
  );
  return {
    ...actual,
    rpc: {
      ...actual.rpc,
      // Stops the step at the RPC lookup, as a chain without a relay does.
      evm: vi
        .fn()
        .mockRejectedValue(new PrivateRelayUnavailableError("no relay")),
    },
  };
});

import { rpc } from "@/lib/rpc/engine";
import { transferFundsCore } from "@/plugins/web3/steps/transfer-funds-core";

describe("transferFundsCore - Send as", () => {
  beforeEach(() => {
    vi.mocked(rpc.evm).mockClear();
  });

  it("sendMode alone selects the relay, and a missing relay is a user error", async () => {
    const result = await transferFundsCore({
      network: "1",
      amount: "1.0",
      recipientAddress: "0x1111111111111111111111111111111111111111",
      sendMode: "private-relay",
      _context: { organizationId: "org-1" },
    });

    expect(vi.mocked(rpc.evm).mock.calls[0]?.[2]).toEqual({
      purpose: "write",
      privateMempool: { strict: true },
    });
    expect(result).toMatchObject({
      success: false,
      error: "no relay",
      errorClass: "user",
    });
  });

  it("asks for the relay only where there is one for an old non-boolean flag", async () => {
    await transferFundsCore({
      network: "1",
      amount: "1.0",
      recipientAddress: "0x1111111111111111111111111111111111111111",
      usePrivateMempool: "false" as unknown as boolean,
      _context: { organizationId: "org-1" },
    });
    expect(vi.mocked(rpc.evm).mock.calls[0]?.[2]).toEqual({
      purpose: "write",
      privateMempool: { strict: true },
    });
  });

  it("refuses an unknown sendMode as a user error before any RPC", async () => {
    const result = await transferFundsCore({
      network: "1",
      amount: "1.0",
      recipientAddress: "0x1111111111111111111111111111111111111111",
      sendMode: "PRIVATE-RELAY",
      _context: { organizationId: "org-1" },
    });
    expect(result).toMatchObject({ success: false, errorClass: "user" });
    expect(vi.mocked(rpc.evm)).not.toHaveBeenCalled();
  });
});
