import { describe, expect, it } from "vitest";
import {
  redactAllUrls,
  redactSecretUrls,
  scrubRpcUrls,
} from "@/lib/rpc/scrub-rpc-urls";
import { scrubSentryEvent } from "@/lib/rpc/scrub-sentry-event";

// Fake key markers. Long enough to trip the generic 32+ char path mask;
// recognizable in greps so any regression that lets them through is loud.
const FAKE_ALCHEMY_KEY = "FAKE_TEST_KEY_DO_NOT_USE_AAAAAAAAAA";
const FAKE_INFURA_KEY = "FAKE_TEST_KEY_DO_NOT_USE_BBBBBBBBBB";
const FAKE_QUICKNODE_KEY = "FAKE_TEST_KEY_DO_NOT_USE_CCCCCCCCCC";
const FAKE_ANKR_KEY = "FAKE_TEST_KEY_DO_NOT_USE_DDDDDDDDDD";

const ALL_SCRUBBERS = [scrubRpcUrls, redactAllUrls, redactSecretUrls];

describe("userinfo in URLs", () => {
  it("masks userinfo in any scheme and keeps the host", () => {
    expect(scrubRpcUrls("https://:SECRET1@mainnet.infura.io/v3/abc")).toBe(
      "https://[REDACTED]@mainnet.infura.io/v3/abc"
    );
    expect(scrubRpcUrls("dial postgres://u:pw2@db.internal/app failed")).toBe(
      "dial postgres://[REDACTED]@db.internal/app failed"
    );
    expect(scrubRpcUrls("wss://alice:pw3@rpc.example.com/ws")).toBe(
      "wss://[REDACTED]@rpc.example.com/ws"
    );
    expect(scrubRpcUrls("redis://:pw4@cache:6379")).toBe(
      "redis://[REDACTED]@cache:6379"
    );
    expect(redactAllUrls("amqp://u:pw5@mq/vh")).toBe("amqp://[REDACTED]@mq/vh");
    expect(redactSecretUrls("https://u:pw6@node.example.com/")).toBe(
      "[REDACTED-URL]"
    );
  });

  it("masks a password holding a raw @, / or # with no tail left", () => {
    expect(scrubRpcUrls("https://u:p@ss@host.example.com/x")).toBe(
      "https://[REDACTED]@host.example.com/x"
    );
    expect(scrubRpcUrls("redis://:p/w@cache:6379")).toBe(
      "redis://[REDACTED]@cache:6379"
    );
    // A "#" before the last "@": the userinfo end is unclear, all of it goes.
    expect(scrubRpcUrls("postgres://u:ab#cd@db/app")).toBe(
      "postgres://[REDACTED]"
    );
  });

  it("masks a password holding a raw @ and a quote in all three scrubbers", () => {
    for (const scrub of ALL_SCRUBBERS) {
      expect(scrub("postgres://u:p@ss'w@host/db")).toBe(
        "postgres://[REDACTED]@host/db"
      );
    }
  });

  it("fails closed when the userinfo end is unclear or past the cap", () => {
    expect(scrubRpcUrls(`postgres://u:${"p".repeat(300)}@host/db`)).toBe(
      "postgres://[REDACTED]@host/db"
    );
    const two = `https://example.com/${"a".repeat(240)}postgres://user:password@host/db`;
    expect(scrubRpcUrls(two)).not.toContain("password");
    expect(scrubRpcUrls(two)).toContain("postgres://[REDACTED]@host/db");
    // No "@" within the cap but a ":" in it: the tail goes too.
    expect(scrubRpcUrls(`redis://:${"x".repeat(5000)} next`)).toBe(
      "redis://[REDACTED] next"
    );
  });

  it("masks a password stopped by a quote, <, > or ://", () => {
    expect(scrubRpcUrls("postgres://u:SECRET'q@host/db")).toBe(
      "postgres://[REDACTED]@host/db"
    );
    expect(scrubRpcUrls("https://u:SECRET<x@host/")).toBe(
      "https://[REDACTED]@host/"
    );
    expect(scrubRpcUrls("https://u:SECRET>x@host/")).toBe(
      "https://[REDACTED]@host/"
    );
    expect(scrubRpcUrls("postgres://u:SECRET://x@host/db")).toBe(
      "postgres://[REDACTED]@host/db"
    );
  });

  it("keeps the host when ? or # follows it straight away", () => {
    expect(scrubRpcUrls("https://api.example.com?to=a@b.com")).toBe(
      "https://api.example.com?[REDACTED-QUERY]"
    );
    expect(scrubRpcUrls("http://localhost:8545?to=a@b.com")).toBe(
      "http://localhost:8545?[REDACTED-QUERY]"
    );
    expect(scrubRpcUrls("https://api.example.com#to=a@b.com")).toBe(
      "https://api.example.com#[REDACTED-QUERY]"
    );
    expect(
      scrubRpcUrls("https://api.example.com/x?email=a@b.com&apikey=SECRET1")
    ).toBe("https://api.example.com/x?[REDACTED-QUERY]");
    // Userinfo before the "?" is still masked.
    expect(scrubRpcUrls("https://u:pw7@host?to=a@b.com")).toBe(
      "https://[REDACTED]@host?[REDACTED-QUERY]"
    );
  });

  it("keeps an HTML anchor's text after a URL with a : in it", () => {
    const anchor = '<a href="https://h.example/eip155:1/tx">support@x.com</a>';
    expect(scrubRpcUrls(anchor)).toBe(anchor);
    expect(redactSecretUrls(anchor)).toBe(anchor);
    // No "/" in the URL: the ">" after the quote ends the token.
    const bare = '<a href="https://node:rpc">support@x.com</a>';
    expect(scrubRpcUrls(bare)).toBe(bare);
    expect(scrubRpcUrls("<https://node:rpc'>ops@x.com")).toBe(
      "<https://node:rpc'>ops@x.com"
    );
  });

  it("treats a bare [...] authority as an IPv6 host", () => {
    for (const scrub of [scrubRpcUrls, redactSecretUrls]) {
      expect(scrub("http://[::1]/@user/x")).toBe("http://[::1]/@user/x");
    }
    expect(scrubRpcUrls("http://[::1]'x@y")).toBe("http://[::1]'x@y");
    expect(scrubRpcUrls("http://u:pw8@[::1]/x")).toBe(
      "http://[REDACTED]@[::1]/x"
    );
  });

  it("leaves a URL ending at a quote with no : in it alone", () => {
    expect(scrubRpcUrls('{"url":"https://h.example/x","email":"a@b.c"}')).toBe(
      '{"url":"https://h.example/x","email":"a@b.c"}'
    );
    expect(scrubRpcUrls("http://localhost:8545/ failed")).toBe(
      "http://localhost:8545/ failed"
    );
  });

  it("leaves an @ in the path alone", () => {
    expect(scrubRpcUrls("see https://medium.com/@someone/post")).toBe(
      "see https://medium.com/@someone/post"
    );
    const frame =
      "app:///_next/server/chunks/ssr/node_modules_@noble_curves_esm_abstract_weierstrass_1a2b3c.js";
    expect(scrubRpcUrls(frame)).toBe(frame);
    const file = "file:///srv/app/node_modules/@scope/x.js";
    expect(scrubRpcUrls(file)).toBe(file);
    expect(scrubRpcUrls("http://localhost:3000/@user/x")).toBe(
      "http://localhost:3000/@user/x"
    );
    // Userinfo before the first "/" is still masked, path "@" kept.
    expect(scrubRpcUrls("https://user:pass@host/p")).toBe(
      "https://[REDACTED]@host/p"
    );
    expect(scrubRpcUrls("https://user:pass@host/@x")).toBe(
      "https://[REDACTED]@host/@x"
    );
  });

  it("keeps the text after a host:port URL that ends at a quote", () => {
    const body =
      'HTTP 422: {"callback":"https://hooks.example.com:8443/in","status":"rejected","reason":"recipient_not_allowed:ops@example.com"}';
    expect(scrubRpcUrls(body)).toBe(body);
    expect(redactSecretUrls(body)).toBe(body);
    expect(redactAllUrls(body)).toBe(
      'HTTP 422: {"callback":"[REDACTED-URL]","status":"rejected","reason":"recipient_not_allowed:ops@example.com"}'
    );
    // host:port alone, nothing else in the way of the "@".
    const angle = "<https://node.example.com:8545>ops@example.com";
    expect(scrubRpcUrls(angle)).toBe(angle);
    // Not host:port, but a "," or "/" comes before the "@".
    const json =
      '{"page":"https://docs.example.com/a:b","reason":"blocked:ops@example.com"}';
    expect(scrubRpcUrls(json)).toBe(json);
  });

  it("replaces a URL in redactSecretUrls only when its fragment holds =", () => {
    expect(redactSecretUrls("open https://app.example.com/cb#token=abc")).toBe(
      "open [REDACTED-URL]"
    );
    expect(
      redactSecretUrls("see https://app.example.com/cb#access_token=abc")
    ).toBe("see [REDACTED-URL]");
    const docs = "see https://docs.vendor.com/errors#rate-limit";
    expect(redactSecretUrls(docs)).toBe(docs);
    const route = "open https://app.example.com/#/settings";
    expect(redactSecretUrls(route)).toBe(route);
  });

  it("stays linear on 200 KB of scheme-like and userinfo-like text", () => {
    // Warm-up, so a cold JIT does not count against the bound.
    scrubRpcUrls("a://b@c".repeat(100));
    const inputs = [
      "a.".repeat(100_000),
      "a+".repeat(100_000),
      "a-".repeat(100_000),
      "a://b@".repeat(35_000),
      `x${"://@".repeat(50_000)}`,
      `a://${"b:".repeat(100_000)}`,
      `a://${"?@".repeat(100_000)}`,
      `a://u:${"'".repeat(100_000)}`,
      "a://u:'x ".repeat(25_000),
      "a://u:'".repeat(28_000),
      "a://u:p@'".repeat(22_000),
      `https://h.example/${"#a".repeat(100_000)}`,
    ];
    for (const input of inputs) {
      for (const scrub of [scrubRpcUrls, redactAllUrls, redactSecretUrls]) {
        const started = performance.now();
        scrub(input);
        expect(performance.now() - started).toBeLessThan(250);
      }
    }
  });
});

