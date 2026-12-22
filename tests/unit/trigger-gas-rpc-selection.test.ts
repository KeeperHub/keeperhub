import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { mockEvm } = vi.hoisted(() => ({ mockEvm: vi.fn() }));
vi.mock("@/lib/rpc/engine", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/rpc/engine")>()),
  rpc: { evm: (...args: unknown[]) => mockEvm(...args) },
}));

import { RPC_SELECTION_CONFIG_KEY } from "@/lib/rpc/engine/scope";
import { RpcScopeKind, RpcSelectionMode } from "@/lib/rpc/engine/types";
import { fetchTriggerTransactionGas } from "@/lib/workflow/nodes/trigger-gas/step";

describe("trigger transaction gas", () => {
  beforeEach(() => {
    mockEvm.mockReset();
    mockEvm.mockResolvedValue({
      manager: {
        executeWithFailover: (fn: (provider: unknown) => unknown) =>
          fn({
            getTransactionReceipt: () => Promise.resolve({ fee: BigInt(42) }),
          }),
      },
    });
  });

  it("reads through the trigger's own RPC selection", async () => {
    const gas = await fetchTriggerTransactionGas("0xabc", "1", {
      _context: { organizationId: "org_1" },
      [RPC_SELECTION_CONFIG_KEY]: "platform",
    });
    expect(gas).toBe("42");
    expect(mockEvm.mock.calls[0]?.[0]).toMatchObject({
      kind: RpcScopeKind.ORG,
      organizationId: "org_1",
      selection: { mode: RpcSelectionMode.PLATFORM },
    });
  });
});
