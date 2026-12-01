import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const sentry = vi.hoisted(() => ({
  init: vi.fn(),
  captureRouterTransitionStart: vi.fn(),
  httpIntegration: vi.fn((options: unknown) => ({ name: "Http", options })),
}));
vi.mock("@sentry/nextjs", () => sentry);

import { scrubSentryEvent } from "@/lib/rpc/scrub-sentry-event";
import { redactErrorSecrets } from "@/lib/utils/redact";

const FAKE_KEY = "FAKE_TEST_KEY_DO_NOT_USE_AAAAAAAAAAAAAAAAAAAA";
const SIGNED_TX = `0xf85f800182520894${"11".repeat(20)}80801ba0${"22".repeat(32)}a0${"33".repeat(32)}`;

function requestEvent() {
  return {
    request: {
      headers: {
        Authorization: "Payment eyJzaWduYXR1cmUiOiIweDc2In0",
        "Proxy-Authorization": "Basic abc",
        cookie: "session=abc",
        "x-api-key": "kh_secret",
        "PAYMENT-SIGNATURE": "0xsig",
        "X-PAYMENT": "eyJ4NDAyIjp0cnVlfQ",
        "x-csrf-token": "csrf",
        "x-jwt": "jwt",
        "mcp-session-id": "sess",
        "user-agent": "curl/8",
        accept: "application/json",
      },
      cookies: { session: "abc" },
    },
  };
}

function expectHeadersRedacted(headers: Record<string, string>): void {
  for (const [name, value] of Object.entries(headers)) {
    const kept = name === "user-agent" || name === "accept";
    expect(value === "[REDACTED]").toBe(!kept);
  }
}

describe("scrubSentryEvent credential headers", () => {
  it("redacts credential headers and drops cookies, keeping the rest", () => {
    const event = requestEvent();
    scrubSentryEvent(event);
    expectHeadersRedacted(event.request.headers);
    expect(event.request.cookies).toBeUndefined();
  });
});

describe("scrubSentryEvent on a transaction event", () => {
  it("redacts headers and masks provider keys in span URLs", () => {
    const url = `https://eth-mainnet.g.alchemy.com/v2/${FAKE_KEY}`;
    const event = {
      type: "transaction",
      transaction: "POST /api/execute/[...slug]",
      ...requestEvent(),
      contexts: { trace: { data: { "url.full": url } } },
      spans: [
        {
          description: `POST ${url}`,
          data: { "url.full": url, "http.url": url, "http.method": "POST" },
        },
        { description: `eth_sendRawTransaction ${SIGNED_TX}` },
      ],
    };
    scrubSentryEvent(event);
    expectHeadersRedacted(event.request.headers);
    const sent = JSON.stringify(event);
    expect(sent).not.toContain(FAKE_KEY);
    expect(sent).not.toContain(SIGNED_TX.slice(2));
    expect(event.spans[0]?.description).toContain("g.alchemy.com/v2/");
    expect(event.spans[0]?.data?.["http.method"]).toBe("POST");
  });
});

describe("scrubSentryEvent on span attributes", () => {
  it("blanks the path and query of a masked URL and redacts header attributes", () => {
    const url = `https://eth-mainnet.g.alchemy.com/v2/${FAKE_KEY}`;
    const attributes = () => ({
      "url.full": url,
      "url.path": `/v2/${FAKE_KEY}`,
      "url.query": `key=${FAKE_KEY}`,
      "http.target": `/v2/${FAKE_KEY}`,
      "http.request.header.payment_signature": "0xsig",
      "http.request.header.x_payment": "eyJ4NDAyIjp0cnVlfQ",
      "http.request.header.user_agent": "curl/8",
      "server.address": "eth-mainnet.g.alchemy.com",
    });
    const event = {
      contexts: { trace: { data: attributes() } },
      spans: [{ description: `POST ${url}`, data: attributes() }],
    };
    scrubSentryEvent(event);
    for (const data of [event.contexts.trace.data, event.spans[0]?.data]) {
      expect(JSON.stringify(data)).not.toContain(FAKE_KEY);
      expect(data?.["url.path"]).toBe("[REDACTED]");
      expect(data?.["url.query"]).toBe("[REDACTED]");
      expect(data?.["http.target"]).toBe("[REDACTED]");
      expect(data?.["http.request.header.payment_signature"]).toBe(
        "[REDACTED]"
      );
      expect(data?.["http.request.header.x_payment"]).toBe("[REDACTED]");
      expect(data?.["http.request.header.user_agent"]).toBe("curl/8");
      expect(data?.["server.address"]).toBe("eth-mainnet.g.alchemy.com");
    }
  });

  it("keeps the path of a span whose URL holds no provider key", () => {
    const event = {
      spans: [
        {
          description: "GET https://api.example.com/v1/items",
          data: {
            "url.full": "https://api.example.com/v1/items",
            "url.path": "/v1/items",
          },
        },
      ],
    };
    scrubSentryEvent(event);
    expect(event.spans[0]?.data["url.path"]).toBe("/v1/items");
  });
});

describe("scrubSentryEvent on breadcrumbs, the request, extra and contexts", () => {
  it("masks provider keys in http breadcrumb data", () => {
    const url = `https://eth-mainnet.g.alchemy.com/v2/${FAKE_KEY}`;
    const event = {
      breadcrumbs: [
        {
          category: "http",
          data: { url, method: "POST", "http.query": `key=${FAKE_KEY}` },
        },
        { category: "http", data: { URL: "https://api.example.com/v1/a" } },
        { category: "http", data: { URL: url, "url.path": `/v2/${FAKE_KEY}` } },
      ],
    };
    scrubSentryEvent(event);
    expect(JSON.stringify(event)).not.toContain(FAKE_KEY);
    expect(event.breadcrumbs[0]?.data.url).toContain("g.alchemy.com/v2/");
    expect(event.breadcrumbs[0]?.data["http.query"]).toBe("[REDACTED]");
    expect(event.breadcrumbs[0]?.data.method).toBe("POST");
    expect(event.breadcrumbs[1]?.data.URL).toBe("https://api.example.com/v1/a");
  });

  it("masks the request URL and redacts credential query and body fields", () => {
    const event = {
      request: {
        url: "https://app.keeperhub.com/api/auth/reset-password?token=abc123&lang=en",
        query_string: "token=abc123&lang=en&code=oauth&api_key=kh_1",
        data: {
          email: "a@b.c",
          password: "hunter2",
          nested: { privateKey: "0xk" },
        },
      },
    };
    scrubSentryEvent(event);
    expect(event.request.url).not.toContain("abc123");
    expect(event.request.query_string).toBe(
      "token=[REDACTED]&lang=en&code=[REDACTED]&api_key=[REDACTED]"
    );
    expect(event.request.data.email).toBe("a@b.c");
    expect(event.request.data.password).toBe("[REDACTED]");
    expect(event.request.data.nested.privateKey).toBe("[REDACTED]");
  });

  it("redacts query pairs and objects, and drops a text body whole", () => {
    const pairs = {
      request: {
        query_string: [
          ["token", "t"],
          ["page", "2"],
        ],
      },
    };
    scrubSentryEvent(pairs);
    expect(pairs.request.query_string).toEqual([
      ["token", "[REDACTED]"],
      ["page", "2"],
    ]);
    const object = { request: { query_string: { token: "t", page: "2" } } };
    scrubSentryEvent(object);
    expect(object.request.query_string).toEqual({
      token: "[REDACTED]",
      page: "2",
    });
    for (const text of [
      JSON.stringify({ otp: "123456", a: 1 }),
      "password=hunter2&remember=1",
    ]) {
      const event = { request: { data: text } };
      scrubSentryEvent(event);
      expect(event.request.data).toBe("[REDACTED-BODY]");
    }
  });

  it("masks provider URLs anywhere in extra and contexts", () => {
    const url = `https://mainnet.infura.io/v3/${FAKE_KEY}`;
    const event = {
      extra: { rpcUrl: url, nested: [{ endpoint: `POST ${url}` }] },
      contexts: { rpc: { primary: url } },
    };
    scrubSentryEvent(event);
    expect(JSON.stringify(event)).not.toContain(FAKE_KEY);
    expect(event.extra.rpcUrl).toContain("infura.io/v3/");
  });
});

