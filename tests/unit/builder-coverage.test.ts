import { describe, expect, it } from "vitest";
import { ETH_MAINNET_BUILDERS } from "@/lib/rpc/rpc-config";
import {
  type AlertState,
  attributeBlock,
  BUILDER_TAGS,
  COVERAGE_STRIDE,
  COVERAGE_WINDOW_BLOCKS,
  decodeExtraData,
  nextAlertState,
  planSample,
  type RunCoverage,
  rejectSample,
  type SampleResult,
  sampleBlocks,
  scrubHosts,
  scrubRunError,
  summarizeBlocks,
  tagOnlyOverLimit,
} from "@/lib/web3/bundles/builder-coverage";
import fixture from "@/tests/fixtures/builder-coverage-mainnet.json";

const MAINNET = BUILDER_TAGS[1];
const FIXTURE_BLOCKS = fixture.blocks.map(([miner, extraData]) => ({
  miner,
  extraData,
}));
const TITAN = "0x4838b106fce9647bdf1e7877bf73ce8b0bad5f97";
const BUILDERNET = "0xdadb0d80178819f2319190d340ce9a924f783711";
const QUASAR = "0x396343362be2a4da1ce0c1c210945346fb82aa49";
const BEAVER = "0x95222290dd7278aa3ddd389cc1e1d165cc4bafe5";
const OTHER = "0x1111111111111111111111111111111111111111";

const hex = (text: string): string =>
  `0x${Buffer.from(text, "utf8").toString("hex")}`;

describe("decodeExtraData", () => {
  it("lowercases, turns non-printable bytes into one space each run", () => {
    // Quasar's tag sits between binary bytes.
    expect(
      decodeExtraData("0x0102ff5175617361720a0a2028717561736172290001")
    ).toBe("quasar (quasar)");
    expect(decodeExtraData(hex("Titan (titanbuilder.xyz)"))).toBe(
      "titan (titanbuilder.xyz)"
    );
  });

  it("decodes only the first 32 bytes", () => {
    expect(decodeExtraData(hex(`${"a".repeat(32)}titanbuilder`))).toBe(
      "a".repeat(32)
    );
  });

  it("reads malformed hex as no tag", () => {
    expect(decodeExtraData("0x123")).toBe("");
    expect(decodeExtraData("0xzz")).toBe("");
    expect(decodeExtraData("0x")).toBe("");
  });
});

describe("attributeBlock", () => {
  it("lets the fee recipient decide before the tag", () => {
    expect(
      attributeBlock(MAINNET, { miner: TITAN, extraData: hex("BuilderNet") })
    ).toMatchObject({ builder: "titan" });
    expect(
      attributeBlock(MAINNET, {
        miner: TITAN.toUpperCase().replace("0X", "0x"),
        extraData: "0x",
      })
    ).toMatchObject({ builder: "titan" });
  });

  it("counts a tag without the builder's address as tag-only", () => {
    expect(
      attributeBlock(MAINNET, {
        miner: OTHER,
        extraData: hex("Titan (titanbuilder.xyz)"),
      })
    ).toEqual({ tagOnly: "titan", tag: "titan (titanbuilder.xyz)" });
  });

  it("reads BuilderNet first, so a BuilderNet (Beaver) tag stays BuilderNet", () => {
    expect(
      attributeBlock(MAINNET, {
        miner: OTHER,
        extraData: hex("BuilderNet (Beaver)"),
      })
    ).toMatchObject({ tagOnly: "buildernet" });
    expect(
      attributeBlock(MAINNET, {
        miner: BUILDERNET,
        extraData: hex("BuilderNet"),
      })
    ).toMatchObject({ builder: "buildernet" });
  });

  it("counts beaverbuild's fee recipient and tag for BuilderNet", () => {
    expect(
      attributeBlock(MAINNET, {
        miner: BEAVER,
        extraData: hex("beaverbuild.org"),
      })
    ).toMatchObject({ builder: "buildernet" });
    expect(
      attributeBlock(MAINNET, {
        miner: OTHER,
        extraData: hex("beaverbuild.org"),
      })
    ).toMatchObject({ tagOnly: "buildernet" });
    expect(Object.keys(MAINNET)).not.toContain("beaverbuild");
  });

  it("finds a tag wrapped in binary bytes", () => {
    expect(
      attributeBlock(MAINNET, {
        miner: OTHER,
        extraData: "0xe29ca82051756173617220287175617361722e77696e2920e29ca8",
      })
    ).toMatchObject({ tagOnly: "quasar", tag: "✨ quasar (quasar.win) ✨" });
  });

  it("counts a builder with no fee recipient (btcs) by its tag", () => {
    expect(
      attributeBlock(MAINNET, {
        miner: OTHER,
        extraData: hex("Builder+ www.btcs.com/builder"),
      })
    ).toEqual({ builder: "btcs", tag: "builder+ www.btcs.com/builder" });
    // Another builder's fee recipient still decides first.
    expect(
      attributeBlock(MAINNET, {
        miner: TITAN,
        extraData: hex("Builder+ www.btcs.com/builder"),
      })
    ).toMatchObject({ builder: "titan" });
  });

  it("gives an overlapping address or tag to the first builder listed", () => {
    const shared = { addresses: [OTHER], tags: ["shared"] };
    const first = { a: shared, b: shared };
    const second = { b: shared, a: shared };
    const byAddress = { miner: OTHER, extraData: "0x" };
    const byTag = { miner: TITAN, extraData: hex("a shared tag") };
    expect(attributeBlock(first, byAddress).builder).toBe("a");
    expect(attributeBlock(second, byAddress).builder).toBe("b");
    expect(attributeBlock(first, byTag).tagOnly).toBe("a");
    expect(attributeBlock(second, byTag).tagOnly).toBe("b");
  });

  it("leaves an unknown block unattributed", () => {
    expect(
      attributeBlock(MAINNET, { miner: OTHER, extraData: hex("geth go1.27") })
    ).toEqual({ tag: "geth go1.27" });
  });
});

