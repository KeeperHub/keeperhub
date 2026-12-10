import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { platformRecordFromChainRow } from "@/lib/rpc/engine/sources/platform-source";

const ROW = {
  chainId: 1,
  name: "Ethereum Mainnet",
  chainType: "evm",
  isEnabled: true,
  defaultPrimaryRpc: "https://primary.example.com/key",
  defaultFallbackRpc: "https://fallback.example.com/key",
  defaultPrimaryWss: null,
  defaultFallbackWss: null,
  usePrivateMempoolRpc: true,
  defaultPrivateRpcUrl: "https://relay.example.com",
};

describe("platform broadcast endpoints", () => {
  it("cleans the stored list again at run time", () => {
    const record = platformRecordFromChainRow({
      ...ROW,
      broadcastRpcUrls: [
        "https://extra.example.com/rpc",
        "https://extra.example.com/rpc/",
        "https://primary.example.com/key",
        "https://relay.example.com",
        "http://plain.example.com",
        "not a url",
      ],
    });
    expect(record.endpoints.broadcast?.map((entry) => entry.reveal())).toEqual([
      "https://extra.example.com/rpc",
    ]);
  });

  it("has none when the chain stores none", () => {
    const record = platformRecordFromChainRow({
      ...ROW,
      broadcastRpcUrls: [],
    });
    expect(record.endpoints.broadcast).toEqual([]);
  });
});