describe("scrubSentryEvent on relative URLs and queries", () => {
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1In0.sig";

  it("redacts credential parameters in relative targets, descriptions and names", () => {
    const event = {
      transaction: "GET /api/auth/callback/google?code=oauthcode&state=s1",
      contexts: {
        trace: {
          data: {
            "http.target": `/api/auth/verify-email?token=${jwt}&callbackURL=/w`,
            "url.path": "/api/auth/reset-password",
          },
        },
      },
      spans: [
        {
          description: `GET /api/auth/verify-email?token=${jwt}&page=2`,
          data: {
            "http.query": `token=${jwt}&page=2`,
            "url.query": "?code=c1",
          },
        },
      ],
      breadcrumbs: [
        {
          category: "navigation",
          data: { from: "/a", to: `/reset?token=${jwt}` },
        },
      ],
    };
    scrubSentryEvent(event);
    expect(JSON.stringify(event)).not.toContain(jwt);
    expect(JSON.stringify(event)).not.toContain("oauthcode");
    expect(event.transaction).toBe(
      "GET /api/auth/callback/google?code=[REDACTED]&state=s1"
    );
    expect(event.contexts.trace.data["http.target"]).toBe(
      "/api/auth/verify-email?token=[REDACTED]&callbackURL=/w"
    );
    expect(event.contexts.trace.data["url.path"]).toBe(
      "/api/auth/reset-password"
    );
    expect(event.spans[0]?.description).toBe(
      "GET /api/auth/verify-email?token=[REDACTED]&page=2"
    );
    expect(event.spans[0]?.data["http.query"]).toBe("token=[REDACTED]&page=2");
    // The leading "?" the SDK sent is kept.
    expect(event.spans[0]?.data["url.query"]).toBe("?code=[REDACTED]");
    expect(event.breadcrumbs[0]?.data.to).toBe("/reset?token=[REDACTED]");
  });

  it("masks a provider key in a bare path and upper-case header attributes", () => {
    const event = {
      spans: [
        {
          data: {
            "http.target": `/v2/${FAKE_KEY}?page=2`,
            "HTTP.REQUEST.HEADER.AUTHORIZATION": "Bearer kh_1",
          },
        },
      ],
    };
    scrubSentryEvent(event);
    expect(JSON.stringify(event)).not.toContain(FAKE_KEY);
    expect(event.spans[0]?.data["HTTP.REQUEST.HEADER.AUTHORIZATION"]).toBe(
      "[REDACTED]"
    );
  });

  it("redacts shared and circular query and body objects once each", () => {
    // Seven references to the same object per level: about 4 * 10^7
    // visits without a seen-set at the 8-level limit.
    let wide: Record<string, unknown> = { token: "t" };
    for (let i = 0; i < 10; i += 1) {
      const level: Record<string, unknown> = {};
      for (let k = 0; k < 7; k += 1) {
        level[`k${k}`] = wide;
      }
      wide = level;
    }
    const circular: Record<string, unknown> = { password: "p" };
    circular.self = circular;
    const event = { request: { query_string: wide, data: circular } };
    const started = performance.now();
    scrubSentryEvent(event);
    // Loose bound for loaded CI runners; without the seen-set it takes many
    // seconds.
    expect(performance.now() - started).toBeLessThan(1000);
    expect(circular.password).toBe("[REDACTED]");
  });

  it("walks an object again when it is met nearer than the first time", () => {
    const shared = { inner: { password: "p" } };
    let deep: Record<string, unknown> = { shared };
    for (let i = 0; i < 6; i += 1) {
      deep = { next: deep };
    }
    // Through `a` it is met at the depth limit (8), so its children are not
    // walked; through `z` it is met at depth 1 and must be walked again.
    const event = { request: { data: { a: deep, z: shared } } };
    scrubSentryEvent(event);
    expect(shared.inner.password).toBe("[REDACTED]");
  });

  it("runs every pass even when one of them throws", () => {
    const url = `https://eth-mainnet.g.alchemy.com/v2/${FAKE_KEY}`;
    const event = {
      ...requestEvent(),
      breadcrumbs: [{ data: { url } }],
      spans: [
        { description: `POST ${url}`, data: { "url.path": `/v2/${FAKE_KEY}` } },
      ],
    };
    // The request pass throws on reading the query.
    Object.defineProperty(event.request, "query_string", {
      enumerable: true,
      get() {
        throw new Error("boom");
      },
    });
    scrubSentryEvent(event);
    expectHeadersRedacted(event.request.headers);
    expect(event.spans[0]?.data["url.path"]).toBe("[REDACTED]");
    expect(event.breadcrumbs[0]?.data.url).not.toContain(FAKE_KEY);
  });
});

describe("scrubSentryEvent on queries in any text", () => {
  const leak = "/reset-password?token=X1secret";

  it("redacts relative queries in every text field and the sweep", () => {
    const event = {
      message: `GET ${leak}`,
      logentry: { message: `failed at ${leak}` },
      exception: { values: [{ value: `fetch ${leak} failed` }] },
      breadcrumbs: [
        {
          category: "console",
          message: "GET /reset?token=X1secret",
          data: { arguments: [`GET ${leak}`] },
        },
      ],
      tags: { url: leak },
      extra: { path: leak },
      contexts: { page: { href: leak } },
    };
    scrubSentryEvent(event);
    expect(JSON.stringify(event)).not.toContain("X1secret");
    expect(event.message).toBe("GET /reset-password?token=[REDACTED]");
    expect(event.tags.url).toBe("/reset-password?token=[REDACTED]");
  });

  it("finds queries after quotes, url=, a method, with no path or no slash", () => {
    for (const text of [
      `"/r?token=X1secret"`,
      "url=/r?token=X1secret",
      "GET:/r?token=X1secret",
      "?token=X1secret",
      "reset?token=X1secret",
      "/r?a=1;token=X1secret",
      "/r?%74oken=X1secret",
    ]) {
      const event = { message: text };
      scrubSentryEvent(event);
      expect(event.message).not.toContain("X1secret");
    }
  });

  it("masks fragments in absolute and relative URLs and http.fragment", () => {
    const event = {
      message: "redirect to https://app.example.com/cb#token=X1secret",
      breadcrumbs: [
        { category: "navigation", data: { to: "/cb#access_token=X1secret" } },
      ],
      spans: [{ data: { "http.fragment": "access_token=X1secret" } }],
    };
    scrubSentryEvent(event);
    expect(JSON.stringify(event)).not.toContain("X1secret");
    // The host and path stay; the fragment form is the URL scrubber's.
    expect(event.message).toMatch(
      /^redirect to https:\/\/app\.example\.com\/cb#/
    );
    expect(event.breadcrumbs[0]?.data.to).toBe("/cb#access_token=[REDACTED]");
  });
});

describe("credential names", () => {
  const ADDRESS = `0x${"ab".repeat(20)}`;
  const HASH = `0x${"cd".repeat(32)}`;
  const redacted = [
    "token",
    "accessToken",
    "accesstoken",
    "APIToken",
    "refresh_token",
    "refreshtoken",
    "idtoken",
    "sessiontoken",
    "authkey",
    "api_key",
    "x-api-key",
    "client_secret",
    "privateKey",
    "password",
    "passphrase",
    "mnemonic",
    "pwd",
    "code",
    "authCode",
    "auth_code",
    "otp_code",
    "totpCode",
    "backupCode",
    "backupCodes",
    "code_verifier",
    "id_token_hint",
    "token_hash",
    "sid",
    "sessionId",
    "session_id",
    "sessionid",
    "token2",
    "authToken2",
    "accessTokens",
    "tokens",
    "authTokens",
    "token_value",
    "xauthtoken",
    "Authorization",
    "PAYMENT-SIGNATURE",
    "a[token]",
    // A mixed letters-and-digits value under a code name, an address-only rule.
    "statusCode",
    "sellToken",
  ];
  const kept = [
    "tokenAddress",
    "tokenId",
    "tokenSymbol",
    "tokenDecimals",
    "keyId",
    "publicKey",
    "poolKey",
    "chainId",
    "txHash",
    "callbackUrl",
    "page",
    // Credential words count only as whole name parts.
    "keyword",
    "author",
    "opcode",
  ];

  it.each(redacted)("redacts %s", (name) => {
    const event = { message: `/r?${name}=V1&page=2` };
    scrubSentryEvent(event);
    expect(event.message).toBe(`/r?${name}=[REDACTED]&page=2`);
  });

  it.each(kept)("keeps %s", (name) => {
    const event = { message: `/r?${name}=V1` };
    scrubSentryEvent(event);
    expect(event.message).toBe(`/r?${name}=V1`);
  });

  it("keeps public addresses, hashes and ethers codes under credential names", () => {
    for (const text of [
      `/r?token=${ADDRESS}`,
      `/r?sellToken=${ADDRESS}`,
      "/r?code=INSUFFICIENT_FUNDS",
      "/r?code=CALL_EXCEPTION",
      "/r?statusCode=500",
      "/r?code=-32000",
    ]) {
      const event = { message: text };
      scrubSentryEvent(event);
      expect(event.message).toBe(text);
    }
    const lower = { message: "/r?code=abc123&token=0x1234" };
    scrubSentryEvent(lower);
    expect(lower.message).toBe("/r?code=[REDACTED]&token=[REDACTED]");
    const fields = {
      extra: {
        feeToken: ADDRESS,
        apiKey: "S",
        topicHash: HASH,
        sessionId: "s",
      },
    };
    scrubSentryEvent(fields);
    expect(fields.extra).toEqual({
      feeToken: ADDRESS,
      apiKey: "[REDACTED]",
      topicHash: HASH,
      // A session row id in extra is readable; in a URL query it is not.
      sessionId: "s",
    });
  });

  it("redacts credential headers by any credential or sign-on word", () => {
    const names = [
      "x-csrftoken",
      "x-hub-signature-256",
      "x-signature-ed25519",
      "cf-access-jwt-assertion",
      "x-auth-token-v2",
      "x-amzn-oidc-accesstoken",
      "x-goog-iap-jwt-assertion",
      "mcp-session-id",
      "x-xsrf-token",
      "x-sso-user",
      "x-saml-assertion",
      "x-identity",
    ];
    const headers = Object.fromEntries(
      [...names, "user-agent"].map((name) => [name, "S"])
    );
    const event = { request: { headers } };
    scrubSentryEvent(event);
    for (const name of names) {
      expect(event.request.headers[name]).toBe("[REDACTED]");
    }
    expect(event.request.headers["user-agent"]).toBe("S");
  });

  it("redacts a key-shaped sessionId in an SSE query", () => {
    const event = {
      message: "GET /mcp/sse?sessionId=Zx9kQ2mP7vR4tL8wYc failed",
    };
    scrubSentryEvent(event);
    expect(event.message).toBe("GET /mcp/sse?sessionId=[REDACTED] failed");
  });
});