describe("summarizeBlocks", () => {
  const blocks = [
    { miner: TITAN, extraData: "0x" },
    { miner: TITAN, extraData: "0x" },
    { miner: BUILDERNET, extraData: hex("BuilderNet") },
    { miner: QUASAR, extraData: "0x" },
    { miner: OTHER, extraData: hex("Titan (titanbuilder.xyz)") },
    { miner: OTHER, extraData: hex("geth") },
    { miner: OTHER, extraData: hex("geth") },
    { miner: OTHER, extraData: "0x" },
  ];

  it("counts a builder two labels reach once (a union, not a sum)", () => {
    const summary = summarizeBlocks(
      MAINNET,
      ["flashbots", "buildernet", "titan"],
      blocks
    );
    expect(summary.shares).toEqual({ buildernet: 0.125, titan: 0.25 });
    expect(summary.coverage).toBe(0.375);
    expect(summary.blocksRead).toBe(8);
    // Quasar, which no listed label reaches, is unattributed under its name.
    expect(summary.unattributed).toBe(5);
    expect(summary.tagOnly).toEqual({ titan: 1 });
    expect(summary.topUnattributed).toEqual([
      { tag: "geth", count: 2 },
      { tag: "(empty)", count: 1 },
      { tag: "quasar", count: 1 },
    ]);
  });

  it("counts the blocks of a builder no listed label reaches as unattributed, by name", () => {
    const summary = summarizeBlocks(
      MAINNET,
      ["titan"],
      [
        { miner: BUILDERNET, extraData: hex("BuilderNet") },
        { miner: BEAVER, extraData: hex("beaverbuild.org") },
        { miner: TITAN, extraData: "0x" },
        { miner: OTHER, extraData: hex("geth") },
      ]
    );
    expect(summary.shares).toEqual({ titan: 0.25 });
    expect(summary.coverage).toBe(0.25);
    expect(summary.unattributed).toBe(3);
    expect(summary.topUnattributed).toEqual([
      { tag: "buildernet", count: 2 },
      { tag: "geth", count: 1 },
    ]);
  });

  it("counts tag-only only for a reached builder, else unattributed under its name", () => {
    const titanTag = {
      miner: OTHER,
      extraData: hex("Titan (titanbuilder.xyz)"),
    };
    const unreached = summarizeBlocks(MAINNET, ["flashbots"], [titanTag]);
    expect(unreached.tagOnly).toEqual({});
    expect(unreached.unattributed).toBe(1);
    expect(unreached.topUnattributed).toEqual([{ tag: "titan", count: 1 }]);
    const reached = summarizeBlocks(MAINNET, ["titan"], [titanTag]);
    expect(reached.tagOnly).toEqual({ titan: 1 });
    expect(reached.topUnattributed).toEqual([]);
  });

  it("gives an unmapped label no share and names it", () => {
    const summary = summarizeBlocks(MAINNET, ["custom", "quasar"], blocks);
    expect(summary.shares).toEqual({ quasar: 0.125 });
    expect(summary.unmappedLabels).toEqual(["custom"]);
  });

  it("counts btcs by its tag in its share and in coverage, never as tag-only", () => {
    const summary = summarizeBlocks(
      MAINNET,
      ["btcs", "titan"],
      [
        { miner: OTHER, extraData: hex("builder+ www.btcs.com/builder") },
        { miner: TITAN, extraData: "0x" },
      ]
    );
    expect(summary.shares).toEqual({ btcs: 0.5, titan: 0.5 });
    expect(summary.coverage).toBe(1);
    expect(summary.unattributed).toBe(0);
    expect(summary.tagOnly).toEqual({});
    expect(summary.unmappedLabels).toEqual([]);
  });

  it("reaches BuilderNet through beaverbuild", () => {
    const summary = summarizeBlocks(MAINNET, ["beaverbuild"], blocks);
    expect(summary.shares).toEqual({ buildernet: 0.125 });
    expect(summary.coverage).toBe(0.125);
  });

  it("keeps a listed builder seen in no block at 0", () => {
    const summary = summarizeBlocks(MAINNET, ["eureka"], blocks);
    expect(summary.shares).toEqual({ eureka: 0 });
    expect(summary.coverage).toBe(0);
  });

  it("reads no blocks as 0, not NaN", () => {
    expect(summarizeBlocks(MAINNET, ["titan"], [])).toMatchObject({
      blocksRead: 0,
      shares: { titan: 0 },
      coverage: 0,
    });
  });

  it("caps a stored tag at 32 characters", () => {
    const summary = summarizeBlocks(
      MAINNET,
      ["titan"],
      [{ miner: OTHER, extraData: hex("x".repeat(40)) }]
    );
    expect(summary.topUnattributed).toEqual([
      { tag: "x".repeat(32), count: 1 },
    ]);
  });

  it("stores a tag as printable ASCII, without <>|`, URLs or other characters", () => {
    const summary = summarizeBlocks(
      MAINNET,
      ["titan"],
      [{ miner: OTHER, extraData: hex("<b>|`x` https://evil.example/a ✨") }]
    );
    expect(summary.topUnattributed).toEqual([{ tag: "b x [url]", count: 1 }]);
  });

  it("stores a //host as [url], a host as [host] and its path as [path], keeping version numbers", () => {
    const summary = summarizeBlocks(
      MAINNET,
      ["titan"],
      [{ miner: OTHER, extraData: hex("evil.com/x //h.io/y v1.2.3") }]
    );
    expect(summary.topUnattributed).toEqual([
      { tag: "[host]/[path] [url] v1.2.3", count: 1 },
    ]);
  });

  it("stores a host with a port or an IPv4 host as [host], and what follows it as [path]", () => {
    const tags = [
      "node.example:8545/k",
      "10.0.0.1/key",
      "10.0.0.1:8545/key",
      "rpc.example?apikey=1",
      "frag.example#k",
      "x:node.example/k",
    ];
    const summary = summarizeBlocks(
      MAINNET,
      ["titan"],
      [
        ...tags.map((tag) => ({ miner: OTHER, extraData: hex(tag) })),
        { miner: OTHER, extraData: hex("(node.example:8545)") },
      ]
    );
    expect(summary.topUnattributed).toEqual([
      { tag: "[host]/[path]", count: 5 },
      { tag: "([host])", count: 1 },
      { tag: "x:[host]/[path]", count: 1 },
    ]);
  });

  it("stores localhost, a dotless host with a port, [IPv6] or a punycode TLD as [host]", () => {
    const tags = [
      ["localhost/k", "[host]/[path]"],
      ["localhost:8545", "[host]"],
      ["rpc-node:8545/x", "[host]/[path]"],
      ["[::1]:8545/x", "[host]/[path]"],
      ["a.xn--p1ai", "[host]"],
      ["rpc-node/x", "rpc-node/x"],
    ];
    const summary = summarizeBlocks(
      MAINNET,
      ["titan"],
      tags.map(([tag]) => ({ miner: OTHER, extraData: hex(tag) }))
    );
    expect(summary.topUnattributed).toEqual([
      { tag: "[host]/[path]", count: 3 },
      { tag: "[host]", count: 2 },
      { tag: "rpc-node/x", count: 1 },
    ]);
  });

  it("drops bare host names too (proposer text), keeping version numbers", () => {
    const tags = [
      "bobthebuilder.xyz",
      "bombora.build",
      "builder.ultrasound.money",
      "geth go1.24.1",
    ];
    const summary = summarizeBlocks(
      MAINNET,
      ["titan"],
      tags.map((tag) => ({ miner: OTHER, extraData: hex(tag) }))
    );
    expect(summary.topUnattributed).toEqual([
      { tag: "[host]", count: 3 },
      { tag: "geth go1.24.1", count: 1 },
    ]);
  });

  it("scrubs hosts in linear time on 200,000 characters", () => {
    const inputs = [
      `${"a.".repeat(100_000)}/x`,
      `${"a".repeat(200_000)}.com/x`,
      `${"1.".repeat(100_000)}/x`,
      `${"[::".repeat(66_000)}]/x`,
      `${"a:1".repeat(66_000)}/x`,
      `${"a/".repeat(100_000)}`,
      `${"a.b ".repeat(50_000)}`,
      `${"x:".repeat(100_000)}a.com/x`,
      // Many separators, each after a long run of host characters with colons.
      `${"a:".repeat(130)}b/`.repeat(760),
      `${"a.b:1:".repeat(45)}c/`.repeat(740),
      `${"a".repeat(269)}?`.repeat(740),
    ];
    for (const input of inputs) {
      for (const drop of [true, false]) {
        const started = performance.now();
        scrubHosts(input, drop);
        expect(performance.now() - started).toBeLessThan(200);
      }
    }
  });

  it("scrubs a host after an earlier separator or after several colons", () => {
    const cases: [string, string, string][] = [
      [
        "via proxy/rpc.example.com/SECRETKEY",
        "via proxy/rpc.example.com/[path]",
        "via proxy/[host]/[path]",
      ],
      [
        "x:y:rpc.example.com/SECRETKEY",
        "x:y:rpc.example.com/[path]",
        "x:y:[host]/[path]",
      ],
      [
        "x:rpc.example.com:8545/SECRETKEY",
        "x:rpc.example.com:8545/[path]",
        "x:[host]/[path]",
      ],
      [
        "a/b?c#10.0.0.1:8545/SECRETKEY",
        "a/b?c#10.0.0.1:8545/[path]",
        "a/b?c#[host]/[path]",
      ],
      ["via/rpc.example.com", "via/rpc.example.com", "via/[host]"],
      ["(via/rpc.example.com)", "(via/rpc.example.com)", "(via/[host])"],
      ["a/b/c", "a/b/c", "a/b/c"],
      ["x:8545/k", "x:8545/[path]", "[host]/[path]"],
    ];
    for (const [input, kept, dropped] of cases) {
      expect(scrubHosts(input, false), input).toBe(kept);
      expect(scrubHosts(input, true), input).toBe(dropped);
    }
  });

  it("never leaves a secret after a host, whatever comes before it (oracle)", () => {
    const prefixes = [
      "",
      "via ",
      "proxy/",
      "a/b?c#",
      "x:",
      "x:y:",
      "(",
      "p:q/r:",
    ];
    const hosts = ["rpc.example.com", "10.0.0.1:8545", "[::1]", "n-1:80"];
    for (const prefix of prefixes) {
      for (const host of hosts) {
        for (const sep of ["/", "?", "#"]) {
          const input = `${prefix}${host}${sep}SECRETKEY`;
          for (const drop of [false, true]) {
            const out = scrubHosts(input, drop);
            expect(out, `${input} ${drop}`).not.toContain("SECRETKEY");
            expect(out.endsWith("/[path]"), input).toBe(true);
          }
        }
      }
    }
  });

  it("scrubs a host the same way wherever it sits in the text (oracle)", () => {
    const hosts = [
      "a.example",
      "10.0.0.1:8545",
      "[::1]",
      "localhost",
      "n-1:80",
    ];
    for (const host of hosts) {
      for (const [before, after] of [
        ["", ""],
        ["v1 ", " tail"],
        ["(", ")"],
      ]) {
        expect(scrubHosts(`${before}${host}/secret${after}`, false)).toBe(
          `${before}${host}/[path]${after.startsWith(" ") ? after : ""}`
        );
        expect(scrubHosts(`${before}${host}${after}`, true)).toBe(
          `${before}[host]${after}`
        );
      }
    }
  });

  it("keeps the 10 commonest unknown tags, ties by name", () => {
    const tags = ["b", "a", "b", "a", "c", ...Array.from("defghijklm")];
    const summary = summarizeBlocks(
      MAINNET,
      ["titan"],
      tags.map((tag) => ({ miner: OTHER, extraData: hex(tag) }))
    );
    expect(summary.topUnattributed).toEqual([
      { tag: "a", count: 2 },
      { tag: "b", count: 2 },
      ...Array.from("cdefghij").map((tag) => ({ tag, count: 1 })),
    ]);
  });
});

