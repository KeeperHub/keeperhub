// Records the builder attribution fixture from the seed's public mainnet RPC (read-only, no keys).
// Re-record when builders' on-chain behaviour changes: pnpm tsx scripts/record-builder-coverage-fixture.ts

import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { PUBLIC_RPCS } from "@/lib/rpc/rpc-config";
import { COVERAGE_WINDOW_BLOCKS } from "@/lib/web3/bundles/builder-coverage";

const OUT_FILE = resolve(
  __dirname,
  "../tests/fixtures/builder-coverage-mainnet.json"
);
// Twice the job's stride: 300 blocks of the same one-day window, half the reads on a public endpoint.
const STRIDE = 24;
// One read at a time with a pause, kept well under the endpoint's limits.
const PAUSE_MS = 250;

type RpcBlock = { number: string; miner: string; extraData: string };

async function call<T>(method: string, params: unknown[]): Promise<T> {
  const response = await fetch(PUBLIC_RPCS.ETH_MAINNET, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const body = (await response.json()) as { result?: T; error?: unknown };
  if (body.error !== undefined || body.result === undefined) {
    throw new Error(`${method} failed: ${JSON.stringify(body.error)}`);
  }
  return body.result;
}

async function main(): Promise<void> {
  const finalized = await call<RpcBlock>("eth_getBlockByNumber", [
    "finalized",
    false,
  ]);
  const to = Number.parseInt(finalized.number, 16);
  const blocks: [miner: string, extraData: string][] = [];
  for (let n = to; n > to - COVERAGE_WINDOW_BLOCKS; n -= STRIDE) {
    const block = await call<RpcBlock>("eth_getBlockByNumber", [
      `0x${n.toString(16)}`,
      false,
    ]);
    blocks.push([block.miner.toLowerCase(), block.extraData]);
    await new Promise((done) => setTimeout(done, PAUSE_MS));
  }
  // One block per line, so a re-recording diffs line by line.
  const header = {
    recordedAt: new Date().toISOString(),
    chainId: 1,
    toBlock: to,
    stride: STRIDE,
  };
  const lines = Object.entries(header).map(
    ([key, value]) => `  ${JSON.stringify(key)}: ${JSON.stringify(value)},`
  );
  const rows = blocks.map(
    (block) => `    [${block.map((value) => JSON.stringify(value)).join(", ")}]`
  );
  writeFileSync(
    OUT_FILE,
    `{\n${lines.join("\n")}\n  "blocks": [\n${rows.join(",\n")}\n  ]\n}\n`
  );
  process.stdout.write(`Wrote ${blocks.length} blocks to ${OUT_FILE}\n`);
}

main().catch((error: unknown) => {
  process.stderr.write(`${String(error)}\n`);
  process.exit(1);
});