describe("hex values and codes under credential names", () => {
  const ADDRESS = `0x${"ab".repeat(20)}`;
  const HASH = `0x${"cd".repeat(32)}`;
  const names = [
    "privateKey",
    "signerKey",
    "secret",
    "apikey",
    "sig",
    "sessionSecret",
    "password",
  ];

  it.each(names)("redacts %s holding a key-shaped or address value", (name) => {
    for (const value of [HASH, ADDRESS]) {
      const event = {
        message: `/r?${name}=${value} and {"${name}":"${value}"}`,
        request: {
          query_string: `${name}=${value}`,
          data: { [name]: value },
        },
        extra: { [name]: value },
        contexts: { wallet: { [name]: value } },
      };
      scrubSentryEvent(event);
      expect(JSON.stringify(event)).not.toContain(value);
    }
  });

  it("keeps an address only under a name whose one credential word is token", () => {
    const event = {
      extra: {
        token: ADDRESS,
        feeToken: ADDRESS,
        tokenKey: ADDRESS,
        sellToken: HASH,
      },
    };
    scrubSentryEvent(event);
    expect(event.extra).toEqual({
      token: ADDRESS,
      feeToken: ADDRESS,
      tokenKey: "[REDACTED]",
      // A 0x + 64 hex value could be a private key: never kept.
      sellToken: "[REDACTED]",
    });
  });

  it("keeps only known error codes under code names", () => {
    const event = {
      message:
        '?code=SECRETOTP {"secret":"ABC_DEF"} code: 123456 {"otp":123456}',
      extra: {
        rpc: { code: -32_000 },
        http: { statusCode: 500 },
        ethers: { code: "CALL_EXCEPTION" },
        mfa: { code: 123_456 },
      },
    };
    scrubSentryEvent(event);
    expect(event.message).toBe(
      '?code=[REDACTED] {"secret":"[REDACTED]"} code: [REDACTED] {"otp":[REDACTED]}'
    );
    expect(event.extra).toEqual({
      rpc: { code: -32_000 },
      http: { statusCode: 500 },
      ethers: { code: "CALL_EXCEPTION" },
      mfa: { code: "[REDACTED]" },
    });
    const kept = {
      message: 'code: -32000, statusCode: 500, code: "CALL_EXCEPTION"',
    };
    scrubSentryEvent(kept);
    expect(kept.message).toBe(
      'code: -32000, statusCode: 500, code: "CALL_EXCEPTION"'
    );
  });
});

describe("credential name parts and kept names", () => {
  it.each([
    "side",
    "sidebar",
    "inside",
    "residual",
    "signal",
    "design",
    "passenger",
    "compass",
    "upkeepId",
    "decodedError",
    "decoded",
    "encodedData",
    "bytecode",
    "token_address",
    "authority",
    "tokenName",
    "tokenIds",
    "tokenAmount",
    "tokenIn",
  ])("keeps %s", (name) => {
    const event = { message: `/r?${name}=V1` };
    scrubSentryEvent(event);
    expect(event.message).toBe(`/r?${name}=V1`);
  });

  it.each([
    "sid",
    "pk",
    "PK",
    "deployerPk",
    "signer_pk",
    "sig",
    "pass",
    "hmac",
    "x_hmac",
    // Their real value is 64 hex, which is never kept: not on the list.
    "keyHash",
    "codeHash",
  ])("redacts %s", (name) => {
    const event = { message: `/r?${name}=V1` };
    scrubSentryEvent(event);
    expect(event.message).toBe(`/r?${name}=[REDACTED]`);
  });

  it("redacts x-sid, x-pk, x-hmac and x-sig headers", () => {
    const headers = {
      "x-sid": "S",
      "x-pk": "S",
      "x-hmac": "S",
      "x-sig": "S",
      "x-side": "K",
    };
    const event = { request: { headers } };
    scrubSentryEvent(event);
    expect(event.request.headers).toEqual({
      "x-sid": "[REDACTED]",
      "x-pk": "[REDACTED]",
      "x-hmac": "[REDACTED]",
      "x-sig": "[REDACTED]",
      "x-side": "K",
    });
  });
});

describe("scrubSentryEvent on free-text credentials", () => {
  it.each([
    // The scheme is kept, as redactErrorSecrets keeps it.
    ["Authorization: Bearer abc.def.ghi", "Authorization: Bearer [REDACTED]"],
    ["authorization=Basic dXNlcjpwYXNz", "authorization=Basic [REDACTED]"],
    ["Authorization: Payment eyJ0eCI6IjB4NzYifQ", "Authorization: [REDACTED]"],
    ["authorization: Bearer: abc", "authorization: [REDACTED]"],
    [
      "Authorization: AWS4-HMAC-SHA256 Credential=AKID/20261130/us-east-1/s3/aws4_request, SignedHeaders=host, Signature=abc123\nnext",
      "Authorization: AWS4-HMAC-SHA256 [REDACTED]\nnext",
    ],
    [
      "sent bearer abcdef123456 to the node",
      "sent bearer [REDACTED] to the node",
    ],
    // The pattern redactErrorSecrets uses: any word after "bearer".
    ["the bearer of bad news", "the bearer [REDACTED] bad news"],
    [
      'body {"apiKey":"S1","name":"n"}',
      'body {"apiKey":"[REDACTED]","name":"n"}',
    ],
    ['{"token": "S2"}', '{"token": "[REDACTED]"}'],
    ["{ apiKey: 'S3' }", "{ apiKey: '[REDACTED]' }"],
    ["{'apiKey':'S4'}", "{'apiKey':'[REDACTED]'}"],
    ['apiKey: "S5"', 'apiKey: "[REDACTED]"'],
    ['body={\\"apiKey\\":\\"S6\\"}', 'body={\\"apiKey\\":\\"[REDACTED]\\"}'],
    [`{"password":"${"x".repeat(5000)}"}`, '{"password":"[REDACTED]"}'],
    [
      `{"tokenAddress":"0x${"ab".repeat(20)}"}`,
      `{"tokenAddress":"0x${"ab".repeat(20)}"}`,
    ],
    ["/r?password=[SECRET]&a=1", "/r?password=[REDACTED]&a=1"],
    ["/r?password=(SECRET)&a=1", "/r?password=[REDACTED]&a=1"],
    ["/r?password={a:[b]}", "/r?password=[REDACTED]"],
  ])("%s", (input, expected) => {
    const event = { message: input };
    scrubSentryEvent(event);
    expect(event.message).toBe(expected);
  });
});

describe("credential patterns shared with redactErrorSecrets", () => {
  const SLACK =
    "https://hooks.slack.com/services/T0000/B0000/FAKEslackTOKENdoNOTuse";
  const TELEGRAM =
    "https://api.telegram.org/bot123456789:FAKE_TELEGRAM_TOKEN_DO_NOT_USE_AAAA/sendMessage";

  it("masks Slack and Telegram webhook URLs in a message", () => {
    const event = {
      message: `post ${SLACK} failed`,
      exception: { values: [{ value: `send ${TELEGRAM} failed` }] },
    };
    scrubSentryEvent(event);
    expect(event.message).toBe("post [REDACTED-URL] failed");
    expect(event.exception.values[0]?.value).toBe("send [REDACTED-URL] failed");
  });

  it("masks a Digest response and a bare Telegram bot token", () => {
    const event = {
      message:
        'Authorization: Digest username="bob", response="6629fae49393a053"\nbot 123456789:FAKE_TELEGRAM_TOKEN_DO_NOT_USE_AAAA',
    };
    scrubSentryEvent(event);
    expect(event.message).not.toContain("6629fae49393a053");
    expect(event.message).not.toContain("FAKE_TELEGRAM_TOKEN");
    expect(event.message).toMatch(/^Authorization: /);
  });

  it("redacts the fields redactSensitiveData redacts", () => {
    const extra = {
      cardNumber: "4111111111111111",
      databaseUrl: "postgres://db.internal/app",
      fromEmail: "ops@example.com",
      cvv: "123",
      name: "kept",
    };
    scrubSentryEvent({ extra });
    expect(extra).toEqual({
      cardNumber: "[REDACTED]",
      databaseUrl: "[REDACTED]",
      fromEmail: "[REDACTED]",
      cvv: "[REDACTED]",
      name: "kept",
    });
  });
});

describe("extra and contexts names that are not credentials", () => {
  it("keeps listed ids, idempotency keys and words that only contain otp", () => {
    const names = {
      apiKeyId: "k1",
      paymentId: "p1",
      tokenID: "t1",
      idempotency_key: "i1",
      footprint: "f1",
    };
    const event = { extra: { ...names }, contexts: { run: { ...names } } };
    scrubSentryEvent(event);
    expect(event.extra).toEqual(names);
    expect(event.contexts.run).toEqual(names);
  });

  it("still redacts otp as a name part, and session secrets", () => {
    const extra = {
      otp: "123456",
      otpCode: "123456",
      totp: "123456",
      mfa_otp: "123456",
      session: "s",
      sessionToken: "s",
    };
    scrubSentryEvent({ extra });
    for (const value of Object.values(extra)) {
      expect(value).toBe("[REDACTED]");
    }
  });
});