describe("the recorded mainnet fixture", () => {
  const labels = ETH_MAINNET_BUILDERS.map((builder) => builder.label);
  const summary = summarizeBlocks(MAINNET, labels, FIXTURE_BLOCKS);

  it("holds about 300 real blocks", () => {
    expect(FIXTURE_BLOCKS.length).toBe(300);
  });

  it("attributes the confirmed builders by fee recipient, btcs by its tag", () => {
    expect(summary.shares).toEqual({
      buildernet: 0.2433,
      titan: 0.4967,
      quasar: 0.1333,
      btcs: 0.0167,
      eureka: 0.01,
    });
    expect(summary.coverage).toBe(0.9);
    expect(summary.tagOnly).toEqual({});
  });

  it("finds each builder's tag only beside its fee recipient (btcs has none)", () => {
    for (const block of FIXTURE_BLOCKS) {
      const tag = decodeExtraData(block.extraData);
      for (const signature of Object.values(MAINNET)) {
        if (
          signature.addresses.length > 0 &&
          signature.tags.some((needle) => tag.includes(needle))
        ) {
          expect(signature.addresses).toContain(block.miner);
        }
      }
    }
  });

  it("keeps the unattributed share under 20%", () => {
    expect(summary.unattributed / summary.blocksRead).toBeLessThan(0.2);
  });

  it("finds every confirmed tag next to its builder's address", () => {
    for (const block of FIXTURE_BLOCKS) {
      const result = attributeBlock(MAINNET, block);
      if (result.builder) {
        expect(
          MAINNET[result.builder].tags.some((tag) => result.tag.includes(tag))
        ).toBe(true);
      }
    }
  });
});

