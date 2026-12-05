import { afterEach, describe, expect, it, vi } from "vitest";

import { testBlockscout } from "@/plugins/blockscout/test";
import { testElizaOS } from "@/plugins/elizaos/test";
import { testEvmChain } from "@/plugins/evm-chain/test";

const cases = [
  {
    name: "blockscout",
    run: () => testBlockscout({ BLOCKSCOUT_API_URL: "https://example.com" }),
  },
  {
    name: "elizaos",
    run: () => testElizaOS({ ELIZAOS_ENDPOINT_URL: "https://example.com" }),
  },
  {
    name: "evm-chain",
    run: () => testEvmChain({ EVM_CHAIN_RPC_URL: "https://example.com" }),
  },
];

describe("plugin connection tests do not follow redirects", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  for (const { name, run } of cases) {
    it(`${name} fails closed on a 3xx response`, async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValue(Response.redirect("http://169.254.169.254/", 302));
      vi.stubGlobal("fetch", fetchMock);

      const result = await run();

      expect(result.success).toBe(false);
      expect(result.error).toContain("redirected");
      const init = fetchMock.mock.calls[0][1] as RequestInit;
      expect(init.redirect).toBe("manual");
      expect(init.signal).toBeInstanceOf(AbortSignal);
    });
  }
});