describe("one name check: a fixed list of readable names", () => {
  const HEX = "ab".repeat(32);
  const WORDS =
    "abandon ability able about above absent absorb abstract absurd abuse access accident";

  it("keeps listed names, booleans, null and error codes", () => {
    const fields = {
      set_cookie_count: "0",
      has_get_set_cookie: "true",
      credential_type: "oauth",
      paymentStatus: "settled",
      sessionCount: 3,
      apiKeyId: "kh01hx9ab2cd3ef4gh5ij",
      has_auth: false,
      token_value: null,
      code: "expired",
      errorCode: 1020,
      error_code: "invalid_api_key",
      reasonCode: "RATE_LIMITED",
    };
    const event = { extra: { ...fields }, contexts: { run: { ...fields } } };
    scrubSentryEvent(event);
    expect(event.extra).toEqual(fields);
    expect(event.contexts.run).toEqual(fields);
  });

  it("redacts every other credential-word name, and keys under listed ones", () => {
    const extra = {
      privateKeyId: HEX,
      privateKeyHex: `0x${HEX}`,
      sessionId: HEX,
      session_id: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJlMTIz",
      credentialStatus: HEX,
      passwordStatus: "hunter2",
      passwordId: "hunter2",
      key_type: HEX,
      verificationCode: "1234",
      resetCode: 4321,
      inviteCode: "welcomefriend",
      recoveryCode: WORDS,
      mysecretvalue: "x",
      dbpasswordhash: "x",
      gcpcredentialsjson: "{}",
      apiKeyId: "sk_live_abcdef0123456789",
      paymentStatus: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJlMTIz",
      sessionCount: HEX,
      code: "123456",
    };
    scrubSentryEvent({ extra });
    for (const [name, value] of Object.entries(extra)) {
      expect(value, name).toBe("[REDACTED]");
    }
  });

  it("keeps session row ids and the key type, but not in a URL query", () => {
    const fields = {
      sessionId: "kh01hx9ab2cd3ef4gh5ij",
      session_id: "sess_Ab3dE6gH9jK2mN5pQ8sT1v",
      target_session_id: "3f2a6c1e-9b7d-4e2a-8c1f-5d6e7f8a9b0c",
      key_type: "API_KEY_CURVE_SECP256K1",
    };
    const event = {
      extra: { ...fields },
      message: "sessionId: kh01hx9ab2cd3ef4gh5ij",
    };
    scrubSentryEvent(event);
    expect(event.extra).toEqual(fields);
    expect(event.message).toBe("sessionId: kh01hx9ab2cd3ef4gh5ij");
    for (const text of [
      "GET /mcp/sse?sessionId=kh01hx9ab2cd3ef4gh5ij failed",
      "see https://app.example.com/mcp?session_id=abc123 now",
    ]) {
      const queried = { message: text };
      scrubSentryEvent(queried);
      expect(queried.message).not.toMatch(/kh01hx9ab2cd3ef4gh5ij|abc123/);
    }
    // One-part "sessionid" is a session cookie name, and headers carry it.
    const cookie = { extra: { sessionid: "s3cr3tsessionvalue" } };
    scrubSentryEvent(cookie);
    expect(cookie.extra.sessionid).toBe("[REDACTED]");
    const headers = { "session-id": "abc" };
    scrubSentryEvent({ request: { headers } });
    expect(headers["session-id"]).toBe("[REDACTED]");
  });

  it("redacts provider keys, Stripe and webhook secrets and PEM blocks under kept names", () => {
    const extra = {
      contractKey: "sk-proj-abcdefghijklmnop1234",
      paymentId: "pi_3Abc123_secret_Zk38xQa9mPq7",
      apiKeyId: "whsec_abcdef0123456789",
      credentialType: "-----BEGIN PRIVATE KEY-----MIIEv",
    };
    scrubSentryEvent({ extra });
    for (const [name, value] of Object.entries(extra)) {
      expect(value, name).toBe("[REDACTED]");
    }
    const headers = { "Idempotency-Key": "sk-ant-api03-abcdefghijklmnop" };
    scrubSentryEvent({ request: { headers } });
    expect(headers["Idempotency-Key"]).toBe("[REDACTED]");
  });

  it("checks a kept value for a key after trimming it, in any case", () => {
    const extra = {
      key_type: " sk-proj-abcdefghijklmnop1234",
      contractKey: "\tsk-proj-abcdefghijklmnop1234",
      sessionId: " eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJlMTIz",
      paymentId: "WHSEC_abcdef0123456789",
    };
    scrubSentryEvent({ extra });
    for (const [name, value] of Object.entries(extra)) {
      expect(value, name).toBe("[REDACTED]");
    }
  });

  it("finds a key anywhere in a kept value, at a token boundary", () => {
    const key = `sk-proj-${"a1B2c3D4e5".repeat(2)}`;
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJlMTIz";
    const extra = {
      key_type: `\u200B${key}`,
      credentialType: `\u0085${key}`,
      keyVersion: `"${key}"`,
      contractKey: `Bearer ${key}`,
      sessionId: `\u200B${jwt}`,
      paymentId: `x ${"ab".repeat(32)} y`,
    };
    scrubSentryEvent({ extra });
    for (const [name, value] of Object.entries(extra)) {
      expect(value, name).toBe("[REDACTED]");
    }
  });

  it("finds a key behind an escaped separator, also in a query", () => {
    const key = `sk-proj-${"a1B2c3D4e5".repeat(2)}`;
    const hex = "ab".repeat(32);
    const extra = {
      key_type: `Bearer%20${key}`,
      credentialType: `key%3D${key}`,
      keyVersion: `%22${key}%22`,
      contractKey: `\\n${key}`,
      paymentId: `pk%20${hex}`,
      apiKeyId: `\\n${hex}`,
      credentialId: `%220x${hex}%22`,
      authResult: `token%20ghp_${"Zx9kQ2mP7v".repeat(2)}`,
    };
    scrubSentryEvent({ extra });
    for (const [name, value] of Object.entries(extra)) {
      expect(value, name).toBe("[REDACTED]");
    }
    const query = { message: `/r?key_type=Bearer%20${key}&page=2` };
    scrubSentryEvent(query);
    expect(query.message).toBe("/r?key_type=[REDACTED]&page=2");
    const headers = { "Idempotency-Key": `Bearer%20${key}` };
    scrubSentryEvent({ request: { headers } });
    expect(headers["Idempotency-Key"]).toBe("[REDACTED]");
  });

  it("finds a long key glued to _ or -", () => {
    const tail = "a1B2c3D4e5".repeat(2);
    const extra = {
      key_type: `x_sk-proj-${tail}`,
      credentialType: `x-sk-proj-${tail}`,
      keyVersion: `openai_sk-${tail}`,
      contractKey: `_${"ab".repeat(32)}`,
    };
    scrubSentryEvent({ extra });
    for (const [name, value] of Object.entries(extra)) {
      expect(value, name).toBe("[REDACTED]");
    }
  });

  it("keeps dotted names, bare prefixes and words that look like key parts", () => {
    const fields = {
      contract_key: "com.keeperhub.workflows.executor",
      key_type: "Region ASIA unavailable",
      credential_type: "pk_users",
      keyVersion: "kh_default",
      auth_result: "Bridged ASIA Coin",
    };
    const event = { extra: { ...fields } };
    scrubSentryEvent(event);
    expect(event.extra).toEqual(fields);
    // Three dotted 8+ character parts read as a JWT: pinned as redacted.
    const host = { extra: { contract_key: "api-staging.keeperhub.internal" } };
    scrubSentryEvent(host);
    expect(host.extra.contract_key).toBe("[REDACTED]");
    // A real AWS key id is still caught.
    const aws = { extra: { key_type: "AKIAIOSFODNN7EXAMPLE" } };
    scrubSentryEvent(aws);
    expect(aws.extra.key_type).toBe("[REDACTED]");
  });

  it("keeps ids, key types and hashes that only look like key parts", () => {
    const fields = {
      sessionId: "sess_Ab3dE6gH9jK2mN5pQ8sT1v",
      session_id: "kh01hx9ab2cd3ef4gh5ij",
      target_session_id: "3f2a6c1e-9b7d-4e2a-8c1f-5d6e7f8a9b0c",
      key_type: "API_KEY_CURVE_SECP256K1",
      credential_type: "task_sk-like",
      contract_key: "risk_eyJ_flag",
      txHash: `0x${"cd".repeat(32)}`,
      code: "invalid_api_key",
    };
    const event = { extra: { ...fields } };
    scrubSentryEvent(event);
    expect(event.extra).toEqual(fields);
    // A kept name matches whole: "sessionId2" is not on the list.
    const numbered = { extra: { sessionId2: "s" } };
    scrubSentryEvent(numbered);
    expect(numbered.extra.sessionId2).toBe("[REDACTED]");
  });

  it("redacts a quoted Authorization value with a token after the mask", () => {
    const event = {
      message: 'authorization: "Bearer [REDACTED] Zk38xQa9mPq7"',
    };
    scrubSentryEvent(event);
    expect(event.message).toBe('authorization: "[REDACTED]"');
  });

  it("keeps a word code in a JSON body but not in a query", () => {
    const event = { message: '?code=expired {"code":"expired"}' };
    scrubSentryEvent(event);
    expect(event.message).toBe('?code=[REDACTED] {"code":"expired"}');
  });

  it("keeps the idempotency-key header, redacts session headers", () => {
    const headers = {
      "idempotency-key": "idem-1",
      "mcp-session-id": "S",
      "x-api-key": "S",
    };
    scrubSentryEvent({ request: { headers } });
    expect(headers).toEqual({
      "idempotency-key": "idem-1",
      "mcp-session-id": "[REDACTED]",
      "x-api-key": "[REDACTED]",
    });
    const keyed = { "Idempotency-Key": "sk_live_abcdef0123456789" };
    scrubSentryEvent({ request: { headers: keyed } });
    expect(keyed["Idempotency-Key"]).toBe("[REDACTED]");
  });

  it("checks the keys of a JSON object after a weak name one by one", () => {
    for (const [input, expected] of [
      [
        'Unauthorized: {"error":"invalid_api_key","message":"Invalid API key provided"}',
        'Unauthorized: {"error":"invalid_api_key","message":"Invalid API key provided"}',
      ],
      [
        'x402 payment: {"error":"insufficient_funds","signature":"0xabc123def456"}',
        'x402 payment: {"error":"insufficient_funds","signature":"[REDACTED]"}',
      ],
      ['session: {"expired":true}', 'session: {"expired":true}'],
      ['session: {"token":"Zx9kQ2mP7vR4"}', 'session: {"token":"[REDACTED]"}'],
      [
        'payment: [{"amount":"1","secret":"S"}]',
        'payment: [{"amount":"1","secret":"[REDACTED]"}]',
      ],
      ['tokens: ["ya29.abc", "ya29.def"]', "tokens: [REDACTED]"],
      ["session: {token: abc, password: hunter2}", "session: [REDACTED]"],
      ["session: Set(1) {'tok'}", "session: [REDACTED]"],
      ["session: Session { id: 'Zx9kQ2mP7vR4' } x", "session: [REDACTED] x"],
      ['auth: [{"a":1}, "Zk38xQa9mP"]', "auth: [REDACTED]"],
      [
        "session: { token: 'Zx9kQ2mP7vR4', expired: true }",
        "session: { token: '[REDACTED]', expired: true }",
      ],
      ['password: {"value":"hunter2"}', "password: [REDACTED]"],
    ]) {
      const event = { message: input };
      scrubSentryEvent(event);
      expect(event.message).toBe(expected);
    }
  });

  it("redacts a list whose items are not all masked by the shared pattern", () => {
    const event = { message: 'authorization=["Basic a", "Zk38xQa9mP"]' };
    scrubSentryEvent(event);
    expect(event.message).toBe("authorization=[REDACTED]");
  });

  it("writes Authorization the way redactErrorSecrets does", () => {
    for (const text of [
      "Authorization: Bearer abc.def.ghi",
      "authorization=Basic dXNlcjpwYXNz",
      "Authorization: AWS4-HMAC-SHA256 Credential=AKID/1, Signature=abc\nnext",
      'Authorization: Digest username="bob", response="6629fae4"\nnext',
      '{"authorization":"Bearer abc.def"}',
      'authorization: ["Token abc"]',
      '{"Authorization":["Bearer abc"]}',
    ]) {
      const event = { message: text };
      scrubSentryEvent(event);
      expect(event.message).toBe(redactErrorSecrets(text));
    }
  });
});