describe("scrubRpcUrls", () => {
  it("masks a fragment the way it masks a query", () => {
    expect(
      scrubRpcUrls("redirect to https://app.example.com/cb#access_token=abc123")
    ).toBe("redirect to https://app.example.com/cb#[REDACTED-QUERY]");
    expect(
      scrubRpcUrls("https://app.example.com/cb?state=s#token=abc123")
    ).toBe("https://app.example.com/cb?[REDACTED-QUERY]");
  });

  it("masks Alchemy /v2/<key> paths and keeps host visible", () => {
    const input = `POST https://avax-mainnet.g.alchemy.com/v2/${FAKE_ALCHEMY_KEY} failed`;
    const out = scrubRpcUrls(input);
    expect(out).not.toContain(FAKE_ALCHEMY_KEY);
    expect(out).toContain("avax-mainnet.g.alchemy.com");
    expect(out).toContain("/v2/[REDACTED]");
  });

  it("masks Infura /v3/<key> paths", () => {
    const input = `https://mainnet.infura.io/v3/${FAKE_INFURA_KEY}`;
    const out = scrubRpcUrls(input);
    expect(out).not.toContain(FAKE_INFURA_KEY);
    expect(out).toContain("/v3/[REDACTED]");
  });

  it("masks QuickNode subdomain key paths", () => {
    const input = `https://example.quiknode.pro/${FAKE_QUICKNODE_KEY}/eth/`;
    const out = scrubRpcUrls(input);
    expect(out).not.toContain(FAKE_QUICKNODE_KEY);
  });

  it("masks Ankr premium /<chain>/<key> paths", () => {
    const input = `https://rpc.ankr.com/eth/${FAKE_ANKR_KEY}`;
    const out = scrubRpcUrls(input);
    expect(out).not.toContain(FAKE_ANKR_KEY);
  });

  it("drops query strings entirely", () => {
    const input = `https://rpc.example.com/foo?apikey=${FAKE_ALCHEMY_KEY}&debug=1`;
    const out = scrubRpcUrls(input);
    expect(out).not.toContain(FAKE_ALCHEMY_KEY);
    expect(out).toContain("[REDACTED-QUERY]");
  });

  it("scrubs wss:// URLs the same way", () => {
    const input = `wss://eth-mainnet.g.alchemy.com/v2/${FAKE_ALCHEMY_KEY}`;
    const out = scrubRpcUrls(input);
    expect(out).not.toContain(FAKE_ALCHEMY_KEY);
  });

  it("masks multiple URLs in one string", () => {
    const input =
      `tried https://eth-mainnet.g.alchemy.com/v2/${FAKE_ALCHEMY_KEY} ` +
      `then https://mainnet.infura.io/v3/${FAKE_INFURA_KEY}`;
    const out = scrubRpcUrls(input);
    expect(out).not.toContain(FAKE_ALCHEMY_KEY);
    expect(out).not.toContain(FAKE_INFURA_KEY);
  });

  it("stops at delimiting characters in error prose", () => {
    const input = `(POST https://eth-mainnet.g.alchemy.com/v2/${FAKE_ALCHEMY_KEY}) failed`;
    const out = scrubRpcUrls(input);
    expect(out).not.toContain(FAKE_ALCHEMY_KEY);
    // The closing paren should survive intact.
    expect(out).toContain(") failed");
  });

  it("leaves plain prose without URLs untouched", () => {
    expect(scrubRpcUrls("connection refused")).toBe("connection refused");
  });

  it("returns empty string for empty input", () => {
    expect(scrubRpcUrls("")).toBe("");
  });

  it("does not over-mask short path segments like /v2/ alone", () => {
    // Bare provider path without a secret - nothing to redact.
    const input = "https://example.com/api/v1/health";
    const out = scrubRpcUrls(input);
    expect(out).toContain("example.com");
    expect(out).toContain("/api/v1/health");
  });

  it("masks dRPC /<chain>/<key> paths while keeping the chain visible", () => {
    // 44-char key shape - matches the dRPC key form used in CHAIN_RPC_CONFIG.
    const fakeDrpcKey = "FAKE_TEST_KEY_DO_NOT_USE_DDDDDDDDDDDDDDDDDDDD";
    const input = `https://lb.drpc.live/polygon/${fakeDrpcKey}`;
    const out = scrubRpcUrls(input);
    expect(out).not.toContain(fakeDrpcKey);
    expect(out).toContain("lb.drpc.live");
    expect(out).toContain("/polygon/");
  });

  it("masks dRPC even on chain names with dashes (e.g. 0g-galileo-testnet)", () => {
    const fakeDrpcKey = "FAKE_TEST_KEY_DO_NOT_USE_DDDDDDDDDDDDDDDDDDDD";
    const input = `https://lb.drpc.live/0g-galileo-testnet/${fakeDrpcKey}`;
    const out = scrubRpcUrls(input);
    expect(out).not.toContain(fakeDrpcKey);
    expect(out).toContain("/0g-galileo-testnet/");
  });

  it("is idempotent - scrubbing already-scrubbed output is a no-op", () => {
    // The runtime applies the scrubber at multiple layers (provider source,
    // step-handler backstop, read path), so masked output must be a fixed
    // point - including the query-string replacement shape.
    const inputs = [
      `Primary: https://lb.drpc.live/ethereum/${FAKE_ALCHEMY_KEY}. Fallback: https://mainnet.infura.io/v3/${FAKE_INFURA_KEY}`,
      `https://rpc.example.com/foo?apikey=${FAKE_ALCHEMY_KEY}&debug=1`,
      "connection refused",
    ];
    for (const input of inputs) {
      const once = scrubRpcUrls(input);
      expect(scrubRpcUrls(once)).toBe(once);
    }
  });
});

