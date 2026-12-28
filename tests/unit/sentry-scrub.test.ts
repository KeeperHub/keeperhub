import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const sentry = vi.hoisted(() => ({
  init: vi.fn(),
  captureRouterTransitionStart: vi.fn(),
}));
vi.mock("@sentry/nextjs", () => sentry);

import { scrubSentryEvent } from "@/lib/rpc/scrub-sentry-event";
import { redactErrorSecrets } from "@/lib/utils/redact";
import { credentialKind, redactSecretText } from "@/lib/utils/secret-text";

const FAKE_KEY = "FAKE_TEST_KEY_DO_NOT_USE_AAAAAAAAAAAAAAAAAAAA";
const TX_HASH = `0x${"ab".repeat(32)}`;

function scrubbed<T extends object>(event: T): T {
  expect(scrubSentryEvent(event)).toBe(true);
  return event;
}

it.each(["/organization-deletion/", "/api/organization-deletions/"])(
  "takes the token out of %s",
  (path) => {
    const token = "A-b_9".repeat(8);
    expect(redactSecretText(`GET ${path}${token} 200`)).not.toContain(token);
  }
);

describe("one field-name rule on every structured part", () => {
  it("redacts breadcrumb data, span data and tags by name", () => {
    const event = scrubbed({
      breadcrumbs: [
        {
          message: "call",
          data: { privateKey: "abc123secret", nested: { token: "t0ken" } },
        },
      ],
      spans: [{ data: { apiKey: "zzz-secret", "http.method": "GET" } }],
      tags: { apiKey: "tag-secret", chain: "base" },
      contexts: { trace: { data: { apiKey: "trace-secret" } } },
      user: { id: "u1", password: "pw" },
    });
    const text = JSON.stringify(event);
    for (const leak of [
      "abc123secret",
      "t0ken",
      "zzz-secret",
      "tag-secret",
      "trace-secret",
      '"pw"',
    ]) {
      expect(text).not.toContain(leak);
    }
    expect(event.spans[0].data["http.method"]).toBe("GET");
    expect(event.tags.chain).toBe("base");
    expect(event.user.id).toBe("u1");
  });

  it("redacts request headers the SDK keeps on error events, and drops the body", () => {
    const event = scrubbed({
      request: {
        headers: {
          authorization: "Bearer abc",
          "Proxy-Authorization": "Basic abc",
          "x-api-key": "kh_secret",
          "x-csrf-token": "csrf",
          cookie: "session=abc",
          "user-agent": "curl/8",
          accept: "application/json",
        },
        data: '{"password":"hunter2"}',
      },
    });
    expect(event.request.headers).toEqual({
      authorization: "[REDACTED]",
      "Proxy-Authorization": "[REDACTED]",
      "x-api-key": "[REDACTED]",
      "x-csrf-token": "[REDACTED]",
      cookie: "[REDACTED]",
      "user-agent": "curl/8",
      accept: "application/json",
    });
    expect("data" in event.request).toBe(false);
  });

  it("recurses into objects and arrays under a credential name instead of dropping them", () => {
    const event = scrubbed({
      extra: {
        tokens: ["USDC", "WETH"],
        tokenConfig: { address: "0xA0b8", symbol: "USDC" },
        session: { userId: "u1", token: "s3cret" },
        payment: { id: "pay_1", status: "settled" },
      },
    });
    expect(event.extra.tokens).toEqual(["USDC", "WETH"]);
    expect(event.extra.tokenConfig).toEqual({
      address: "0xA0b8",
      symbol: "USDC",
    });
    expect(event.extra.session).toEqual({ userId: "u1", token: "[REDACTED]" });
    expect(event.extra.payment).toEqual({ id: "pay_1", status: "settled" });
  });

  it("redacts an object or array under a credential name whole", () => {
    const event = scrubbed({
      extra: {
        auth: { user: "bob", pass: "hunter2" },
        privateKey: { 0: 12, 1: 255, 2: 7 },
        secret: ["a", { nested: "b" }],
        accessToken: { value: "t" },
        session: { userId: "u1" },
      },
    });
    expect(event.extra).toEqual({
      auth: "[REDACTED]",
      privateKey: "[REDACTED]",
      secret: "[REDACTED]",
      accessToken: "[REDACTED]",
      session: { userId: "u1" },
    });
  });

  it("keeps names that only contain a credential word", () => {
    const kept = {
      incident_key: "inc-1",
      dedupKey: "d-1",
      cacheKey: "c-1",
      paymentHash: "0xabc",
      txSignature: "5xSolanaSig",
      apiKeyId: "k1",
      sessionId: "s1",
      credential_id: "c1",
      tokenAddress: "0xA0b8",
      publicKey: "0x04ab",
      keyType: "org",
      seedRound: 1,
    };
    const event = scrubbed({ extra: { ...kept } });
    expect(event.extra).toEqual(kept);
  });

  it("redacts a scalar under a credential name, in an array too", () => {
    const event = scrubbed({
      extra: {
        apiKey: "a",
        "x-api-key": "b",
        privateKey: "c",
        client_secret: "d",
        accesstoken: "e",
        seedPhrase: "f",
        otp: 123_456,
        passwords: ["g", "h"],
        hasPassword: true,
        token: "",
      },
    });
    expect(event.extra).toEqual({
      apiKey: "[REDACTED]",
      "x-api-key": "[REDACTED]",
      privateKey: "[REDACTED]",
      client_secret: "[REDACTED]",
      accesstoken: "[REDACTED]",
      seedPhrase: "[REDACTED]",
      otp: "[REDACTED]",
      passwords: "[REDACTED]",
      hasPassword: true,
      token: "",
    });
  });

  it("leaves stack frame source lines alone", () => {
    const line = 'if (password === "x") return;';
    const event = scrubbed({
      exception: {
        values: [
          {
            value: "boom",
            stacktrace: {
              frames: [{ context_line: line, pre_context: [line] }],
            },
          },
        ],
      },
    });
    const frame = event.exception.values[0].stacktrace.frames[0];
    expect(frame.context_line).toBe(line);
    expect(frame.pre_context).toEqual([line]);
  });
});