describe("stack frame source lines", () => {
  it("leaves context_line, pre_context and post_context as they are", () => {
    const frame = {
      filename: "app:///_next/server/chunks/ssr/route.js",
      context_line: "const apiKey = getKey();",
      pre_context: ["const token = process.env.TOKEN;", "password = x;"],
      post_context: ["send({ secret: apiKey });"],
    };
    const before = structuredClone(frame);
    const event = {
      exception: {
        values: [{ value: "boom", stacktrace: { frames: [frame] } }],
      },
    };
    scrubSentryEvent(event);
    expect(frame).toEqual(before);
  });

  it("skips source lines only inside stack frames", () => {
    const url = `https://eth-mainnet.g.alchemy.com/v2/${FAKE_KEY}`;
    const threadFrame = { context_line: "const apiKey = getKey();" };
    const event = {
      extra: {
        context_line: url,
        nested: { context_line: url, pre_context: [url] },
      },
      threads: { values: [{ stacktrace: { frames: [threadFrame] } }] },
    };
    scrubSentryEvent(event);
    expect(JSON.stringify(event.extra)).not.toContain(FAKE_KEY);
    expect(threadFrame.context_line).toBe("const apiKey = getKey();");
  });

  it("keeps the host of node_modules @scope frame paths", () => {
    const app =
      "app:///_next/server/chunks/ssr/node_modules_@noble_curves_esm_abstract_weierstrass_1a2b3c.js";
    const file = "file:///srv/app/node_modules/@scope/pkg/index.js";
    const frames = [
      { filename: app, abs_path: app },
      { filename: file, abs_path: file },
    ];
    scrubSentryEvent({
      exception: { values: [{ value: "boom", stacktrace: { frames } }] },
    });
    expect(frames).toEqual([
      { filename: app, abs_path: app },
      { filename: file, abs_path: file },
    ]);
  });
});

describe("scrubSentryEvent on nested, quoted and encoded queries", () => {
  it.each([
    [
      "/login?callbackUrl=/reset?token=S1",
      "/login?callbackUrl=/reset?token=[REDACTED]",
    ],
    ["/a?x=1?token=S2", "/a?x=1?token=[REDACTED]"],
    ["GET /cb?next=/reset?token=S3", "GET /cb?next=/reset?token=[REDACTED]"],
    ['/r?token="S4 x" then', "/r?token=[REDACTED] then"],
    ['/r?token="a&b"&page=2', "/r?token=[REDACTED]&page=2"],
    [`/r?token="${"x".repeat(400)}" then`, "/r?token=[REDACTED] then"],
    ['/r?token="unclosed secret', "/r?token=[REDACTED]"],
    ["?redirect=%252Fcb%253Ftoken%253DSECRET", "?redirect=[REDACTED]"],
    ['/r?token="S4" then', "/r?token=[REDACTED] then"],
    ["/r?token='S5' then", "/r?token=[REDACTED] then"],
    ["/r?a=1&token=S6), then", "/r?a=1&token=[REDACTED]), then"],
    ["[/r?token=S7]", "[/r?token=[REDACTED]]"],
    ["{/r?token=S8}", "{/r?token=[REDACTED]}"],
    ["/r?token=S9,next", "/r?token=[REDACTED],next"],
    ["/login?next=%2Freset%3Ftoken%3DS10", "/login?next=[REDACTED]"],
    ["?%2574oken=S11", "?%2574oken=[REDACTED]"],
    ["url=/r?x=<S12>&token=S13", "url=/r?x=<S12>&token=[REDACTED]"],
  ])("%s", (input, expected) => {
    const event = { message: input };
    scrubSentryEvent(event);
    expect(event.message).toBe(expected);
  });

  it("redacts url.fragment like a query", () => {
    const event = {
      spans: [{ data: { "url.fragment": "access_token=S14&state=s" } }],
    };
    scrubSentryEvent(event);
    expect(event.spans[0]?.data["url.fragment"]).toBe(
      "access_token=[REDACTED]&state=s"
    );
  });
});

describe("scrubSentryEvent robustness and object fields", () => {
  it("never throws on a non-string message or exception value", () => {
    for (const odd of [42, { text: "/r?token=S15" }]) {
      const event = {
        message: odd,
        logentry: { message: odd },
        exception: { values: [{ value: odd }] },
        ...requestEvent(),
      } as unknown as Parameters<typeof scrubSentryEvent>[0];
      expect(() => scrubSentryEvent(event)).not.toThrow();
      expectHeadersRedacted(
        (event as unknown as ReturnType<typeof requestEvent>).request.headers
      );
    }
  });

  it("redacts credential-named fields in extra and contexts objects", () => {
    const event = {
      extra: { apiKey: "S16", note: "kept" },
      contexts: { rpc: { password: "S17", chainId: 1 } },
    };
    scrubSentryEvent(event);
    expect(event.extra).toEqual({ apiKey: "[REDACTED]", note: "kept" });
    expect(event.contexts.rpc).toEqual({ password: "[REDACTED]", chainId: 1 });
  });
});

// "?a=" wrapped in percent-encoding again and again, about `size` long.
function nestedEncoding(size: number): string {
  let text = "token=x";
  while (text.length < size) {
    text = `?a=${encodeURIComponent(text)}`;
  }
  return text;
}

describe("codes, numbers, hex, brackets and signatures", () => {
  const HEX64 = `0x${"ef".repeat(32)}`;

  it.each([
    ["errorCode", "123456"],
    ["errorCode", '"SECRET"'],
    ["errorCode", `"${HEX64}"`],
    ["code", "123456"],
    ["code", '"SECRETOTP"'],
    ["code", '"23505"'],
    ["code", '"P2002"'],
  ])("redacts %s: %s", (name, value) => {
    const event = { message: `{"${name}":${value}}` };
    scrubSentryEvent(event);
    expect(event.message).not.toContain(value.replaceAll('"', ""));
  });

  it.each([
    ["errorCode", '"CALL_EXCEPTION"'],
    ["errorCode", "429"],
    ["errorCode", "-32000"],
    ["code", '"ECONNREFUSED"'],
    ["code", '"ETIMEDOUT"'],
    ["code", '"ERR_INVALID_ARG_TYPE"'],
    ["code", '"UND_ERR_CONNECT_TIMEOUT"'],
    ["code", "3"],
    ["code", "4001"],
    ["statusCode", "503"],
  ])("keeps %s: %s", (name, value) => {
    const text = `{"${name}":${value}}`;
    const event = {
      message: text,
      extra: { e: { [name]: JSON.parse(value) } },
    };
    scrubSentryEvent(event);
    expect(event.message).toBe(text);
    expect(event.extra.e[name]).toBe(JSON.parse(value));
  });

  it("redacts long numbers and BigInt under credential names", () => {
    const event = {
      message: `{"secret":${"9".repeat(35)},"pk":${"1".repeat(78)}} privateKey: 1234567n`,
    };
    scrubSentryEvent(event);
    expect(event.message).toBe(
      '{"secret":[REDACTED],"pk":[REDACTED]} privateKey: [REDACTED]'
    );
  });

  it("redacts an unquoted 0x + 64 hex after a credential name", () => {
    const event = {
      message: `PRIVATE_KEY=${HEX64} privateKey: ${HEX64} {"privateKey": ${HEX64}} txHash=${HEX64}`,
    };
    scrubSentryEvent(event);
    expect(event.message).toBe(
      `PRIVATE_KEY=[REDACTED] privateKey: [REDACTED] {"privateKey": [REDACTED]} txHash=${HEX64}`
    );
  });

  it("redacts array and object values through their closing bracket", () => {
    const event = {
      message: `{"privateKeys":["${HEX64}", "0x1"],"next":1} {"privateKey":{"hex":"${HEX64}"}} { mnemonic: [ 'w1', 'S' ] } {"apiKey":["S"]}`,
    };
    scrubSentryEvent(event);
    expect(event.message).toBe(
      '{"privateKeys":[REDACTED],"next":1} {"privateKey":[REDACTED]} { mnemonic: [REDACTED] } {"apiKey":[REDACTED]}'
    );
    const unclosed = { message: '{"secret":["a", "b"\nnext line' };
    scrubSentryEvent(unclosed);
    // Unclosed: redacted to the end of the text (fails closed).
    expect(unclosed.message).toBe('{"secret":[REDACTED]');
  });

  it("redacts backtick values and Authorization inside an array", () => {
    const event = {
      message: "{ apiKey: `S1` } authorization: [ 'Basic dXNlcjpwYXNz' ]",
    };
    scrubSentryEvent(event);
    // The shared pattern keeps the scheme in a list, as redactErrorSecrets.
    expect(event.message).toBe(
      "{ apiKey: `[REDACTED]` } authorization: [ 'Basic [REDACTED]' ]"
    );
  });

  it("keeps a Solidity signature under a signature name, not a hex one", () => {
    const event = {
      message:
        '{"signature":"Error(string)","functionSignature":"transfer(address,uint256)"}',
      extra: {
        verification: { signature: "0xabcdef0123", hmacSignature: "c2lnbmVk" },
      },
    };
    scrubSentryEvent(event);
    expect(event.message).toBe(
      '{"signature":"Error(string)","functionSignature":"transfer(address,uint256)"}'
    );
    expect(event.extra.verification).toEqual({
      signature: "[REDACTED]",
      hmacSignature: "[REDACTED]",
    });
  });

  it("redacts a bearer token of any length, as redactErrorSecrets does", () => {
    const event = { message: "bearer abcdefg and bearer abcdefgh" };
    scrubSentryEvent(event);
    expect(event.message).toBe("bearer [REDACTED] and bearer [REDACTED]");
    expect(redactErrorSecrets(event.message)).toBe(event.message);
  });

  it("redacts credential fields 10 levels deep in extra", () => {
    let nested: Record<string, unknown> = { apiKey: "DEEP10" };
    for (let i = 0; i < 9; i += 1) {
      nested = { [`l${i}`]: nested };
    }
    const event = { extra: nested };
    scrubSentryEvent(event);
    expect(JSON.stringify(event)).not.toContain("DEEP10");
  });
});