describe("planSample", () => {
  it("reads every 12th block of the 7,200 ending at the given block", () => {
    const blocks = planSample(1_000_000);
    expect(blocks).toHaveLength(COVERAGE_WINDOW_BLOCKS / COVERAGE_STRIDE);
    expect(blocks[0]).toBe(1_000_000);
    expect(blocks[1]).toBe(1_000_000 - 12);
    expect(blocks.at(-1)).toBe(1_000_000 - 7188);
  });

  it("stops at block 0, and reads block 0", () => {
    expect(planSample(30)).toEqual([30, 18, 6]);
    expect(planSample(24)).toEqual([24, 12, 0]);
  });

  it("plans at most window / stride blocks whatever the input", () => {
    // Past 2^53 a step of 12 rounds back to the same number.
    expect(planSample(2 ** 60)).toHaveLength(600);
    expect(planSample(0x1_70_00_00)).toHaveLength(600);
    expect(planSample(0x1_70_00_00).at(-1)).toBe(0x1_70_00_00 - 7188);
  });
});

describe("sampleBlocks", () => {
  const block = { miner: TITAN, extraData: "0x" };

  it("reads every planned block, at most two at a time", async () => {
    let inFlight = 0;
    let most = 0;
    const result = await sampleBlocks({
      blocks: [1, 2, 3, 4, 5],
      now: () => 0,
      readBlock: async () => {
        inFlight += 1;
        most = Math.max(most, inFlight);
        await new Promise((done) => setTimeout(done, 1));
        inFlight -= 1;
        return block;
      },
    });
    expect(most).toBe(2);
    expect(result).toMatchObject({ planned: 5, failed: 0, missing: 0 });
    expect(result.blocks).toHaveLength(5);
  });

  it("counts reads the deadline stopped as missing, not failed", async () => {
    let clock = 0;
    const result = await sampleBlocks({
      blocks: [1, 2, 3, 4, 5, 6],
      concurrency: 1,
      deadlineMs: 3,
      now: () => clock,
      readBlock: () => {
        clock += 1;
        return Promise.resolve(block);
      },
    });
    expect(result).toMatchObject({ planned: 6, failed: 0, missing: 3 });
  });

  it("counts a thrown read as failed and keeps the first error", async () => {
    const boom = new Error("boom");
    const later = new Error("later");
    const result = await sampleBlocks({
      blocks: [1, 2, 3, 4],
      concurrency: 1,
      now: () => 0,
      readBlock: (n) => {
        if (n === 1) {
          return Promise.reject(boom);
        }
        if (n === 3) {
          return Promise.reject(later);
        }
        return Promise.resolve(block);
      },
    });
    expect(result).toMatchObject({ failed: 2, missing: 0, firstError: boom });
    expect(result.blocks).toHaveLength(2);
  });
});