describe("error and status codes are not credentials", () => {
  it("keeps code-shaped values under code names", () => {
    const codes = {
      code: "23505",
      errorCode: "GS013",
      prismaCode: "P2002",
      "otel.status_code": "OK",
      "db.response.status_code": "57014",
      "http.response.status_code": 200,
      exitCode: 1,
      reasonCode: "invalid_api_key",
      jsonrpcCode: -32_603,
      statusCode: "ECONNRESET",
    };
    const event = scrubbed({ extra: { ...codes } });
    // prismaCode is not an error-code name: a credential code.
    expect(event.extra).toEqual({ ...codes, prismaCode: "[REDACTED]" });
  });

  it("redacts a six-digit OTP or a mixed value under a code name", () => {
    const event = scrubbed({
      extra: { code: "123456", errorCode: "4/0AbCd", verificationCode: "AB12" },
    });
    expect(event.extra).toEqual({
      code: "[REDACTED]",
      errorCode: "[REDACTED]",
      verificationCode: "[REDACTED]",
    });
  });

  it("treats code the same quoted or unquoted in text", () => {
    for (const text of [
      "failed code=P2002",
      "failed code: 'P2002'",
      'failed {"code":"23505"}',
    ]) {
      expect(redactSecretText(text)).toBe(text);
    }
    expect(redactSecretText('{"code":"123456"}')).toBe('{"code":"[REDACTED]"}');
  });
});

