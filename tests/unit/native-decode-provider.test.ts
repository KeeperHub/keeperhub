import { FetchRequest, isError, JsonRpcProvider, Network } from "ethers";
import { describe, expect, it } from "vitest";
import { createNativeDecodeProvider } from "@/lib/rpc/providers/native-decode-provider";

type Reply = { status?: number; body: Uint8Array | null };

function requestReturning(reply: () => Reply): FetchRequest {
  const request = new FetchRequest("http://rpc.test");
  request.getUrlFunc = async () => {
    const { status = 200, body } = reply();
    return { statusCode: status, statusMessage: "OK", headers: {}, body };
  };
  return request;
}

function echoIdRequest(result: unknown): FetchRequest {
  const request = new FetchRequest("http://rpc.test");
  request.getUrlFunc = async (req) => {
    const payload = JSON.parse(new TextDecoder().decode(req.body ?? undefined));
    const body = new TextEncoder().encode(
      JSON.stringify({ jsonrpc: "2.0", id: payload.id, result })
    );
    return { statusCode: 200, statusMessage: "OK", headers: {}, body };
  };
  return request;
}

const network = Network.from(1);
const options = { staticNetwork: true, batchMaxCount: 1, cacheTimeout: -1 };

const logs = Array.from({ length: 50 }, (_, index) => ({
  address: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
  topics: [
    "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef",
    `0x${"0".repeat(24)}${"1".repeat(40)}`,
    `0x${"0".repeat(24)}${"2".repeat(40)}`,
  ],
  data: `0x${index.toString(16).padStart(64, "0")}`,
  blockNumber: "0x10",
  blockHash: `0x${"a".repeat(64)}`,
  transactionHash: `0x${index.toString(16).padStart(64, "b")}`,
  transactionIndex: "0x0",
  logIndex: `0x${index.toString(16)}`,
  removed: false,
}));

describe("NativeDecodeJsonRpcProvider", () => {
  it("returns the same logs as the stock ethers provider", async () => {
    const filter = { fromBlock: 1, toBlock: 20 };
    const stock = new JsonRpcProvider(echoIdRequest(logs), network, options);
    const native = createNativeDecodeProvider(
      echoIdRequest(logs),
      network,
      options
    );

    const [expected, actual] = await Promise.all([
      stock.getLogs(filter),
      native.getLogs(filter),
    ]);

    expect(actual.map((log) => log.toJSON())).toEqual(
      expected.map((log) => log.toJSON())
    );
    stock.destroy();
    native.destroy();
  });

  it("decodes multi-byte UTF-8 in a response", async () => {
    const native = createNativeDecodeProvider(
      echoIdRequest("caf\u00e9 \u2713 \u{1f600}"),
      network,
      options
    );
    await expect(native.send("web3_clientVersion", [])).resolves.toBe(
      "caf\u00e9 \u2713 \u{1f600}"
    );
    native.destroy();
  });

  it("surfaces a JSON-RPC error reply as an ethers error", async () => {
    const request = requestReturning(() => ({
      body: new TextEncoder().encode(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          error: {
            code: -32_005,
            message: "query returned more than 10000 results",
          },
        })
      ),
    }));
    const native = createNativeDecodeProvider(request, network, options);
    await expect(native.send("eth_getLogs", [{}])).rejects.toThrow(
      "query returned more than 10000 results"
    );
    native.destroy();
  });

  it("fails with UNSUPPORTED_OPERATION on a body that is not JSON", async () => {
    const native = createNativeDecodeProvider(
      requestReturning(() => ({ body: new TextEncoder().encode("<html>") })),
      network,
      options
    );
    const error = await native
      ._send({ method: "eth_chainId", params: [], id: 1, jsonrpc: "2.0" })
      .catch((caught: unknown) => caught);
    expect(isError(error, "UNSUPPORTED_OPERATION")).toBe(true);
    expect((error as Error).message).toContain(
      "response body is not valid JSON"
    );
    native.destroy();
  });

  it("fails with UNSUPPORTED_OPERATION on a body that is not UTF-8", async () => {
    const native = createNativeDecodeProvider(
      requestReturning(() => ({
        body: new Uint8Array([0x7b, 0xff, 0xfe, 0x7d]),
      })),
      network,
      options
    );
    const error = await native
      ._send({ method: "eth_chainId", params: [], id: 1, jsonrpc: "2.0" })
      .catch((caught: unknown) => caught);
    expect(isError(error, "UNSUPPORTED_OPERATION")).toBe(true);
    expect((error as Error).message).toContain(
      "response body is not valid UTF-8 data"
    );
    native.destroy();
  });

  it("keeps rejecting a non-2xx response before decoding", async () => {
    const native = createNativeDecodeProvider(
      requestReturning(() => ({
        status: 503,
        body: new TextEncoder().encode("down"),
      })),
      network,
      options
    );
    const error = await native
      ._send({ method: "eth_chainId", params: [], id: 1, jsonrpc: "2.0" })
      .catch((caught: unknown) => caught);
    expect(isError(error, "SERVER_ERROR")).toBe(true);
    native.destroy();
  });
});