describe("unquoted, encoded and binary values under credential names", () => {
  const HEX64 = "ab".repeat(32);

  it.each([
    [`PRIVATE_KEY=${HEX64}`, "PRIVATE_KEY=[REDACTED]"],
    [`PRIVATE_KEY=0X${HEX64.toUpperCase()}`, "PRIVATE_KEY=[REDACTED]"],
    [`privateKey: ${"cd".repeat(40)}`, "privateKey: [REDACTED]"],
    ["secret: 0xdeadbeef12", "secret: [REDACTED]"],
    ["secret: -1.5e10", "secret: [REDACTED]"],
    ["x-api-key: SECRETabc", "x-api-key: [REDACTED]"],
    ["API_KEY=sk_live_abc123", "API_KEY=[REDACTED]"],
    ["login failed password=hunter2x", "login failed password=[REDACTED]"],
    ["password=hunter2", "password=[REDACTED]"],
    [
      "privateKey: <Buffer 4c 08 aa 01 ... 28 more bytes>",
      "privateKey: [REDACTED]",
    ],
    ["seed: Uint8Array(4) [ 76, 8, 170, 1 ] done", "seed: [REDACTED] done"],
    ['body={\\"apiKey\\":{\\"v\\":\\"S\\"}}', 'body={\\"apiKey\\":[REDACTED]}'],
    ['body={\\"apiKey\\":[\\"S\\"]} x', 'body={\\"apiKey\\":[REDACTED]} x'],
    ['{"apiKey":"[REDACTED]SECRET"}', '{"apiKey":"[REDACTED]"}'],
  ])("%s", (input, expected) => {
    const event = { message: input };
    scrubSentryEvent(event);
    expect(event.message).toBe(expected);
  });

  it("redacts an escaped JSON value with an unclosed bracket to the end", () => {
    const event = { message: 'x={\\"apiKey\\":[\\"S\\", more' };
    scrubSentryEvent(event);
    expect(event.message).toBe('x={\\"apiKey\\":[REDACTED]');
  });
});

describe("unquoted values: strong words, weak words and dumps", () => {
  it.each([
    ["password=abc!defgh123", "password=[REDACTED]"],
    ["password=hunter2@example.org", "password=[REDACTED]"],
    ["secret: p@ssw0rd!!longsecret", "secret: [REDACTED]"],
    ["apiKey=sk_live:ABCDEFGHIJ", "apiKey=[REDACTED]"],
    ["token=ab#cdefghijklmn", "token=[REDACTED]"],
    ["authToken=Ab1cdefghijklmn2", "authToken=[REDACTED]"],
    ["token: abcdefghijklmn12", "token: [REDACTED]"],
    ["secret=%41%42%43%44%45%46%47%48", "secret=[REDACTED]"],
    ["password=abc", "password=[REDACTED]"],
    ["pwd: x", "pwd: [REDACTED]"],
    ["token=ghp_abc", "token=[REDACTED]"],
    ["token: eyJhbGciOi", "token: [REDACTED]"],
    [`sessionId: 0x${"de".repeat(32)}`, "sessionId: [REDACTED]"],
    ["password=12-34", "password=[REDACTED]"],
    ["otp: 123456", "otp: [REDACTED]"],
    ["x:apiKey=secret1234", "x:apiKey=[REDACTED]"],
    ["msg=apiKey=secret1234", "msg=apiKey=[REDACTED]"],
    ["sessionToken=abcdEFGHijklMNOP", "sessionToken=[REDACTED]"],
    ["csrf=AbCdEfGhIjKlMnOpQrStUvWx", "csrf=[REDACTED]"],
    ["privkey=hunter2", "privkey=[REDACTED]"],
    ["priv_key=hunter2", "priv_key=[REDACTED]"],
    [`entropy: '0x${"ab".repeat(16)}'`, "entropy: '[REDACTED]'"],
    ["entropy: abc", "entropy: [REDACTED]"],
    [`privateKey => 0x${"4c".repeat(32)}`, "privateKey => [REDACTED]"],
    ['password => "hunter2"', 'password => "[REDACTED]"'],
    ["[password] => hunter2", "[password] => [REDACTED]"],
  ])("redacts %s", (input, expected) => {
    const event = { message: `${input} after` };
    scrubSentryEvent(event);
    expect(event.message).toBe(`${expected} after`);
  });

  it.each([
    "invalid token: insufficient allowance",
    "The access token: expired. Please reconnect.",
    "payment: insufficient funds",
    "Invalid key: expected string",
    "Unknown key: slippageTolerance",
    "Session: reconnecting to wss://x",
    "tokenType: fungible",
    "token: INSUFFICIENT_FUNDS",
    "Unknown key: maxPriorityFeePerGas",
    'secret: ""',
    "secret: ''",
    '{"apiKey":""}',
    "apiKey: undefined",
    "password: null",
    "secret: true",
    "privateKey: NaN",
    "opcode: REVERT",
    "opcode: PUSH1",
    "code: ECONNREFUSED",
    "signature: Transfer(address,address,uint256) after",
    "signature: f((address,uint256)[], bytes) after",
  ])("keeps %s", (input) => {
    const event = { message: input };
    scrubSentryEvent(event);
    expect(event.message).toBe(input);
  });

  it.each([
    [
      "mnemonic: test test test test test test test test test test test junk\nnext",
      "mnemonic: [REDACTED]\nnext",
    ],
    ["seed phrase: abandon abandon about\nok", "seed phrase: [REDACTED]\nok"],
    ['apiKey: "S3cr3t\nnext', 'apiKey: "[REDACTED]\nnext'],
    ["apiKey: 'S3cr3t\nnext", "apiKey: '[REDACTED]\nnext"],
    ["apiKey: `S3cr3t\nnext", "apiKey: `[REDACTED]\nnext"],
    ['{\\"apiKey\\":\\"S3cr3t\nnext', '{\\"apiKey\\":\\"[REDACTED]\nnext'],
    ['{\\"apiKey\\":\\"S3cr3t\\', '{\\"apiKey\\":\\"[REDACTED]'],
    ["apiKey: \u201cSECRETX\u201d z", "apiKey: \u201c[REDACTED]\u201d z"],
    ["apiKey: \u2018SECRETX\u2019 z", "apiKey: \u2018[REDACTED]\u2019 z"],
    ["apiKey: \u201cSECRETX\nz", "apiKey: \u201c[REDACTED]\nz"],
    ["authToken=Ab1(cdefghijkl)", "authToken=[REDACTED])"],
    ["apiKey: Symbol(SECRETXVAL) z", "apiKey: [REDACTED] z"],
    [
      "privateKey: Buffer(32) [Uint8Array] [ 1, 2, 3 ] z",
      "privateKey: [REDACTED] z",
    ],
    [
      "privateKey: ArrayBuffer { [Uint8Contents]: <2f 31 c1 90>, [byteLength]: 4 } z",
      "privateKey: [REDACTED] z",
    ],
    [
      "privateKey: DataView { [buffer]: ArrayBuffer { [Uint8Contents]: <2f> } } z",
      "privateKey: [REDACTED] z",
    ],
    ["secret: SecretBox { value: 'SECRETX' } z", "secret: [REDACTED] z"],
    ["secret: Box { value: 'SECRETX' } z", "secret: [REDACTED] z"],
    ["privateKey: Map(1) { 'a' => 'SECRETX' } z", "privateKey: [REDACTED] z"],
    ["signingKey: SigningKey { x: 'SECRETX' } z", "signingKey: [REDACTED] z"],
    ["secret: Box { value: 'SECRETX', more", "secret: [REDACTED]"],
    [
      "privateKey: <ref *1> Foo { a: 'SECRETX', self: [Circular *1] } z",
      "privateKey: [REDACTED] z",
    ],
    [
      "secret: [Object: null prototype] { a: 'SECRETX' } z",
      "secret: [REDACTED] z",
    ],
    [
      "secret: <ref *1> [Object: null prototype] { a: 'SECRETX' } z",
      "secret: [REDACTED] z",
    ],
    ["apiKey: [Function: x] { a: 'SECRETX' } z", "apiKey: [REDACTED] z"],
    [
      `Map(1) { 'privateKey' => '0x${"4c".repeat(32)}' } z`,
      "Map(1) { 'privateKey' => '[REDACTED]' } z",
    ],
    [
      'msg="connect failed password=hunter2" z',
      'msg="connect failed password=[REDACTED]" z',
    ],
    [
      "error: 'bad apiKey=sk_live_abcdef1234567890' z",
      "error: 'bad apiKey=[REDACTED]' z",
    ],
    [
      `cmd=\`run\n\npassword=hunter2\nprivateKey=0x${"4c".repeat(32)}`,
      "cmd=`run\n\npassword=[REDACTED]\nprivateKey=[REDACTED]",
    ],
    [
      'msg="x token=" password="hunter2"',
      'msg="x token=" password="[REDACTED]"',
    ],
    [
      `msg="x 'privateKey=0x${"4c".repeat(32)}'" z`,
      `msg="x 'privateKey=[REDACTED]'" z`,
    ],
    [
      `msg="x \\"privateKey=${"4c".repeat(32)}\\"" z`,
      `msg="x \\"privateKey=[REDACTED]\\"" z`,
    ],
    [
      `msg="a='b=\\"privateKey=${"4c".repeat(32)}\\"'" z`,
      `msg="a='b=\\"privateKey=[REDACTED]\\"'" z`,
    ],
    [`"PRIVATE_KEY=${"4c".repeat(32)}" z`, '"PRIVATE_KEY=[REDACTED]" z'],
    [
      "mnemonic: Mnemonic { phrase: 'test test junk', password: '', entropy: '0x00' } z",
      "mnemonic: [REDACTED] z",
    ],
    [
      "wallet: HDNodeWallet { address: '0xab', mnemonic: Mnemonic { phrase: 'a b c', password: '', entropy: '0x01' }, path: \"m/44'/60'\", index: 0 }",
      "wallet: HDNodeWallet { address: '0xab', mnemonic: [REDACTED], path: \"m/44'/60'\", index: 0 }",
    ],
  ])("%s", (input, expected) => {
    const event = { message: input };
    scrubSentryEvent(event);
    expect(event.message).toBe(expected);
  });

  it("scrubs the same text in two places of one event", () => {
    const text = "password=hunter2 z";
    const event = { message: text, extra: { text }, tags: { text } };
    scrubSentryEvent(event);
    expect([event.message, event.extra.text, event.tags.text]).toEqual(
      new Array(3).fill("password=[REDACTED] z")
    );
  });

  it("starts each event with an empty set of scrubbed texts", () => {
    // Scrubbing this a second time redacts more, so a set kept across events
    // would show: the second event would get its text back unchanged.
    const raw = "{ apiKey: `S1` } authorization: Basic dXNlcjpwYXNz [ x ] tail";
    const first = { message: raw };
    scrubSentryEvent(first);
    expect(first.message).toBe(
      "{ apiKey: `[REDACTED]` } authorization: [REDACTED] tail"
    );
    const second = { extra: { text: first.message } };
    scrubSentryEvent(second);
    expect(second.extra.text).toBe(
      "{ apiKey: `[REDACTED]` } authorization: [REDACTED]"
    );
  });

  it("checks only the head of a long value after a weak word", () => {
    const event = { message: `token: ${"a".repeat(100)}1 z` };
    scrubSentryEvent(event);
    expect(event.message).toBe(`token: ${"a".repeat(100)}1 z`);
  });
});

