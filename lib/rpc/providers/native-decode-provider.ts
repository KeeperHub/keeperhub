import { ethers } from "ethers";

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

type ProviderArgs = ConstructorParameters<typeof ethers.JsonRpcProvider>;

// ethers' own body decoder holds a JS array entry per response byte, so a large eth_getLogs reply exhausts the heap.
function defineNativeDecodeProvider(): typeof ethers.JsonRpcProvider {
  return class NativeDecodeJsonRpcProvider extends ethers.JsonRpcProvider {
    override async _send(
      payload: ethers.JsonRpcPayload | ethers.JsonRpcPayload[]
    ): Promise<ethers.JsonRpcResult[]> {
      const request = this._getConnection();
      request.body = JSON.stringify(payload);
      request.setHeader("content-type", "application/json");
      const response = await request.send();
      response.assertOk();

      let text: string;
      try {
        text = response.body === null ? "" : utf8Decoder.decode(response.body);
      } catch {
        ethers.assert(
          false,
          "response body is not valid UTF-8 data",
          "UNSUPPORTED_OPERATION",
          { operation: "bodyText", info: { response } }
        );
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        ethers.assert(
          false,
          "response body is not valid JSON",
          "UNSUPPORTED_OPERATION",
          { operation: "bodyJson", info: { response } }
        );
      }

      return (
        Array.isArray(parsed) ? parsed : [parsed]
      ) as ethers.JsonRpcResult[];
    }
  };
}

let providerClass: typeof ethers.JsonRpcProvider | undefined;

// Defined on first use so loading this module does not read ethers.JsonRpcProvider.
export function createNativeDecodeProvider(
  ...args: ProviderArgs
): ethers.JsonRpcProvider {
  providerClass ??= defineNativeDecodeProvider();
  return new providerClass(...args);
}