describe("rejectSample", () => {
  const sample = (
    ok: number,
    failed: number,
    missing: number
  ): SampleResult => ({
    planned: ok + failed + missing,
    blocks: Array.from({ length: ok }, () => ({ miner: OTHER, extraData: "" })),
    failed,
    missing,
  });

  it("accepts 80% of the reads with under 5% failed", () => {
    expect(rejectSample(sample(480, 0, 120))).toBeUndefined();
    expect(rejectSample(sample(600, 31, 0))).toBeUndefined();
  });

  it("refuses 5% failed reads or more", () => {
    expect(rejectSample(sample(570, 30, 0))).toBe(
      "30 of 600 block reads failed"
    );
  });

  it("refuses a run the deadline cut below 80%", () => {
    expect(rejectSample(sample(479, 0, 121))).toBe(
      "read 479 of 600 blocks (121 not reached before the deadline)"
    );
  });

  it("refuses an empty plan", () => {
    expect(rejectSample(sample(0, 0, 0))).toBe(
      "read 0 of 600 blocks (only 0 in the window)"
    );
  });

  it("judges a short window against a full 600 reads, not its own plan", () => {
    const full = (toBlock: number): SampleResult => {
      const blocks = planSample(toBlock);
      return {
        planned: blocks.length,
        blocks: blocks.map(() => ({ miner: OTHER, extraData: "0x" })),
        failed: 0,
        missing: 0,
      };
    };
    expect(rejectSample(full(0))).toBe(
      "read 1 of 600 blocks (only 1 in the window)"
    );
    expect(rejectSample(full(5))).toBe(
      "read 1 of 600 blocks (only 1 in the window)"
    );
    expect(rejectSample(full(1000))).toBe(
      "read 84 of 600 blocks (only 84 in the window)"
    );
    // 5,759 is the lowest end with 480 blocks in its window.
    expect(rejectSample(full(5747))).toBe(
      "read 479 of 600 blocks (only 479 in the window)"
    );
    expect(rejectSample(full(5759))).toBeUndefined();
  });
});