describe("support detail kept under credential words", () => {
  it.each([
    ["maxTokens", "4096"],
    ["input_tokens", "12"],
    ["tokens", "77"],
    ["completionTokens", "300"],
    ["baseTokenDecimals", "18"],
    ["quoteTokenSymbol", '"USDC"'],
    ["tokenSymbol", '"WETH"'],
    ["opcode", '"REVERT"'],
    ["tokens", "1234567"],
  ])("keeps %s: %s", (name, value) => {
    const text = `{"${name}":${value}}`;
    const event = { message: text };
    scrubSentryEvent(event);
    expect(event.message).toBe(text);
  });

  it.each([
    ["maxTokens", '"sk-abc"', '"[REDACTED]"'],
    ["baseTokenDecimals", "300", "[REDACTED]"],
    ["quoteTokenSymbol", '"THIS-IS-A-LONG-SECRET"', '"[REDACTED]"'],
    ["apiKeySymbol", '"SECRETSECRET1234"', '"[REDACTED]"'],
    ["secretSymbol", '"Ab12Cd34"', '"[REDACTED]"'],
    ["secretDecimals", "255", "[REDACTED]"],
    ["tokens", "12345678", "[REDACTED]"],
  ])("redacts %s: %s", (name, value, expected) => {
    const event = { message: `{"${name}":${value}}` };
    scrubSentryEvent(event);
    expect(event.message).toBe(`{"${name}":${expected}}`);
  });
});

describe("codes and signatures, strict shapes", () => {
  it.each(['"EABCDEFSECRET"', '"ERR_SECRET_1234"'])(
    "redacts code %s",
    (value) => {
      const event = { message: `{"code":${value}}` };
      scrubSentryEvent(event);
      expect(event.message).toBe('{"code":"[REDACTED]"}');
    }
  );

  it.each([
    ["signature", "Error(string)"],
    ["errorSignature", "Panic(uint256)"],
    ["functionSignature", "swap((address,uint256)[],bytes)"],
    ["signatureHash", "f((bool,(uint8,(address)))[2],string)"],
  ])("keeps %s: %s", (name, value) => {
    const text = `{"${name}":"${value}"}`;
    const event = { message: text };
    scrubSentryEvent(event);
    expect(event.message).toBe(text);
  });

  it.each([
    ["privateKeySignature", "Error(string)"],
    ["signature", `f(${"ab".repeat(32)})`],
    ["signature", "a(0xdeadbeef)"],
    ["signature", "f(((((uint8)))))"],
    ["signature", "f(1234)"],
  ])("redacts %s: %s", (name, value) => {
    const event = { message: `{"${name}":"${value}"}` };
    scrubSentryEvent(event);
    expect(event.message).toBe(`{"${name}":"[REDACTED]"}`);
  });

  it.each([
    [
      `functionSignature=swap(address)0x${"4c".repeat(32)}`,
      "functionSignature=",
    ],
    ["signature: Error(string)deadbeefcafe", "signature: "],
    ["signature: Error(string):secret", "signature: "],
    [`signature: transfer(address,uint256)0x${"ab".repeat(65)}`, "signature: "],
  ])("redacts text glued after an unquoted signature: %s", (input, kept) => {
    const event = { message: `${input} z` };
    scrubSentryEvent(event);
    expect(event.message).toBe(`${kept}[REDACTED] z`);
  });

  it.each([
    "signature: Error(string) next",
    "signature: Error(string)",
    "{ signature: Error(string), next: 1 }",
  ])("keeps an unquoted signature that ends there: %s", (input) => {
    const event = { message: input };
    scrubSentryEvent(event);
    expect(event.message).toBe(input);
  });
});

describe("the 64 KB cap does not cut a secret open", () => {
  const pad = (n: number) => "a ".repeat(n / 2);

  it("redacts a value crossing the cap and drops a cut signed tx body", () => {
    const long = "S".repeat(30_000);
    for (const tail of [
      `"apiKey":"${long}"`,
      `privateKey=0x${"ab".repeat(32)}`,
      `tx=0x02f8${"cd".repeat(40_000)}`,
    ]) {
      const text = `${pad(65_500)}${tail} after`;
      const event = { message: text };
      scrubSentryEvent(event);
      expect(event.message.endsWith(" [TRUNCATED]")).toBe(true);
      expect(event.message).not.toContain("SSSS");
      expect(event.message).not.toContain("abababab");
      expect(event.message).not.toContain("cdcdcdcd");
    }
  });

  it("keeps text after a value that closes past the cap", () => {
    const text = `${pad(60_000)}{"secret":[${"1,".repeat(5000)}1], "visible":"keepme"} ${pad(40_000)}`;
    const event = { message: text };
    scrubSentryEvent(event);
    expect(event.message).toContain(
      '{"secret":[REDACTED], "visible":"keepme"}'
    );
    expect(event.message.endsWith(" [TRUNCATED]")).toBe(true);
  });

  it("drops the last 4 KB of a hex run cut at the cap", () => {
    for (const text of [
      `0x02f8${"cd".repeat(100_000)}`,
      "ab".repeat(100_000),
    ]) {
      const event = { message: text };
      scrubSentryEvent(event);
      expect(event.message).toBe(`${text.slice(0, 61_440)} [TRUNCATED]`);
    }
    const spaced = { message: `pad 0x${"ab".repeat(40_000)}` };
    scrubSentryEvent(spaced);
    expect(spaced.message).toBe("pad  [TRUNCATED]");
  });

  it("drops a leading 0x with the hex run before the cut", () => {
    const head = "q ".repeat(32_500);
    const text = `${head}0x${"ab".repeat(150)} ${"z".repeat(10_000)}`;
    const event = { message: text };
    scrubSentryEvent(event);
    expect(event.message).toBe(`${head} [TRUNCATED]`);
  });

  it("counts only hex digits (and a leading 0x) as a hex run", () => {
    const text = `${"x".repeat(60_000)} ${"ab".repeat(10_000)}`;
    const event = { message: text };
    scrubSentryEvent(event);
    expect(event.message).toBe(`${"x".repeat(60_000)}  [TRUNCATED]`);
  });

  it("drops a value cut at the scrub window edge, whatever its length", () => {
    // The redacted head shrinks the window below the cap, so its edge shows.
    const head = `{"apiKey":"${"S".repeat(40_000)}"} `;
    for (const tail of ["password=hunter2", "token=ab12cd34ef56gh78ij"]) {
      const start = 64 * 1024 + 16 * 1024 - 8 - head.length;
      const text = `${head}${pad(start)}${tail} after`;
      const event = { message: text };
      scrubSentryEvent(event);
      expect(event.message.endsWith(" [TRUNCATED]")).toBe(true);
      expect(event.message).not.toContain(tail.slice(0, 9));
    }
  });

  it("redacts a Buffer value that runs past the scrub window", () => {
    for (const cut of ["", " ", " 4", " ... 12 mo"]) {
      const text = `${pad(65_000)}privateKey: <Buffer${" 4c".repeat(20_000)}${cut}`;
      const event = { message: text };
      scrubSentryEvent(event);
      expect(event.message).not.toContain("4c 4c");
      const short = { message: `privateKey: <Buffer 4c 4c${cut}` };
      scrubSentryEvent(short);
      expect(short.message).toBe("privateKey: [REDACTED]");
    }
  });
});

