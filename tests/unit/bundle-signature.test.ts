import { ethers } from "ethers";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { hkdfSync } from "node:crypto";
import {
  deriveSearcherKey,
  findOrgSearcherWallet,
  getOrgSearcherWallet,
  ORG_CACHE_MAX,
  SearcherKeyError,
} from "@/lib/web3/bundles/searcher-key";
import { searcherKeyState } from "@/lib/web3/bundles/searcher-key-state";
import { flashbotsSignature } from "@/lib/web3/bundles/signature";

const KEY = `0x${"11".repeat(32)}`;
// Derived, not written out: the key's address is an EOA, not a contract.
const ADDRESS = new ethers.Wallet(KEY).address;
const BODY =
  '{"jsonrpc":"2.0","id":1,"method":"eth_sendBundle","params":[{"txs":["0x02f8"],"blockNumber":"0x10","revertingTxHashes":[]}]}';

describe("flashbotsSignature", () => {
  it("gives a known header for a fixed key and body", async () => {
    const header = await flashbotsSignature(new ethers.Wallet(KEY), BODY);
    expect(header).toBe(
      `${ADDRESS}:0xf0f7ad367cf51cab63cb67ca5685ec8ff9160d29d99064b99123568b78002fb643ed497cd8d4cad85061d04f44dcb83a93f848f3749d8c2814dfdf2f777b50c91b`
    );
  });

  it("signs the keccak hex of the exact body, recoverable to the searcher", async () => {
    const header = await flashbotsSignature(new ethers.Wallet(KEY), BODY);
    const [address, signature] = header.split(":");
    expect(ethers.verifyMessage(ethers.id(BODY), signature)).toBe(address);
    // One changed byte no longer recovers to the searcher.
    expect(ethers.verifyMessage(ethers.id(`${BODY} `), signature)).not.toBe(
      address
    );
  });
});

describe("getOrgSearcherWallet", () => {
  const MASTER = "11".repeat(32);

  it("derives one key per organization by HKDF-SHA256 (known vector), never the master", () => {
    const okm = hkdfSync(
      "sha256",
      Buffer.from(MASTER, "hex"),
      Buffer.alloc(0),
      Buffer.from("keeperhub-bundle-searcher:v1:org-a", "utf8"),
      48
    );
    const order = BigInt(
      "0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141"
    );
    const expected =
      (BigInt(`0x${Buffer.from(okm).toString("hex")}`) % (order - BigInt(1))) +
      BigInt(1);
    expect(deriveSearcherKey(MASTER, "org-a")).toBe(
      `0x${expected.toString(16).padStart(64, "0")}`
    );
    // Pinned, so a change of salt, info or reduction is caught.
    expect(deriveSearcherKey(MASTER, "org-a")).toBe(
      "0x13bf2e32b8bfeaaebc34362003227d9844ee7d7f5935709d106093d821863f85"
    );
    const a = getOrgSearcherWallet("org-a", KEY);
    expect(a.privateKey).toBe(deriveSearcherKey(MASTER, "org-a"));
    expect(a.address).not.toBe(ADDRESS);
    expect(getOrgSearcherWallet("org-b", KEY).address).not.toBe(a.address);
    // The same organization always gets the same key, with or without 0x.
    expect(getOrgSearcherWallet("org-a", MASTER).address).toBe(a.address);
  });

  it("keeps every derived key in [1, n - 1] (reduction edge)", () => {
    for (let i = 0; i < 200; i++) {
      const key = BigInt(deriveSearcherKey(MASTER, `org-${i}`));
      expect(key > BigInt(0)).toBe(true);
      expect(
        key <
          BigInt(
            "0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141"
          )
      ).toBe(true);
    }
  });

  it.each([
    [undefined, "missing"],
    ["", "missing"],
    ["  ", "missing"],
    ["0x1234", "invalid"],
    [`0x${"zz".repeat(32)}`, "invalid"],
    [`0x${"00".repeat(32)}`, "invalid"],
    [`0x${"ff".repeat(32)}`, "invalid"],
  ])("refuses %s (%s) without echoing it", (raw, reason) => {
    let caught: unknown;
    try {
      getOrgSearcherWallet("org-a", raw);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SearcherKeyError);
    expect((caught as SearcherKeyError).reason).toBe(reason);
    const message = (caught as Error).message;
    expect(message).toContain("BUNDLE_SEARCHER_PRIVATE_KEY");
    if (raw?.trim()) {
      expect(message).not.toContain(raw);
    }
    expect(searcherKeyState(raw)).toBe(reason);
  });

  it("keeps the 1000 most recently used organizations, dropping the least recent", () => {
    expect(ORG_CACHE_MAX).toBe(1000);
    // Another master starts an empty cache.
    const master = `0x${"22".repeat(32)}`;
    const first = getOrgSearcherWallet("org-0", master);
    const second = getOrgSearcherWallet("org-1", master);
    for (let i = 2; i < ORG_CACHE_MAX; i++) {
      getOrgSearcherWallet(`org-${i}`, master);
    }
    // Full: using org-0 again makes org-1 the least recent, so the next new one drops it.
    expect(getOrgSearcherWallet("org-0", master)).toBe(first);
    const newest = getOrgSearcherWallet("org-new", master);
    expect(getOrgSearcherWallet("org-0", master)).toBe(first);
    expect(getOrgSearcherWallet("org-new", master)).toBe(newest);
    expect(getOrgSearcherWallet(`org-${ORG_CACHE_MAX - 1}`, master)).toBe(
      getOrgSearcherWallet(`org-${ORG_CACHE_MAX - 1}`, master)
    );
    const again = getOrgSearcherWallet("org-1", master);
    expect(again).not.toBe(second);
    expect(again.address).toBe(second.address);
  });

  it("reads BUNDLE_SEARCHER_PRIVATE_KEY by default", () => {
    vi.stubEnv("BUNDLE_SEARCHER_PRIVATE_KEY", KEY);
    expect(getOrgSearcherWallet("org-a").address).toBe(
      getOrgSearcherWallet("org-a", KEY).address
    );
    expect(searcherKeyState()).toBe("ok");
    vi.unstubAllEnvs();
  });
});

describe("findOrgSearcherWallet", () => {
  it("is the organization's wallet when the key is set", () => {
    expect(findOrgSearcherWallet("org-a", KEY)?.address).toBe(
      getOrgSearcherWallet("org-a", KEY).address
    );
  });

  it.each([undefined, "", "0x1234"])(
    "is undefined, never a throw, for a missing or malformed key (%j)",
    (raw) => {
      expect(findOrgSearcherWallet("org-a", raw)).toBeUndefined();
    }
  );
});