describe("URL attributes", () => {
  it("masks an ownership link's token, in full and relative URLs", () => {
    const token = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde";
    const event = scrubbed({
      transaction: `/ownership-transfer/${token}`,
      request: { url: `https://app.keeperhub.com/ownership-transfer/${token}` },
      breadcrumbs: [
        { data: { url: `/api/ownership-transfers/${token}/accept` } },
      ],
    });
    expect(JSON.stringify(event)).not.toContain(token);
    expect(event.breadcrumbs[0].data.url).toBe(
      "/api/ownership-transfers/[REDACTED]/accept"
    );
  });

  it("keeps the path and the query of a URL without credentials", () => {
    const data = {
      "url.full": "https://api.coingecko.com/api/v3/simple/price?ids=eth",
      "url.path": "/api/v3/simple/price",
      "url.query": "?ids=eth",
    };
    const event = scrubbed({ spans: [{ data: { ...data } }] });
    expect(event.spans[0].data).toEqual(data);
  });

  it("keeps http.target on a root transaction", () => {
    const event = scrubbed({
      type: "transaction",
      contexts: { trace: { data: { "http.target": "/workflows?page=2" } } },
    });
    expect(event.contexts.trace.data["http.target"]).toBe("/workflows?page=2");
  });

  it("masks a provider key in the path only, and credential query values by name", () => {
    const event = scrubbed({
      spans: [
        {
          description: `POST https://eth-mainnet.g.alchemy.com/v2/${FAKE_KEY}?chain=1`,
          data: {
            "url.path": `/v2/${FAKE_KEY}`,
            "http.target": `/v2/${FAKE_KEY}?apiKey=x&chain=1`,
            "url.query": "apiKey=x&chain=1",
            "url.fragment": "access_token=abc&state=ok",
          },
        },
      ],
    });
    const span = event.spans[0];
    expect(span.description).toBe(
      "POST https://eth-mainnet.g.alchemy.com/v2/[REDACTED]?chain=1"
    );
    expect(span.data).toEqual({
      "url.path": "/v2/[REDACTED]",
      "http.target": "/v2/[REDACTED]?apiKey=[REDACTED]&chain=1",
      "url.query": "apiKey=[REDACTED]&chain=1",
      "url.fragment": "access_token=[REDACTED]&state=ok",
    });
  });

  it("redacts ids and codes in a URL query, where they are access handles", () => {
    expect(
      redactSecretText(
        "GET https://app.example.com/mcp?sessionId=s1&code=4/0AbCd&page=2"
      )
    ).toBe(
      "GET https://app.example.com/mcp?sessionId=[REDACTED]&code=[REDACTED]&page=2"
    );
  });
});