describe("scrubSentryEvent timing", () => {
  it("caps each text field at 64 KB, so a cold 200 KB field stays fast", async () => {
    // A fresh module: new regexes, nothing warmed up.
    vi.resetModules();
    const { scrubSentryEvent: cold } = await import(
      "@/lib/rpc/scrub-sentry-event"
    );
    const text = "?token=x&".repeat(23_000);
    const event = { message: text };
    const started = performance.now();
    cold(event);
    expect(performance.now() - started).toBeLessThan(250);
    expect(event.message.endsWith(" [TRUNCATED]")).toBe(true);
    expect(event.message).not.toContain("token=x");
  });

  it("decodes nested percent-encoding at most twice, fast and fail-closed", () => {
    const text = nestedEncoding(200_000);
    scrubSentryEvent({ message: "?a=%253Ftoken%253Dx" });
    const event = { message: text };
    const started = performance.now();
    scrubSentryEvent(event);
    expect(performance.now() - started).toBeLessThan(100);
    expect(event.message).toBe("?a=[REDACTED] [TRUNCATED]");
  });

  it("stays linear on 200 KB of adversarial text in every pass", () => {
    const n = 200_000;
    const inputs = [
      "a.".repeat(n / 2),
      "a+".repeat(n / 2),
      "a-".repeat(n / 2),
      "a://b@".repeat(n / 6),
      '"apiKey":"'.repeat(n / 10),
      '"a":"b",'.repeat(n / 8),
      `"${"k".repeat(n)}":"v"`,
      "bearer ".repeat(n / 7),
      "authorization: ".repeat(n / 15),
      '?a="'.repeat(n / 4),
      "privateKey: <Buffer 4c 4c x ".repeat(n / 28),
      `k: <Buffer${" 4c".repeat(n / 3)} x`,
      "?token=x&".repeat(n / 9),
      `?n=${"%25".repeat(n / 3)}`,
      "http://".repeat(n / 7),
      nestedEncoding(n),
      "token:[x\n".repeat(22_000),
      'token:["x\n'.repeat(20_000),
      'apiKey:{"\n'.repeat(20_000),
      "apiKey: [\n".repeat(20_000),
      '{\\"apiKey\\":['.repeat(15_000),
      "a=bbbbbbbbb ".repeat(16_000),
      "a=".repeat(n / 2),
      "seed: Uint8Array(4) ".repeat(n / 20),
      "apiKey: `x".repeat(n / 10),
      "`".repeat(n),
      "token:".repeat(n / 6),
      "token: abcdefgh:".repeat(n / 16),
      "signature: f(".repeat(n / 13),
      `signature: f(${"a,".repeat(n / 2)}`,
      "mnemonic: a b c ".repeat(n / 16),
      "seed:".repeat(n / 5),
      "secret: Foo { ".repeat(n / 14),
      "apiKey: \u201c".repeat(n / 9),
      "apiKey: Symbol(".repeat(n / 15),
      "x:a=b:c=".repeat(n / 8),
      `privateKey: ${"Ab(".repeat(n / 3)}`,
      "a='".repeat(n / 3),
      "a=\"b='".repeat(n / 6),
      "a=`".repeat(n / 3),
      "a=`\n".repeat(n / 4),
      'a="\n'.repeat(n / 4),
      'msg="x password='.repeat(n / 16),
      "a=\u201c".repeat(n / 3),
      "token: ".repeat(29_000),
      "auth: ".repeat(34_000),
      "apiKey=x ".repeat(22_000),
    ];
    for (const text of inputs) {
      scrubSentryEvent({ message: text });
      let best = Number.POSITIVE_INFINITY;
      for (let run = 0; run < 3; run += 1) {
        const event = { message: text };
        const started = performance.now();
        scrubSentryEvent(event);
        best = Math.min(best, performance.now() - started);
      }
      // One 200 KB field, warm, best of 3: a few ms to about 20 ms locally.
      expect(best).toBeLessThan(250);
    }
  });

  it("scrubs a cold event with two 200 KB fields within budget", async () => {
    // A fresh module and no warm-up: the field pass, the sweep and its set.
    vi.resetModules();
    const { scrubSentryEvent: cold } = await import(
      "@/lib/rpc/scrub-sentry-event"
    );
    const text = "token: ".repeat(29_000);
    const event = { message: text, extra: { text } };
    const started = performance.now();
    cold(event);
    expect(performance.now() - started).toBeLessThan(250);
    expect(event.extra.text.endsWith(" [TRUNCATED]")).toBe(true);
  });

  it("scrubs three 200 KB fields of one event in under 300 ms", () => {
    const text = "token:[x\n".repeat(22_000);
    const event = {
      message: text,
      exception: { values: [{ value: text }] },
      extra: { dump: text },
    };
    const started = performance.now();
    scrubSentryEvent(event);
    expect(performance.now() - started).toBeLessThan(300);
  });
});

describe("Sentry configs", () => {
  const previousDsn = process.env.SENTRY_DSN;

  afterAll(() => {
    if (previousDsn === undefined) {
      delete process.env.SENTRY_DSN;
    } else {
      process.env.SENTRY_DSN = previousDsn;
    }
  });

  it("browser config scrubs both error and transaction events", async () => {
    vi.resetModules();
    sentry.init.mockReset();
    process.env.SENTRY_DSN = "https://public@sentry.invalid/1";
    await import("../../instrumentation-client");
    const options = sentry.init.mock.calls[0]?.[0] as {
      beforeSend: (event: unknown) => unknown;
      beforeSendTransaction: (event: unknown) => unknown;
    };
    for (const hook of [options.beforeSend, options.beforeSendTransaction]) {
      const event = {
        request: { url: "https://app.keeperhub.com/reset?token=abc123" },
        breadcrumbs: [
          { category: "navigation", data: { to: "/reset?token=abc123" } },
        ],
      };
      expect(hook(event)).toBe(event);
      expect(JSON.stringify(event)).not.toContain("abc123");
    }
  });

  beforeEach(() => {
    vi.resetModules();
    sentry.init.mockReset();
    sentry.httpIntegration.mockClear();
    process.env.SENTRY_DSN = "https://public@sentry.invalid/1";
  });

  it("keeps OpenTelemetry trace data readable on a transaction", async () => {
    await import("../../sentry.server.config");
    const options = sentry.init.mock.calls[0]?.[0] as {
      beforeSendTransaction: (event: unknown) => unknown;
    };
    const url = `https://eth-mainnet.g.alchemy.com/v2/${FAKE_KEY}`;
    const data = {
      "http.response.status_code": 200,
      "http.response.error_code": "upstream_timeout",
      "code.function": "handleRequest",
      "url.full": url,
      apiKey: "zzz",
    };
    const event = { type: "transaction", contexts: { trace: { data } } };
    options.beforeSendTransaction(event);
    expect(data["http.response.status_code"]).toBe(200);
    // Kept only because the last dotted segment is a code name.
    expect(data["http.response.error_code"]).toBe("upstream_timeout");
    expect(data["code.function"]).toBe("handleRequest");
    // Trace data still gets the name check.
    expect(data.apiKey).toBe("[REDACTED]");
    expect(JSON.stringify(event)).not.toContain(FAKE_KEY);
  });

  it.each([
    ["server", () => import("../../sentry.server.config")],
    ["edge", () => import("../../sentry.edge.config")],
  ])(
    "%s config scrubs both error and transaction events",
    async (name, load) => {
      await load();
      const options = sentry.init.mock.calls[0]?.[0] as {
        beforeSend: (event: unknown) => unknown;
        beforeSendTransaction: (event: unknown) => unknown;
      };
      if (name === "server") {
        // Incoming request bodies never reach events.
        expect(sentry.httpIntegration).toHaveBeenCalledWith({
          disableIncomingRequestSpans: true,
          maxIncomingRequestBodySize: "none",
        });
        expect(
          (options as unknown as { integrations: unknown[] }).integrations
        ).toHaveLength(1);
      }
      for (const hook of [options.beforeSend, options.beforeSendTransaction]) {
        const event = requestEvent();
        expect(hook(event)).toBe(event);
        expectHeadersRedacted(event.request.headers);
      }
    }
  );
});
