import { describe, expect, it } from "vitest";
import { groupBlockWorkflows } from "../../block-dispatcher/api-client.js";
import type { FetchBlockWorkflowsResponse } from "../../lib/types.js";

type Network = FetchBlockWorkflowsResponse["networks"][number];

function network(overrides: Partial<Network> & { chainId: number }): Network {
  return {
    name: `Chain ${overrides.chainId}`,
    defaultPrimaryWss: "wss://primary.example.invalid",
    defaultFallbackWss: "wss://fallback.example.invalid",
    ...overrides,
  };
}

describe("groupBlockWorkflows networks", () => {
  it("lists every EVM network, with or without workflows", () => {
    const groups = groupBlockWorkflows({
      workflows: [],
      networks: {
        1: network({ chainId: 1, chainType: "evm" }),
        10: network({ chainId: 10, defaultFallbackWss: null }),
      },
    });

    expect(groups.networks).toEqual([
      {
        chainId: 1,
        name: "Chain 1",
        defaultPrimaryWss: "wss://primary.example.invalid",
        defaultFallbackWss: "wss://fallback.example.invalid",
      },
      {
        chainId: 10,
        name: "Chain 10",
        defaultPrimaryWss: "wss://primary.example.invalid",
        defaultFallbackWss: null,
      },
    ]);
  });

  it("leaves out Solana networks", () => {
    const groups = groupBlockWorkflows({
      workflows: [],
      networks: {
        1: network({ chainId: 1, chainType: "evm" }),
        101: network({ chainId: 101, chainType: "solana" }),
      },
    });

    expect(groups.networks.map((chain) => chain.chainId)).toEqual([1]);
  });
});