describe("redactAllUrls", () => {
  it("replaces every URL with the placeholder, host included", () => {
    const input =
      `RPC failed on both endpoints. Primary: fetch https://lb.drpc.live/ethereum/${FAKE_ALCHEMY_KEY} failed. ` +
      "Fallback: fetch wss://chain.techops.services/eth-mainnet failed";
    const out = redactAllUrls(input);
    expect(out).not.toContain("lb.drpc.live");
    expect(out).not.toContain("chain.techops.services");
    expect(out).not.toContain(FAKE_ALCHEMY_KEY);
    expect(out).toContain("[REDACTED-URL]");
    expect(out).toContain("RPC failed on both endpoints");
  });

  it("is idempotent and a no-op on URL-free prose", () => {
    const once = redactAllUrls("fetch https://example.com/a failed");
    expect(redactAllUrls(once)).toBe(once);
    expect(redactAllUrls("connection refused")).toBe("connection refused");
  });
});

describe("redactSecretUrls", () => {
  it("drops known provider hosts even without a key in the path", () => {
    const out = redactSecretUrls(
      "fetch https://chain.techops.services/eth-mainnet failed"
    );
    expect(out).not.toContain("chain.techops.services");
    expect(out).toContain("[REDACTED-URL]");
  });

  it("drops key-bearing, query-bearing, and already-masked URLs entirely", () => {
    const inputs = [
      `https://lb.drpc.live/ethereum/${FAKE_ALCHEMY_KEY}`,
      `https://my-custom-node.example.com/rpc?apikey=${FAKE_INFURA_KEY}`,
      "https://my-custom-node.example.com/[REDACTED]",
      `https://my-custom-node.example.com/${FAKE_QUICKNODE_KEY}`,
    ];
    for (const input of inputs) {
      const out = redactSecretUrls(`request to ${input} failed`);
      expect(out).toBe("request to [REDACTED-URL] failed");
    }
  });

  it("keeps plain user-owned URLs readable", () => {
    const input =
      "Failed to send webhook: https://users-own-site.com/hook returned 404";
    expect(redactSecretUrls(input)).toBe(input);
  });

  it("is idempotent", () => {
    const input = `mixed: https://users-own-site.com/hook and https://lb.drpc.live/base/${FAKE_ALCHEMY_KEY}`;
    const once = redactSecretUrls(input);
    expect(redactSecretUrls(once)).toBe(once);
  });
});