describe("free text", () => {
  it("runs to the line end only after a word-list name", () => {
    const text = "workflowId=wf_1 seedRound=1 txHash=0xabc chainId=1";
    expect(redactSecretText(text)).toBe(text);
    const words =
      "abandon ability able about above absent absorb abstract absurd abuse access accident";
    for (const [input, expected] of [
      [`mnemonic=${words}\nnext=1`, "mnemonic=[REDACTED]\nnext=1"],
      [`seed phrase: ${words}`, "seed phrase: [REDACTED]"],
      [`seedPhrase=${words}`, "seedPhrase=[REDACTED]"],
      ["seed=1 next=2", "seed=[REDACTED] next=2"],
    ]) {
      const out = redactSecretText(input);
      expect(out).toBe(expected);
      expect(redactErrorSecrets(input)).toBe(expected);
    }
  });

  it("redacts prefixed keys anywhere", () => {
    const keys = [
      "sk-proj-abcdefghijklmnopqrstuvwxyz012345",
      "kh_abcdefghijklmnopq",
      "AKIAABCDEFGHIJKLMNOP",
      "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJl",
      "pi_123_secret_abc",
    ];
    for (const key of keys) {
      const event = scrubbed({
        message: `invalid api key ${key} used`,
        extra: { note: `using ${key}` },
      });
      expect(event.message).toBe("invalid api key [REDACTED] used");
      expect(event.extra.note).toBe("using [REDACTED]");
    }
  });

  it("keeps a tx hash, a key prefix shown to users and snake-case names", () => {
    const text = `tx ${TX_HASH} reverted; key wfb_abc1234; cookie kh_device_id; constraint pk_workflows_id`;
    expect(redactSecretText(text)).toBe(text);
  });

  it("redacts a bracketed dump after a credential name", () => {
    expect(redactSecretText("privateKey: <Buffer 4c 4c 4c> next")).toBe(
      "privateKey: [REDACTED] next"
    );
    expect(redactSecretText('{"apiKey": [1, 2, 3], "chain": 1}')).toBe(
      '{"apiKey": [REDACTED], "chain": 1}'
    );
    expect(redactSecretText("tokens: [USDC, WETH]")).toBe(
      "tokens: [USDC, WETH]"
    );
  });

  it("redacts a quoted value with escaped quotes whole", () => {
    expect(redactSecretText('{"password":"a\\"b", "chain": 1}')).toBe(
      '{"password":"[REDACTED]", "chain": 1}'
    );
  });

  it("redacts a PEM private key block", () => {
    const text =
      "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBg\n-----END PRIVATE KEY-----\nnext";
    expect(redactSecretText(text)).toBe("[REDACTED]\nnext");
  });

  it("keeps prose that names a weak word with a colon", () => {
    const text =
      "Unsupported token: 0xA0b8, key: missing, auth: failed, session: expired";
    expect(redactSecretText(text)).toBe(text);
  });

  it("removes signed transactions from every part", () => {
    const signed = `0xf85f800182520894${"11".repeat(20)}80801ba0${"22".repeat(32)}a0${"33".repeat(32)}`;
    const event = scrubbed({
      message: `refused ${signed}`,
      tags: { raw: signed },
      breadcrumbs: [{ data: { arguments: [signed] } }],
    });
    expect(JSON.stringify(event)).not.toContain(signed.slice(2));
  });

  it("caps each string at 64 KB", () => {
    const event = scrubbed({ message: "a".repeat(200_000) });
    expect(event.message.length).toBeLessThan(70_000);
    expect(event.message.endsWith("[TRUNCATED]")).toBe(true);
  });
});

describe("fields the scan did not reach", () => {
  it("drops the fields left when the budget runs out", () => {
    const big: Record<string, string> = {};
    for (let i = 0; i < 60_000; i += 1) {
      big[`k${i}`] = "v";
    }
    const event = scrubbed({
      message: "boom",
      extra: big,
      breadcrumbs: [{ data: { apiKey: "late-secret" } }],
    });
    expect(event.message).toBe("boom");
    expect(Object.keys(event.extra).length).toBeLessThan(60_000);
    expect("breadcrumbs" in event).toBe(false);
    expect(JSON.stringify(event)).not.toContain("late-secret");
  });

  it("drops an array tail and anything nested past the depth limit", () => {
    let deep: Record<string, unknown> = { apiKey: "deep-secret" };
    for (let i = 0; i < 40; i += 1) {
      deep = { next: deep };
    }
    const event = scrubbed({
      extra: { deep, list: Array.from({ length: 60_000 }, () => "x") },
    });
    expect(JSON.stringify(event)).not.toContain("deep-secret");
    expect(event.extra.list.length).toBeLessThan(60_000);
  });

  it("reports a scrub that threw, so the caller drops the event", () => {
    const event = {};
    Object.defineProperty(event, "extra", {
      enumerable: true,
      get() {
        throw new Error("trap");
      },
    });
    expect(scrubSentryEvent(event)).toBe(false);
  });
});

