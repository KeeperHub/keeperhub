import { PublicKey } from "@solana/web3.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const { route, evm, solana, safeFetch } = vi.hoisted(() => ({
  route: vi.fn(),
  evm: vi.fn(),
  solana: vi.fn(),
  safeFetch: vi.fn(),
}));
vi.mock("@/lib/rpc/engine", async (original) => ({
  ...(await original<typeof import("@/lib/rpc/engine")>()),
  rpc: { route, evm, solana },
}));
vi.mock("@/lib/safe-fetch", () => ({ safeFetch }));

import { openEvm, openSolana } from "@/lib/org/open-network";
import { SOLANA_GENESIS_HASHES } from "@/lib/rpc/solana-chains";

const PRIMARY = "https://primary.test/";
const FALLBACK = "https://fallback.test/";
const FANTOM = 250;
const SOLANA = 101;
const OWNER = `0x${"a1".repeat(20)}`;
const SOLANA_OWNER = new PublicKey(
  "So11111111111111111111111111111111111111112"
);
// KeeperHub's own connections, never the organization's.
const OWN = expect.objectContaining({
  kind: "platform",
  purpose: "organization-delete",
});
const DOWN = new Error("down");

/** What a connection answers, in order; the last answer repeats. */
type Connection = { identity: unknown[]; balance: unknown[] };

describe("opening a switched-off network", () => {
  let network: Record<string, Connection>;
  let asked: string[];

  const urls = (fallback = true) => ({
    chain: { name: "Off" },
    primary: { url: { reveal: () => PRIMARY } },
    ...(fallback ? { fallback: { url: { reveal: () => FALLBACK } } } : {}),
  });

  beforeEach(() => {
    asked = [];
    route.mockReset().mockResolvedValue(urls());
    evm.mockReset();
    solana.mockReset();
    // The managers and their failover are the real ones.
    safeFetch.mockReset().mockImplementation(async (url, { body }) => {
      const { id, method } = JSON.parse(
        typeof body === "string" ? body : new TextDecoder().decode(body)
      );
      const isBalance = /getBalance/i.test(method);
      const host = String(url).includes("primary") ? "primary" : "fallback";
      asked.push(`${host} ${isBalance ? "balance" : "identity"}`);
      const answers = network[host][isBalance ? "balance" : "identity"];
      const answer = answers.length > 1 ? answers.shift() : answers[0];
      if (answer instanceof Error) {
        throw answer;
      }
      const result =
        isBalance && method === "getBalance"
          ? { context: { slot: 1 }, value: answer }
          : answer;
      return Response.json({ jsonrpc: "2.0", id, result });
    });
  });

  const families = [
    {
      family: "EVM",
      right: "0xfa",
      wrong: "0x1",
      five: "0x5",
      zero: "0x0",
      read: async () => {
        const { manager } = await openEvm({
          chainId: FANTOM,
          switchedOff: true,
        });
        return Number(
          await manager.executeWithFailover((one) => one.getBalance(OWNER))
        );
      },
    },
    {
      family: "Solana",
      right: SOLANA_GENESIS_HASHES[SOLANA],
      wrong: "another",
      five: 5,
      zero: 0,
      read: async () => {
        const { manager } = await openSolana({
          chainId: SOLANA,
          switchedOff: true,
        });
        return await manager.executeWithFailover((one) =>
          one.getBalance(SOLANA_OWNER)
        );
      },
    },
  ];

  describe.each(families)("$family", ({ right, wrong, five, zero, read }) => {
    const good = (): Connection => ({ identity: [right], balance: [five] });

    it("reads through the saved connections", async () => {
      network = { primary: good(), fallback: good() };
      expect(await read()).toBe(5);
      expect(route).toHaveBeenCalledWith(OWN, expect.any(Number), {
        includeSwitchedOff: true,
      });
    });

    it.each([
      ["serves another network", [wrong]],
      ["fails the check once, and serves another", [DOWN, wrong]],
    ])("never reads a primary that %s", async (_, identity) => {
      network = { primary: { identity, balance: [zero] }, fallback: good() };
      expect(await read()).toBe(5);
      // Also when the good one fails later: unreadable, not empty.
      network = {
        primary: { identity: [...identity], balance: [zero] },
        fallback: { identity: [right], balance: [DOWN] },
      };
      await expect(read()).rejects.toThrow();
      expect(asked).not.toContain("primary balance");
    });

    it("asks the primary again after an earlier failover", async () => {
      network = {
        primary: { identity: [right], balance: [DOWN] },
        fallback: good(),
      };
      expect(await read()).toBe(5);
      network = {
        primary: { identity: [wrong], balance: [zero] },
        fallback: { identity: [right], balance: [DOWN] },
      };
      asked = [];
      await expect(read()).rejects.toThrow();
      expect(asked).toContain("primary identity");
      expect(asked).not.toContain("primary balance");
    });

    it("never fails over to a second one that serves another", async () => {
      network = {
        primary: { identity: [right], balance: [DOWN] },
        fallback: { identity: [wrong], balance: [zero] },
      };
      await expect(read()).rejects.toThrow();
      expect(asked).not.toContain("fallback balance");
    });

    it.each([
      ["is dead", DOWN],
      ["serves another network", wrong],
    ])("cannot be opened when every connection %s", async (_, identity) => {
      const bad = { identity: [identity], balance: [zero] };
      network = { primary: bad, fallback: bad };
      await expect(read()).rejects.toThrow("No saved connection");
      expect(asked.filter((one) => one.endsWith("balance"))).toEqual([]);
    });

    it("works with one saved connection", async () => {
      route.mockResolvedValue(urls(false));
      network = { primary: good() };
      expect(await read()).toBe(5);
    });
  });

  it.each([
    ["answers", "0xfa", false],
    ["serves another network", "0x1", false],
    ["does not answer", DOWN, true],
  ])(
    "says whether a connection is silent: it %s",
    async (_, identity, silent) => {
      network = {
        primary: { identity: ["0xfa"], balance: [] },
        fallback: { identity: [identity], balance: [] },
      };
      const opened = await openEvm({ chainId: FANTOM, switchedOff: true });
      expect(opened.silent).toBe(silent);
    }
  );

  it("uses the shared client for a network that is on", async () => {
    evm.mockResolvedValue({ manager: "evm" });
    solana.mockResolvedValue({ manager: "solana" });
    expect(await openEvm({ chainId: 1, switchedOff: false })).toEqual({
      manager: "evm",
      silent: false,
    });
    expect(await openSolana({ chainId: SOLANA, switchedOff: false })).toEqual({
      manager: "solana",
      silent: false,
    });
    expect(evm).toHaveBeenCalledWith(OWN, 1);
    expect(solana).toHaveBeenCalledWith(OWN, SOLANA);
    expect(route).not.toHaveBeenCalled();
  });
});