// Regression-style coverage: every distinct URL shape currently present in
// CHAIN_RPC_CONFIG (host, path layout). Fake keys match the real keys'
// charset and length so coverage is meaningful. If a new provider lands in
// the config that this suite does not cover, the corresponding fake key
// will survive scrubbing and the test will fail loudly.
describe("scrubRpcUrls - CHAIN_RPC_CONFIG provider coverage", () => {
  const FAKE_ALCHEMY_21 = "FAKE_TEST_KEY_DO_NOT_AA"; // 23 chars, alchemy form
  const FAKE_ALCHEMY_32 = "FAKE_TEST_KEY_DO_NOT_USE_AAAAAAAA"; // 32 chars
  const FAKE_QUICKNODE_40 = "FAKE_TEST_KEY_DO_NOT_USE_AAAAAAAAAAAAAAAA"; // 40 chars
  const FAKE_DRPC_44 = "FAKE_TEST_KEY_DO_NOT_USE_AAAAAAAAAAAAAAAAAAAA"; // 44 chars

  type Case = { label: string; url: string; fakeKey?: string };

  const cases: readonly Case[] = [
    // No-secret hosts - the scrubber must not introduce false positives.
    {
      label: "TechOps proxy mainnet",
      url: "https://chain.techops.services/eth-mainnet",
    },
    {
      label: "TechOps proxy testnet",
      url: "https://chain.techops.services/base-sepolia",
    },
    {
      label: "TechOps proxy wss",
      url: "wss://chain.techops.services/arb-mainnet",
    },
    { label: "Flashbots fast", url: "https://rpc.flashbots.net/fast" },
    { label: "Flashbots sepolia", url: "https://rpc-sepolia.flashbots.net" },
    {
      label: "publicnode polygon",
      url: "https://polygon-bor-rpc.publicnode.com",
    },
    { label: "publicnode bsc", url: "https://bsc-testnet-rpc.publicnode.com" },
    { label: "arbitrum.io", url: "https://arb1.arbitrum.io/rpc" },
    {
      label: "arbitrum sepolia",
      url: "https://sepolia-rollup.arbitrum.io/rpc",
    },
    { label: "binance dataseed", url: "https://bsc-dataseed.binance.org" },
    {
      label: "polygon.technology amoy",
      url: "https://rpc-amoy.polygon.technology",
    },
    { label: "solana official mainnet", url: "https://api.mainnet.solana.com" },
    { label: "solana official devnet wss", url: "wss://api.devnet.solana.com" },
    { label: "tempo.xyz", url: "https://rpc.tempo.xyz/" },
    { label: "tempo moderato", url: "https://rpc.moderato.tempo.xyz" },
    { label: "Ankr public solana", url: "wss://rpc.ankr.com/solana" },

    // Secret-bearing hosts - must redact and must not leak the fake key.
    {
      label: "Alchemy eth-mainnet v2",
      url: `https://eth-mainnet.g.alchemy.com/v2/${FAKE_ALCHEMY_21}`,
      fakeKey: FAKE_ALCHEMY_21,
    },
    {
      label: "Alchemy avax-mainnet v2",
      url: `https://avax-mainnet.g.alchemy.com/v2/${FAKE_ALCHEMY_32}`,
      fakeKey: FAKE_ALCHEMY_32,
    },
    {
      label: "Alchemy solana mainnet v2",
      url: `https://solana-mainnet.g.alchemy.com/v2/${FAKE_ALCHEMY_21}`,
      fakeKey: FAKE_ALCHEMY_21,
    },
    {
      label: "Alchemy wss",
      url: `wss://base-mainnet.g.alchemy.com/v2/${FAKE_ALCHEMY_21}`,
      fakeKey: FAKE_ALCHEMY_21,
    },
    {
      label: "dRPC mainnet",
      url: `https://lb.drpc.live/polygon/${FAKE_DRPC_44}`,
      fakeKey: FAKE_DRPC_44,
    },
    {
      label: "dRPC testnet with dashed chain",
      url: `https://lb.drpc.live/0g-galileo-testnet/${FAKE_DRPC_44}`,
      fakeKey: FAKE_DRPC_44,
    },
    {
      label: "dRPC wss",
      url: `wss://lb.drpc.live/bsc/${FAKE_DRPC_44}`,
      fakeKey: FAKE_DRPC_44,
    },
    {
      label: "QuickNode with trailing slash",
      url: `https://twilight-prettiest-water.0g-mainnet.quiknode.pro/${FAKE_QUICKNODE_40}/`,
      fakeKey: FAKE_QUICKNODE_40,
    },
    {
      label: "QuickNode without trailing slash",
      url: `https://twilight-prettiest-water.0g-galileo.quiknode.pro/${FAKE_QUICKNODE_40}`,
      fakeKey: FAKE_QUICKNODE_40,
    },
  ];

  it.each(cases)("$label: never leaks any secret", ({ url, fakeKey }: Case) => {
    const out = scrubRpcUrls(url);
    if (fakeKey) {
      expect(out).not.toContain(fakeKey);
    } else {
      // No-secret URLs should round-trip through the scrubber unchanged.
      expect(out).toBe(url);
    }
  });

  it("scrubs all observed shapes when concatenated into one error message", () => {
    // Worst-case fixture: every secret-bearing URL pasted into a single
    // string (the kind of payload an ethers v6 error message could become
    // if multiple failovers happen back-to-back).
    const secretCases = cases.filter((c) => c.fakeKey !== undefined);
    const blob = secretCases.map((c) => c.url).join(" | ");
    const out = scrubRpcUrls(blob);
    for (const c of secretCases) {
      if (c.fakeKey) {
        expect(out).not.toContain(c.fakeKey);
      }
    }
  });
});