describe("one text redactor for Sentry and failure alerts", () => {
  const samples = [
    '{"mnemonic":"word1 word2"}',
    "seedPhrase=word1",
    "cookie: session=abc",
    "otp=123456",
    "?code=4/0AbCd",
    "password: hunter2",
    "invalid api key sk-proj-abcdefghijklmnopqrstuvwxyz",
    "Authorization: Bearer abc.def",
    "https://hooks.slack.com/services/T0/B0/xyz",
    `https://eth-mainnet.g.alchemy.com/v2/${FAKE_KEY}`,
  ];

  it("redacts the examples for both", () => {
    const leaks = [
      "word1",
      "abc",
      "123456",
      "4/0AbCd",
      "hunter2",
      "sk-proj",
      "abc.def",
      "xyz",
      FAKE_KEY,
    ];
    for (const sample of samples) {
      for (const out of [
        redactErrorSecrets(sample),
        (scrubbed({ message: sample }) as { message: string }).message,
      ]) {
        for (const leak of leaks) {
          if (sample.includes(leak)) {
            expect(out).not.toContain(leak);
          }
        }
      }
    }
  });

  it("failure alerts are at least as strict as Sentry", () => {
    for (const sample of samples) {
      expect(redactSecretText(redactErrorSecrets(sample))).toBe(
        redactErrorSecrets(sample)
      );
    }
  });
});

describe("credentialKind", () => {
  it.each([
    ["password", "strong"],
    ["dbPasswordHash", "strong"],
    ["apiKey", "strong"],
    ["x-api-key", "strong"],
    ["authorization", "weak"],
    ["http.request.header.authorization", "weak"],
    ["accessToken", "token"],
    ["key", "weak"],
    ["cacheKey", "none"],
    ["tokenAddress", "none"],
    ["apiKeyId", "none"],
    ["code", "code"],
    ["status_code", "code"],
    ["inviteCode", "weak"],
    ["txSignature", "none"],
  ])("%s is %s", (name, kind) => {
    expect(credentialKind(name)).toBe(kind);
  });

  it("treats ids and signatures as credentials in a URL query", () => {
    expect(credentialKind("sessionId", true)).toBe("weak");
    expect(credentialKind("X-Amz-Signature", true)).toBe("weak");
  });
});

describe("linear time", () => {
  // Best of 5, alternating sizes, so a slow moment on a loaded machine hits
  // both sizes or neither.
  function bestTimes(small: string, large: string): [number, number] {
    const best: [number, number] = [
      Number.POSITIVE_INFINITY,
      Number.POSITIVE_INFINITY,
    ];
    for (let run = 0; run < 5; run += 1) {
      for (const [i, text] of [small, large].entries()) {
        const started = performance.now();
        redactSecretText(text);
        best[i] = Math.min(best[i], performance.now() - started);
      }
    }
    return best;
  }

  it.each([
    "a.",
    '"apiKey":"',
    "token: ",
    "a=",
    "?token=x&",
    "http://",
    "authorization: ",
    "bearer ",
    "sk-",
    "eyJabcdefgh.",
    "-----BEGIN PRIVATE KEY-----",
    "privateKey: <",
    "apiKey=[",
    "mnemonic=a ",
    '"password":"\\\\',
    "x_secret_",
  ])("time for 2n stays within a constant factor of n for %j", (unit) => {
    const n = Math.ceil(100_000 / unit.length);
    const [small, large] = bestTimes(unit.repeat(n), unit.repeat(2 * n));
    // Linear is 2x (about 5 ms to 11 ms here); a backtracking regex takes
    // seconds. The 20 ms floor absorbs timer and GC noise.
    expect(large).toBeLessThan(3 * Math.max(small, 20));
  });

  it("scrubs an event with large fields (smoke test, no time limit)", () => {
    const text = "token: ".repeat(29_000);
    const event = scrubbed({
      message: text,
      exception: { values: [{ value: text }] },
      extra: { dump: text },
    });
    expect(event.extra.dump.endsWith("[TRUNCATED]")).toBe(true);
  });
});