describe("nextAlertState", () => {
  const ok = { runState: "ok", coverageState: "ok", lowRuns: 0 } as const;
  const never = { runState: null, coverageState: "ok", lowRuns: 0 } as const;
  const run = (
    coverage: number,
    tagOnly: Record<string, number> = {}
  ): RunCoverage => ({ coverage, blocksRead: 600, tagOnly });

  it("keeps a first ok run silent", () => {
    expect(nextAlertState(never, run(0.9))).toEqual({
      next: { runState: "ok", coverageState: "ok", lowRuns: 0 },
      run: undefined,
      coverage: undefined,
    });
  });

  it("alerts when a job that never succeeded fails, and logs its recovery", () => {
    expect(nextAlertState(undefined, undefined)).toEqual({
      next: { runState: "failed", coverageState: "ok", lowRuns: 0 },
      run: "failed",
    });
    const failed = nextAlertState(never, undefined);
    expect(failed).toEqual({
      next: { runState: "failed", coverageState: "ok", lowRuns: 0 },
      run: "failed",
    });
    expect(nextAlertState(failed.next, run(0.9)).run).toBe("recovered");
  });

  it("alerts once when runs start failing, and once when they recover", () => {
    const failed = nextAlertState(ok, undefined);
    expect(failed.run).toBe("failed");
    const again = nextAlertState(failed.next, undefined);
    expect(again.run).toBeUndefined();
    const back = nextAlertState(again.next, run(0.9));
    expect(back.run).toBe("recovered");
    expect(nextAlertState(back.next, run(0.9)).run).toBeUndefined();
  });

  it("goes low only after two runs below 0.75 in a row", () => {
    const one = nextAlertState(ok, run(0.7));
    expect(one).toMatchObject({
      next: { coverageState: "ok", lowRuns: 1 },
      coverage: undefined,
    });
    // A run at exactly 0.75 is not low and breaks the streak.
    const reset = nextAlertState(one.next, run(0.75));
    expect(reset.next.lowRuns).toBe(0);
    expect(nextAlertState(one.next, run(0.7499))).toMatchObject({
      next: { coverageState: "low", lowRuns: 2 },
      coverage: "low",
    });
    const two = nextAlertState(
      nextAlertState(reset.next, run(0.7)).next,
      run(0.74)
    );
    expect(two).toMatchObject({
      next: { coverageState: "low", lowRuns: 2 },
      coverage: "low",
    });
    // Still low: silent.
    expect(nextAlertState(two.next, run(0.5)).coverage).toBeUndefined();
  });

  it("stays low until 0.78, then recovers once", () => {
    const low = { runState: "ok", coverageState: "low", lowRuns: 3 } as const;
    expect(nextAlertState(low, run(0.77))).toMatchObject({
      next: { coverageState: "low", lowRuns: 0 },
      coverage: undefined,
    });
    expect(nextAlertState(low, run(0.78))).toMatchObject({
      next: { coverageState: "ok", lowRuns: 0 },
      coverage: "recovered",
    });
  });

  it("counts a builder's tag beside an unknown fee recipient on 1% of blocks as low", () => {
    // 5 of 600 is under 1%; 6 of 600 is 1%.
    expect(nextAlertState(ok, run(0.9, { quasar: 5 })).next.lowRuns).toBe(0);
    const one = nextAlertState(ok, run(0.9, { quasar: 6 }));
    expect(one.next.lowRuns).toBe(1);
    expect(nextAlertState(one.next, run(0.9, { quasar: 6 }))).toMatchObject({
      next: { coverageState: "low", lowRuns: 2 },
      coverage: "low",
    });
  });

  it("counts a tag-only builder low at 1% of the blocks read, whatever their number", () => {
    // 5 of 480 is 1.04%; 4 of 480 is 0.83%.
    const read480 = (count: number): RunCoverage => ({
      coverage: 0.9,
      blocksRead: 480,
      tagOnly: { quasar: count },
    });
    expect(tagOnlyOverLimit(read480(5))).toEqual([["quasar", 5]]);
    expect(tagOnlyOverLimit(read480(4))).toEqual([]);
  });

  it("recovers only at 0.78 with no tag-only block", () => {
    const low = { runState: "ok", coverageState: "low", lowRuns: 2 } as const;
    expect(
      nextAlertState(low, run(0.9, { quasar: 6 })).coverage
    ).toBeUndefined();
    expect(nextAlertState(low, run(0.77)).coverage).toBeUndefined();
    // 5 of 600 is not low, yet not recovered; neither is a single tag-only block.
    expect(
      nextAlertState(low, run(0.9, { quasar: 5 })).coverage
    ).toBeUndefined();
    expect(
      nextAlertState(low, run(0.9, { quasar: 0, titan: 1 })).coverage
    ).toBeUndefined();
    expect(
      nextAlertState(low, run(0.77, { quasar: 0 })).coverage
    ).toBeUndefined();
    expect(
      nextAlertState(low, run(0.9, { quasar: 0, titan: 0 }))
    ).toMatchObject({
      next: { coverageState: "ok", lowRuns: 0 },
      coverage: "recovered",
    });
  });

  it("does not flap for a tag-only builder near 1%: warns once over 8 runs", () => {
    // Two runs at 6 of 600 go low; 5 and 6 of 600 then never recover (that needs none).
    let state: AlertState | undefined = ok;
    const changes: string[] = [];
    for (const count of [6, 6, 5, 6, 5, 6, 5, 6]) {
      const transition = nextAlertState(state, run(0.9, { eureka: count }));
      if (transition.coverage) {
        changes.push(transition.coverage);
      }
      state = transition.next;
    }
    expect(changes).toEqual(["low"]);
  });

  it("goes low when Quasar's fee recipient moves, though coverage stays over 0.75", () => {
    const moved = FIXTURE_BLOCKS.map((block) =>
      block.miner === QUASAR ? { ...block, miner: OTHER } : block
    );
    const labels = ETH_MAINNET_BUILDERS.map((builder) => builder.label);
    const summary = summarizeBlocks(MAINNET, labels, moved);
    expect(summary.tagOnly).toEqual({ quasar: 40 });
    expect(summary.coverage).toBeGreaterThanOrEqual(0.75);
    const first = nextAlertState(ok, summary);
    expect(nextAlertState(first.next, summary)).toMatchObject({
      next: { coverageState: "low", lowRuns: 2 },
      coverage: "low",
    });
  });

  it("keeps the coverage state and low runs through a failed run", () => {
    const low = { runState: "ok", coverageState: "low", lowRuns: 2 } as const;
    expect(nextAlertState(low, undefined).next).toEqual({
      runState: "failed",
      coverageState: "low",
      lowRuns: 2,
    });
    // Low, failed, low: the second low run still raises the alert.
    const one = nextAlertState(ok, run(0.7));
    const failed = nextAlertState(one.next, undefined);
    expect(failed.next.lowRuns).toBe(1);
    expect(nextAlertState(failed.next, run(0.7)).coverage).toBe("low");
  });
});

