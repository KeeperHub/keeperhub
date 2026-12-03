// The fixture recorder reads a public RPC through the SSRF-guarded fetch, each read cut off and its body capped,
// so one stalled request cannot hang the recording.
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const h = vi.hoisted(() => ({
  calls: [] as { url: string; init: RequestInit & { plugin?: string } }[],
  written: [] as string[],
  answer: (_body: { method: string; params: unknown[] }): Response =>
    new Response("{}"),
}));

vi.mock("@/lib/safe-fetch", () => ({
  safeFetch: (url: string, init: RequestInit & { plugin?: string }) => {
    h.calls.push({ url, init });
    return Promise.resolve(h.answer(JSON.parse(String(init.body))));
  },
}));
vi.mock("node:fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs")>()),
  writeFileSync: (_file: string, text: string) => {
    h.written.push(text);
  },
}));
// Two reads of the window, not 300.
vi.mock("@/lib/web3/bundles/builder-coverage", () => ({
  COVERAGE_WINDOW_BLOCKS: 48,
}));

const block = (number: number) => ({
  number: `0x${number.toString(16)}`,
  miner: "0xABC",
  extraData: "0x",
});

async function record(): Promise<void> {
  vi.resetModules();
  await import("@/scripts/record-builder-coverage-fixture");
  // main() runs on import and is not awaited there.
  await vi.waitFor(() => expect(h.written.length + exits.length).toBe(1), {
    timeout: 5000,
  });
}

const exits: unknown[] = [];

describe("record-builder-coverage-fixture", () => {
  afterEach(() => {
    h.calls = [];
    h.written = [];
    exits.length = 0;
    vi.restoreAllMocks();
  });

  it("reads through safeFetch with a timeout and no redirects", async () => {
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    h.answer = ({ params }) =>
      Response.json({
        jsonrpc: "2.0",
        id: 1,
        result: block(params[0] === "finalized" ? 100 : Number(params[0])),
      });
    await record();
    expect(h.calls).toHaveLength(3);
    for (const { init } of h.calls) {
      expect(init.signal).toBeInstanceOf(AbortSignal);
      expect(init.redirect).toBe("error");
    }
    expect(h.written[0]).toContain('"toBlock": 100');
  });

  it("fails on a body over the cap instead of reading it all", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.spyOn(process, "exit").mockImplementation((code) => {
      exits.push(code);
      return undefined as never;
    });
    h.answer = () => new Response("x".repeat(600 * 1024));
    await record();
    expect(exits).toEqual([1]);
    expect(h.written).toEqual([]);
  });
});
