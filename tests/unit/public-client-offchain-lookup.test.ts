import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { custom, encodeErrorResult, parseAbi } from "viem";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { onChainPublicClient } from "@/lib/web3/public-client";

const CONTRACT = "0x1111111111111111111111111111111111111111";
const lookup = encodeErrorResult({
  abi: parseAbi([
    "error OffchainLookup(address sender, string[] urls, bytes callData, bytes4 callbackFunction, bytes extraData)",
  ]),
  errorName: "OffchainLookup",
  args: [
    CONTRACT,
    ["http://127.0.0.1:9/{sender}/{data}"],
    "0x1234",
    "0x12345678",
    "0x",
  ],
});

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      return entry.name === "node_modules" ? [] : sources(path);
    }
    return /\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

describe("onChainPublicClient", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("never requests the address a reverting contract names", async () => {
    const fetchMock = vi.fn(() => Promise.reject(new Error("no network")));
    vi.stubGlobal("fetch", fetchMock);
    const request = vi.fn(() =>
      Promise.reject(
        Object.assign(new Error("execution reverted"), {
          code: 3,
          data: lookup,
        })
      )
    );
    const client = onChainPublicClient({
      transport: custom({ request }, { retryCount: 0 }),
    });

    await expect(
      client.call({ to: CONTRACT, data: "0x12345678" })
    ).rejects.toThrow();

    expect(request).toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("is the only place the server makes a viem client", () => {
    const makers = ["app", "lib", "plugins", "keeperhub-executor"]
      .flatMap(sources)
      .filter((path) =>
        readFileSync(path, "utf8").includes("createPublicClient(")
      );
    expect(makers.sort()).toEqual([
      "lib/web3/public-client.ts",
      // Writes code for people to run themselves.
      "lib/workflow/codegen/protocol-synthesiser.ts",
    ]);
  });
});