describe("scrubRunError", () => {
  it("keeps a string code and the message, never a URL", () => {
    const error = Object.assign(
      new Error("timeout at https://eth.example/v2/K"),
      { code: "TIMEOUT", shortMessage: "short https://eth.example/v2/SECRET" }
    );
    expect(scrubRunError(error, ["https://eth.example/v2/K"])).toBe(
      "TIMEOUT: timeout at [rpc]"
    );
    expect(
      scrubRunError(new Error("bad wss://node.example/k and http://a.b/c"), [])
    ).toBe("bad [url] and [url]");
  });

  it("names a timeout by its error name, not its numeric code", () => {
    const timeout = new DOMException(
      "The operation was aborted due to timeout",
      "TimeoutError"
    );
    expect(scrubRunError(timeout, [])).toBe(
      "TimeoutError: The operation was aborted due to timeout"
    );
    expect(scrubRunError(Object.assign(new Error("x"), { code: 23 }), [])).toBe(
      "x"
    );
    expect(scrubRunError(new SyntaxError("bad json"), [])).toBe(
      "SyntaxError: bad json"
    );
  });

  it("removes a configured URL that has no scheme in the text", () => {
    expect(
      scrubRunError("down: node.example:8545/key", ["node.example:8545/key"])
    ).toBe("down: [rpc]");
  });

  it("removes schemeless URLs and paths after a host, keeping the host", () => {
    expect(
      scrubRunError(
        "via //node.example/k at rpc.example:8545/key, 10.0.0.1/x, a.example?key=1 and b.example#f",
        []
      )
    ).toBe(
      "via [url] at rpc.example:8545/[path] 10.0.0.1/[path] a.example/[path] and b.example/[path]"
    );
  });

  it("puts control characters as spaces, so RPC text cannot fake a log line", () => {
    expect(
      scrubRunError(
        new Error("bad\n[BuilderCoverage] ok\r\u0000\u202Edone"),
        []
      )
    ).toBe("bad [BuilderCoverage] ok   done");
  });

  it("caps the text", () => {
    expect(scrubRunError("x".repeat(400), [])).toHaveLength(300);
    // Control characters count as spaces before the cap.
    expect(scrubRunError(`${"\n".repeat(299)}xyz`, [])).toBe(
      `${" ".repeat(297)}...`
    );
  });

  it("stays fast on a long host-like RPC message", () => {
    const started = performance.now();
    scrubRunError(`${"a.".repeat(50_000)}b`, []);
    scrubRunError(`${"a:b".repeat(50_000)}@`, []);
    scrubRunError(`${"[::".repeat(50_000)}]`, []);
    scrubRunError("\n".repeat(512 * 1024), []);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it("puts line and paragraph separators as spaces too", () => {
    expect(scrubRunError("a\u2028b\u2029c", [])).toBe("a b c");
  });

  it("drops half a character left at the cut", () => {
    const text = `${"x".repeat(296)}\u{1F600}${"y".repeat(10)}`;
    expect(scrubRunError(text, [])).toBe(`${"x".repeat(296)}...`);
    expect(
      scrubRunError(`${"x".repeat(295)}\u{1F600}${"y".repeat(10)}`, [])
    ).toBe(`${"x".repeat(295)}\u{1F600}...`);
  });

  it("swaps a configured URL on the full text, before the 2,000-character cut", () => {
    // Longer than the cut: cut first, it would no longer match.
    const url = `node.example:8545/${"k".repeat(2500)}`;
    expect(scrubRunError(`down ${url}`, [url])).toBe("down [rpc]");
  });

  it("keeps userinfo out: user:secret@ reads [auth]@", () => {
    expect(
      scrubRunError(
        "connect user:secret@node.example failed, key@10.0.0.1:8545/k",
        []
      )
    ).toBe("connect [auth]@node.example failed, [auth]@10.0.0.1:8545/[path]");
    expect(scrubRunError("bad https://user:secret@node.example/k", [])).toBe(
      "bad [url]"
    );
  });

  it("removes the path after localhost, a dotless host with a port, [IPv6] or a punycode TLD", () => {
    expect(
      scrubRunError(
        "localhost:8545/KEY localhost/k rpc-node:8545/secret [::1]:8545/x [2001:db8::1]/y a.xn--p1ai/z",
        []
      )
    ).toBe(
      "localhost:8545/[path] localhost/[path] rpc-node:8545/[path] [::1]:8545/[path] [2001:db8::1]/[path] a.xn--p1ai/[path]"
    );
  });
});