describe("scrubSentryEvent", () => {
  it("scrubs the exception chain, so a linked cause cannot leak a key", () => {
    // LinkedErrors flattens `cause` into extra exception.values entries, which
    // is how a viem HttpRequestError wrapping a keyed RPC URL reaches Sentry
    // even when the top-level error message is clean.
    const event = {
      exception: {
        values: [
          { value: "HTTP request failed" },
          {
            value: `URL: https://eth-mainnet.g.alchemy.com/v2/${FAKE_ALCHEMY_KEY}`,
          },
        ],
      },
    };

    scrubSentryEvent(event);

    expect(event.exception.values[1].value).not.toContain(FAKE_ALCHEMY_KEY);
    expect(event.exception.values[1].value).toContain(
      "eth-mainnet.g.alchemy.com"
    );
    expect(event.exception.values[0].value).toBe("HTTP request failed");
  });

  it("scrubs message, logentry and breadcrumbs", () => {
    const event = {
      message: `boom https://mainnet.infura.io/v3/${FAKE_INFURA_KEY}`,
      logentry: {
        message: `entry https://mainnet.infura.io/v3/${FAKE_INFURA_KEY}`,
      },
      breadcrumbs: [
        { message: `crumb https://mainnet.infura.io/v3/${FAKE_INFURA_KEY}` },
      ],
    };

    scrubSentryEvent(event);

    expect(event.message).not.toContain(FAKE_INFURA_KEY);
    expect(event.logentry.message).not.toContain(FAKE_INFURA_KEY);
    expect(event.breadcrumbs[0].message).not.toContain(FAKE_INFURA_KEY);
  });

  it("leaves an event with no free-text fields alone", () => {
    const event: Record<string, unknown> = {};
    expect(() => scrubSentryEvent(event)).not.toThrow();
    expect(event).toEqual({});
  });
});