describe("Sentry configs", () => {
  const previousDsn = process.env.SENTRY_DSN;

  afterAll(() => {
    if (previousDsn === undefined) {
      Reflect.deleteProperty(process.env, "SENTRY_DSN");
    } else {
      process.env.SENTRY_DSN = previousDsn;
    }
  });

  beforeEach(() => {
    vi.resetModules();
    sentry.init.mockReset();
    process.env.SENTRY_DSN = "https://public@sentry.invalid/1";
  });

  type Options = {
    sendDefaultPii?: boolean;
    integrations?: unknown;
    dataCollection?: { cookies?: unknown; httpBodies?: unknown };
    beforeSend: (event: unknown) => unknown;
    beforeSendTransaction: (event: unknown) => unknown;
  };

  it.each([
    ["server", () => import("../../sentry.server.config")],
    ["edge", () => import("../../sentry.edge.config")],
    ["browser", () => import("../../instrumentation-client")],
  ])(
    "%s config uses dataCollection and scrubs both event types",
    async (_name, load) => {
      await load();
      const options = sentry.init.mock.calls[0]?.[0] as Options;
      expect(options.sendDefaultPii).toBeUndefined();
      expect(options.integrations).toBeUndefined();
      expect(options.dataCollection).toEqual({
        cookies: false,
        httpBodies: [],
      });
      for (const hook of [options.beforeSend, options.beforeSendTransaction]) {
        const event = {
          request: {
            url: "https://app.keeperhub.com/reset?token=abc123&step=2",
            headers: { authorization: "Bearer abc123" },
          },
          breadcrumbs: [
            { category: "navigation", data: { to: "/reset?token=abc123" } },
          ],
        };
        expect(hook(event)).toBe(event);
        expect(JSON.stringify(event)).not.toContain("abc123");
        expect(event.request.url).toContain("step=2");
        const broken = {};
        Object.defineProperty(broken, "extra", {
          enumerable: true,
          get() {
            throw new Error("trap");
          },
        });
        expect(hook(broken)).toBeNull();
      }
    }
  );
});

