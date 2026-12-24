import { ethers } from "ethers";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { createRpcProviderManager } from "@/lib/rpc/providers";

const RESOLVER = "0x1111111111111111111111111111111111111111";
const OWNER = "0x2222222222222222222222222222222222222222";
const LOOKUP_URL = "http://127.0.0.1:9/lookup/{sender}/{data}";

const coder = ethers.AbiCoder.defaultAbiCoder();
const errors = new ethers.Interface([
  "error OffchainLookup(address sender, string[] urls, bytes callData, bytes4 callbackFunction, bytes extraData)",
]);
const ADDR_CALL = ethers.id("addr(bytes32)").slice(0, 10);

const requested: string[] = [];
const rpcCalls: string[] = [];

const universal = new ethers.Interface([
  "function requireResolver(bytes) view returns ((bytes name, uint256 offset, bytes32 node, address resolver, bool extended))",
]);

/** ENS answers with our resolver; `addr` decides what that resolver replies. */
function answer(data: string, addr: () => unknown): unknown {
  const method = data.slice(0, 10);
  rpcCalls.push(method);
  if (method === universal.getFunction("requireResolver")?.selector) {
    return {
      result: universal.encodeFunctionResult("requireResolver", [
        ["0x", 0, ethers.ZeroHash, RESOLVER, false],
      ]),
    };
  }
  return addr();
}

function providerAnswering(addr: () => unknown): ethers.JsonRpcProvider {
  const provider = createRpcProviderManager({
    primaryRpcUrl: "https://rpc.example.com",
    chainName: "Ethereum",
    chainId: 1,
  }).getProvider();
  vi.spyOn(provider, "_send").mockImplementation((payload) => {
    const requests = Array.isArray(payload) ? payload : [payload];
    return Promise.resolve(
      requests.map(({ id, params }) => {
        const [tx] = params as [{ data: string }];
        return { id, ...(answer(tx.data, addr) as { result: string }) };
      })
    );
  });
  return provider;
}

describe("RPC provider and off-chain lookups", () => {
  beforeEach(() => {
    requested.length = 0;
    rpcCalls.length = 0;
    ethers.FetchRequest.registerGetUrl((request) => {
      requested.push(request.url);
      return Promise.reject(new Error("no network in this test"));
    });
  });

  it("never requests the URLs a resolver names", async () => {
    const lookup = errors.encodeErrorResult("OffchainLookup", [
      RESOLVER,
      [LOOKUP_URL],
      "0x1234",
      "0x12345678",
      "0x",
    ]);
    const provider = providerAnswering(() => ({
      error: { code: 3, message: "execution reverted", data: lookup },
    }));

    await provider.resolveName("stranger.eth").catch(() => null);

    expect(rpcCalls).toContain(ADDR_CALL);
    expect(requested).toEqual([]);
  });

  it("still resolves an ordinary name", async () => {
    const provider = providerAnswering(() => ({
      result: coder.encode(["address"], [OWNER]),
    }));

    expect(await provider.resolveName("plain.eth")).toBe(OWNER);
  });
});
