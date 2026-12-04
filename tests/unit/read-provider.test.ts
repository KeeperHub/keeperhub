import { beforeEach, describe, expect, it, vi } from "vitest";

const { evm } = vi.hoisted(() => ({ evm: vi.fn() }));
vi.mock("@/lib/rpc/engine", () => ({ rpc: { evm } }));

import { orgScope } from "@/lib/rpc/engine/scope";
import type { RpcProviderManager } from "@/lib/rpc/providers";
import { readRpcFor } from "@/lib/rpc/read-provider";

function manager(relay: boolean): RpcProviderManager {
  return {
    hasPrivateRelayPrimary: () => relay,
  } as unknown as RpcProviderManager;
}

const scope = orgScope("org_1");

beforeEach(() => {
  evm.mockReset();
});

describe("readRpcFor", () => {
  it("reads through the send's own manager on a normal send", async () => {
    const send = manager(false);
    expect(await readRpcFor(send, { chainId: 1, scope })).toBe(send);
    expect(evm).not.toHaveBeenCalled();
  });

  it("reads through the chain's regular RPC when the send uses the relay", async () => {
    const publicRpc = manager(false);
    evm.mockResolvedValue({ manager: publicRpc });

    expect(await readRpcFor(manager(true), { chainId: 1, scope })).toBe(
      publicRpc
    );
    // No relay asked for: the step's scope on its regular route.
    expect(evm).toHaveBeenCalledWith(scope, 1);
  });
});