describe("review 2: text and name rules", () => {
  function both(text: string): string[] {
    return [redactSecretText(text), redactErrorSecrets(text)];
  }

  it("a pair before a credential pair does not hide it", () => {
    for (const [input, expected] of [
      ["Error: password=hunter2", "Error: password=[REDACTED]"],
      [
        "Request failed: apiKey=opaque123abc",
        "Request failed: apiKey=[REDACTED]",
      ],
      ["status: token=abcdef123456", "status: token=[REDACTED]"],
      [
        '{"message":"auth failed password=hunter2"}',
        '{"message":"auth failed password=[REDACTED]"}',
      ],
      [
        '{"error":{"message":"apiKey: opaque123"}}',
        '{"error":{"message":"apiKey: [REDACTED]"}}',
      ],
    ]) {
      expect(both(input)).toEqual([expected, expected]);
    }
  });

  it("a redacted unquoted value runs on over = and :", () => {
    expect(redactSecretText("password=ab:cd=ef next")).toBe(
      "password=[REDACTED] next"
    );
  });

  it("a numeric word-list value with a space after the separator keeps the line", () => {
    for (const [input, expected] of [
      ["seed: 42 next=1 txHash=0xab", "seed: [REDACTED] next=1 txHash=0xab"],
      ["phrase: 12 chainId=1", "phrase: [REDACTED] chainId=1"],
    ]) {
      expect(both(input)).toEqual([expected, expected]);
    }
  });

  it("plural credential names are credentials", () => {
    const event = scrubbed({
      extra: {
        refreshTokens: ["opaqueRefreshValue123"],
        apiKeys: { a: "opaqueKeyValue987" },
        accessTokens: ["opaqueAccessValue1"],
        sessionTokens: "opaqueSessionValue1",
        authTokens: "opaqueAuthValue1",
        ids: ["a1", "b2"],
        status: "ok",
        accessKeyId: "AK1",
      },
    });
    expect(event.extra).toEqual({
      refreshTokens: ["[REDACTED]"],
      apiKeys: "[REDACTED]",
      accessTokens: ["[REDACTED]"],
      sessionTokens: "[REDACTED]",
      authTokens: "[REDACTED]",
      ids: ["a1", "b2"],
      status: "ok",
      accessKeyId: "AK1",
    });
    expect(credentialKind("statusCode")).toBe("code");
    expect(credentialKind("accessKey")).toBe("weak");
  });

  it("keeps a token address or symbol under a token name", () => {
    const address = `0x${"11".repeat(20)}`;
    const event = scrubbed({
      extra: {
        sellToken: address,
        token: "USDC",
        buyTokens: ["WETH", "USDC.e"],
        accessToken: "opaqueAccessValue1",
        tokens: ["USDC", "opaqueTokenValue123"],
      },
    });
    expect(event.extra).toEqual({
      sellToken: address,
      token: "USDC",
      buyTokens: ["WETH", "USDC.e"],
      accessToken: "[REDACTED]",
      tokens: ["USDC", "[REDACTED]"],
    });
    for (const text of [`{"sellToken":"${address}"}`, '{"token":"USDC"}']) {
      expect(both(text)).toEqual([text, text]);
    }
    expect(both("token=abc123def456")).toEqual([
      "token=[REDACTED]",
      "token=[REDACTED]",
    ]);
  });

  it("redacts signature and payment headers", () => {
    const event = scrubbed({
      request: {
        headers: {
          "payment-signature": "sig1",
          "PAYMENT-SIGNATURE": "sig2",
          "x-payment": "proof",
          "x-signature": "sig3",
          "x-hub-signature-256": "sha256=abc",
          "content-type": "application/json",
        },
      },
      extra: { txSignature: "5xSolanaSig", payment: { id: "pay_1" } },
    });
    expect(event.request.headers).toEqual({
      "payment-signature": "[REDACTED]",
      "PAYMENT-SIGNATURE": "[REDACTED]",
      "x-payment": "[REDACTED]",
      "x-signature": "[REDACTED]",
      "x-hub-signature-256": "[REDACTED]",
      "content-type": "application/json",
    });
    expect(event.extra).toEqual({
      txSignature: "5xSolanaSig",
      payment: { id: "pay_1" },
    });
  });

  it.each(["a:b:", '"a":"b:', "a=b=", "a: 'b: \"c: "])(
    "rescanning kept values stays linear for %j",
    (unit) => {
      const n = Math.ceil(100_000 / unit.length);
      let small = Number.POSITIVE_INFINITY;
      let large = Number.POSITIVE_INFINITY;
      for (let run = 0; run < 5; run += 1) {
        let started = performance.now();
        redactSecretText(unit.repeat(n));
        small = Math.min(small, performance.now() - started);
        started = performance.now();
        redactSecretText(unit.repeat(2 * n));
        large = Math.min(large, performance.now() - started);
      }
      expect(large).toBeLessThan(3 * Math.max(small, 20));
    }
  );
});

describe("review 2: source lines and the string cap", () => {
  it("scans source-line names outside a stack frame", () => {
    const key = `sk-proj-${"Zq".repeat(24)}`;
    const event = scrubbed({
      extra: {
        context_line: `apiKey=${key}`,
        pre_context: ["password=hunter2"],
        frames: [{ context_line: `apiKey=${key}` }],
      },
      exception: {
        values: [{ value: "boom", stacktrace: { context_line: key } }],
      },
    });
    const text = JSON.stringify(event);
    expect(text).not.toContain(key);
    expect(text).not.toContain("hunter2");
  });

  it("keeps source lines in thread stack frames", () => {
    const line = 'if (password === "x") return;';
    const event = scrubbed({
      threads: {
        values: [{ stacktrace: { frames: [{ context_line: line }] } }],
      },
    });
    expect(event.threads.values[0].stacktrace.frames[0].context_line).toBe(
      line
    );
  });

  it("redacts a key across the 64 KB cap instead of splitting it", () => {
    const key = `sk-proj-${"Zq".repeat(40)}`;
    for (const offset of [12, 6, 2, 0]) {
      const message = `${"x ".repeat(32 * 1024 - offset / 2)}${key} tail`;
      const event = scrubbed({ message });
      expect(event.message).not.toContain("Zq");
      expect(event.message).not.toMatch(/sk-pr/);
      expect(event.message.endsWith("[TRUNCATED]")).toBe(true);
    }
  });
});
