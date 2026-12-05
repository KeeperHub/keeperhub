import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

vi.mock("server-only", () => ({}));

vi.mock("@/lib/workflow/executor/step-handler", async () =>
  (await import("../mocks/step-mocks")).stepHandlerPassthrough()
);

vi.mock("@/lib/metrics/instrumentation/plugin", async () =>
  (await import("../mocks/step-mocks")).pluginMetricsPassthrough()
);

const mockFetchCredentials = vi.fn();
vi.mock("@/lib/credential-fetcher", () => ({
  fetchCredentials: (...args: unknown[]) => mockFetchCredentials(...args),
}));

// Predge egress routes through safeFetch (the SSRF guard), not the raw fetch
// global. Mock it so the step tests assert on a controlled response body.
const { safeFetch } = vi.hoisted(() => ({ safeFetch: vi.fn() }));
vi.mock("@/lib/safe-fetch", () => ({
  safeFetch,
  assertUrlIsPublic: vi.fn(() => Promise.resolve()),
  SsrfBlockedError: class SsrfBlockedError extends Error {},
  currentSafeFetchCaller: () => undefined,
}));

import { handlePluginTest } from "@/lib/db/test-connection";
import { ExecutionErrorType } from "@/lib/errors/execution-error-type";
import {
  canonicalize,
  type PredgeSignedAttestation,
  verifyPredgeSignal,
} from "@/plugins/predge/steps/predge-core";
import { readSignalStep } from "@/plugins/predge/steps/read-signal";
import { generateAIActionPrompts } from "@/plugins/registry";

const SCHEME = "veri402-ed25519-v1";
const WALLET = "0x1f9840a85d5aF5bf1D1762F925BDADdC4201F984";
const NOW = Date.parse("2026-09-16T12:00:00.000Z");

function toHex(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return Array.from(view)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

type Signer = { privateKey: CryptoKey; keyIdHex: string };

async function generateSigner(): Promise<Signer> {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const raw = await crypto.subtle.exportKey("raw", pair.publicKey);
  return { privateKey: pair.privateKey, keyIdHex: toHex(raw) };
}

type SignalOverrides = {
  wallet?: string;
  conviction?: number;
  action?: "accumulate" | "reduce" | "hold";
  window?: "7d" | "30d";
  issuedAt?: string;
  keyId?: string; // force a keyId different from the signer, for tamper cases
  scheme?: string; // force a scheme other than the one Predge stamps
  resource?: string; // force a resource other than conviction:<wallet>
  // Replace the whole payload, so a test can sign a body the declared type
  // forbids. The point of these cases is that the signature is valid and the
  // contents still are not what the step promises.
  payload?: Record<string, unknown>;
};

async function signSignal(
  signer: Signer,
  overrides: SignalOverrides = {}
): Promise<PredgeSignedAttestation> {
  const attestation = {
    scheme: overrides.scheme ?? SCHEME,
    resource:
      overrides.resource ??
      `conviction:${(overrides.wallet ?? WALLET).toLowerCase()}`,
    payload: overrides.payload ?? {
      wallet: overrides.wallet ?? WALLET,
      conviction: overrides.conviction ?? 82,
      action: overrides.action ?? ("accumulate" as const),
      window: overrides.window ?? ("30d" as const),
    },
    issuedAt: overrides.issuedAt ?? new Date(NOW).toISOString(),
    nonce: "0011223344556677",
    keyId: overrides.keyId ?? signer.keyIdHex,
  };
  const message = new TextEncoder().encode(canonicalize(attestation));
  const signature = await crypto.subtle.sign(
    { name: "Ed25519" },
    signer.privateKey,
    message
  );
  return {
    attestation,
    signature: toHex(signature),
  } as PredgeSignedAttestation;
}

let signer: Signer;

beforeAll(async () => {
  signer = await generateSigner();
});

describe("canonicalize", () => {
  it("sorts keys rather than emitting them in insertion order", () => {
    expect(canonicalize({ b: 1, a: 2 })).toBe('{"a":2,"b":1}');
    expect(canonicalize({ b: 1, a: 2 })).toBe(canonicalize({ a: 2, b: 1 }));
  });

  it("sorts by UTF-16 code unit, the order Array.prototype.sort gives", () => {
    // Predge's signer sorts the same way, so "B" before "a" and "10" before
    // "2" is the contract and not an accident of the default comparator.
    // Object.keys puts the integer-like keys first in numeric order, so this
    // only holds if the sort runs.
    expect(canonicalize({ a: 1, B: 2, 2: 3, 10: 4 })).toBe(
      '{"10":4,"2":3,"B":2,"a":1}'
    );
  });

  it("sorts keys at every depth, through an array", () => {
    expect(canonicalize({ b: { d: 1, c: 2 }, a: [{ y: 1, x: 2 }] })).toBe(
      '{"a":[{"x":2,"y":1}],"b":{"c":2,"d":1}}'
    );
  });

  it("keeps array order and separates elements with one comma", () => {
    expect(canonicalize([3, 1, 2])).toBe("[3,1,2]");
    expect(canonicalize({ a: [{ b: 1, a: 2 }, [1, 2], "x"] })).toBe(
      '{"a":[{"a":2,"b":1},[1,2],"x"]}'
    );
  });

  it("emits empty containers as JSON does", () => {
    expect(canonicalize({})).toBe("{}");
    expect(canonicalize([])).toBe("[]");
    expect(canonicalize({ a: {}, b: [] })).toBe('{"a":{},"b":[]}');
  });

  it("renders scalars as JSON", () => {
    expect(canonicalize(null)).toBe("null");
    expect(canonicalize(true)).toBe("true");
    expect(canonicalize(1.5)).toBe("1.5");
    expect(canonicalize("x")).toBe('"x"');
  });

  it("keeps a null-valued key and drops only an undefined-valued one", () => {
    expect(canonicalize({ a: null, b: undefined })).toBe('{"a":null}');
  });

  it("writes a value JSON.stringify has no output for as null", () => {
    // An undefined array element, which JSON.stringify also writes as null.
    // Without the fallback the element vanishes from the bytes and a shorter
    // array shares one signature with a longer one.
    expect(canonicalize(undefined)).toBe("null");
    expect(canonicalize([undefined, 1])).toBe("[null,1]");
    expect(canonicalize([undefined, 1])).toBe(JSON.stringify([undefined, 1]));
  });

  it("drops undefined-valued keys at every level, as Predge's signer does", () => {
    expect(
      canonicalize({ b: 1, a: undefined, c: { e: [1, "x"], d: undefined } })
    ).toBe('{"b":1,"c":{"e":[1,"x"]}}');
  });

  it("gives the same bytes before and after a JSON round trip", () => {
    // The verifier canonicalizes the parsed response, so whatever was signed
    // has to canonicalize identically once it has crossed the wire.
    const signed = { z: "last", a: { y: undefined, x: 1 }, n: null };
    expect(canonicalize(signed)).toBe(
      canonicalize(JSON.parse(JSON.stringify(signed)))
    );
  });

  // Keys and string values are both remote controlled, and their escaping is
  // the only thing stopping two payloads from sharing one signature's bytes.
  it("escapes a key that carries JSON punctuation", () => {
    expect(canonicalize({ 'a":1,"b': 2 })).toBe('{"a\\":1,\\"b":2}');
  });

  it("escapes a string value that carries JSON punctuation", () => {
    expect(canonicalize({ a: 'x","b":"y' })).toBe('{"a":"x\\",\\"b\\":\\"y"}');
  });

  it("gives a punctuated key different bytes from the keys it imitates", () => {
    expect(canonicalize({ 'a":1,"b': 2 })).not.toBe(
      canonicalize({ a: 1, b: 2 })
    );
  });

  it("gives a punctuated value different bytes from the fields it imitates", () => {
    expect(canonicalize({ a: 'x","b":"y' })).not.toBe(
      canonicalize({ a: "x", b: "y" })
    );
  });

  // A backslash is the other character that changes how the bytes parse, so an
  // escaper that handled only quotes would still emit a different object.
  it("escapes a backslash in a key and in a value", () => {
    expect(canonicalize({ "a\\": 1, b: 2 })).toBe('{"a\\\\":1,"b":2}');
    expect(canonicalize({ a: "x\\y" })).toBe('{"a":"x\\\\y"}');
  });

  it("emits bytes that parse back to the same value, punctuation and all", () => {
    // The general form of both forgeries: the canonical bytes have to be JSON
    // for the value that produced them, not JSON for some other value.
    const hostile = {
      'a":1,"b': 'x","y',
      "c\\": "l\nl",
      d: { "{e}": "[f]" },
    };
    const bytes = canonicalize(hostile);
    expect(canonicalize(JSON.parse(bytes))).toBe(bytes);
  });

  it("escapes newlines, tabs and carriage returns in a key and a value", () => {
    expect(canonicalize({ a: "l1\nl2\tx\r" })).toBe('{"a":"l1\\nl2\\tx\\r"}');
    expect(canonicalize({ "k\n": 1 })).toBe('{"k\\n":1}');
  });

  it("escapes the other control characters as \\u escapes", () => {
    expect(canonicalize({ a: "\u0000\u001f" })).toBe('{"a":"\\u0000\\u001f"}');
  });

  it("escapes a lone surrogate rather than emitting it raw", () => {
    // The bytes Predge signs are well-formed JSON, so an unpaired surrogate
    // has to come out escaped here too.
    expect(canonicalize({ a: "\ud800" })).toBe('{"a":"\\ud800"}');
    expect(canonicalize({ a: "\ud800" })).toBe(JSON.stringify({ a: "\ud800" }));
  });

  it("keeps non-ASCII literal rather than escaping it", () => {
    // Predge's signer hashes the same bytes, so the encoding of a non-ASCII
    // value is part of the contract.
    expect(canonicalize({ a: "café ☕" })).toBe('{"a":"café ☕"}');
  });
});

describe("verifyPredgeSignal", () => {
  it("accepts a signal signed by the pinned key, about the wallet, and fresh", async () => {
    const signed = await signSignal(signer);
    const result = await verifyPredgeSignal(signed, {
      requestedWallet: WALLET,
      expectedKeyId: signer.keyIdHex,
      now: NOW,
    });
    expect(result.verified).toBe(true);
    expect(result.reason).toBeUndefined();
    expect(result.subjectMatch).toBe(true);
    expect(result.signer).toBe(signer.keyIdHex);
  });

  it("rejects a validly signed envelope stamped with another scheme", async () => {
    // The scheme is signed, so the pinned key signing a different scheme is
    // reachable: it is the same envelope under another signing contract, and
    // the step is only willing to read the one Predge stamps.
    const signed = await signSignal(signer, { scheme: "veri402-ed25519-v2" });
    const result = await verifyPredgeSignal(signed, {
      requestedWallet: WALLET,
      expectedKeyId: signer.keyIdHex,
      now: NOW,
    });
    expect(result.verified).toBe(false);
    expect(result.reason).toMatch(/unexpected scheme/i);
    expect(result.subjectMatch).toBe(false);
  });

  it("rejects a signer that is not the pinned Predge key by default", async () => {
    // No expectedKeyId override, so the default pinned Predge key applies. A
    // signal minted with any other keypair must not verify -- this is the
    // responder-chooses-its-own-key hole, closed.
    const signed = await signSignal(signer);
    const result = await verifyPredgeSignal(signed, {
      requestedWallet: WALLET,
      now: NOW,
    });
    expect(result.verified).toBe(false);
    expect(result.reason).toMatch(/pinned Predge key/i);
  });

  it("rejects a signal signed by a different key than the pin", async () => {
    const attacker = await generateSigner();
    const signed = await signSignal(attacker);
    const result = await verifyPredgeSignal(signed, {
      requestedWallet: WALLET,
      expectedKeyId: signer.keyIdHex,
      now: NOW,
    });
    expect(result.verified).toBe(false);
    expect(result.reason).toMatch(/pinned Predge key/i);
  });

  it("rejects a tampered payload", async () => {
    const signed = await signSignal(signer);
    signed.attestation.payload.conviction = 99; // flip after signing
    const result = await verifyPredgeSignal(signed, {
      requestedWallet: WALLET,
      expectedKeyId: signer.keyIdHex,
      now: NOW,
    });
    expect(result.verified).toBe(false);
    expect(result.reason).toMatch(/signature does not match/i);
  });

  it("rejects a correctly signed signal about a different wallet", async () => {
    const other = "0x000000000000000000000000000000000000dead";
    const signed = await signSignal(signer, { wallet: other });
    const result = await verifyPredgeSignal(signed, {
      requestedWallet: WALLET,
      expectedKeyId: signer.keyIdHex,
      now: NOW,
    });
    expect(result.verified).toBe(false);
    expect(result.subjectMatch).toBe(false);
    expect(result.reason).toMatch(/different wallet/i);
  });

  it("rejects a stale attestation", async () => {
    const oldIssued = new Date(NOW - 3_600_000).toISOString(); // 1h old
    const signed = await signSignal(signer, { issuedAt: oldIssued });
    const result = await verifyPredgeSignal(signed, {
      requestedWallet: WALLET,
      expectedKeyId: signer.keyIdHex,
      maxAgeSeconds: 600,
      now: NOW,
    });
    expect(result.verified).toBe(false);
    expect(result.reason).toMatch(/stale/i);
  });

  it("rejects an attestation issued in the future", async () => {
    const futureIssued = new Date(NOW + 5 * 60_000).toISOString();
    const signed = await signSignal(signer, { issuedAt: futureIssued });
    const result = await verifyPredgeSignal(signed, {
      requestedWallet: WALLET,
      expectedKeyId: signer.keyIdHex,
      now: NOW,
    });
    expect(result.verified).toBe(false);
    expect(result.reason).toMatch(/future/i);
  });

  it("matches wallets case-insensitively", async () => {
    const signed = await signSignal(signer, { wallet: WALLET.toLowerCase() });
    const result = await verifyPredgeSignal(signed, {
      requestedWallet: WALLET.toUpperCase().replace("0X", "0x"),
      expectedKeyId: signer.keyIdHex,
      now: NOW,
    });
    expect(result.verified).toBe(true);
  });

  it("rejects a requested wallet that is not an EVM address", async () => {
    const result = await verifyPredgeSignal(await signSignal(signer), {
      requestedWallet: "hello",
      expectedKeyId: signer.keyIdHex,
      now: NOW,
    });
    expect(result.verified).toBe(false);
    expect(result.reason).toMatch(/not an EVM address/);
    expect(result.subjectMatch).toBe(false);
  });

  it("does not bind two non-addresses to each other", async () => {
    // Prepending 0x to anything made "hello" on both sides bind, and this
    // resource then matched as well, so the envelope verified. Both sides now
    // normalize to nothing, which must not compare as a match.
    const signed = await signSignal(signer, {
      wallet: "hello",
      resource: "conviction:0xhello",
    });
    const result = await verifyPredgeSignal(signed, {
      requestedWallet: "hello",
      expectedKeyId: signer.keyIdHex,
      now: NOW,
    });
    expect(result.verified).toBe(false);
    expect(result.subjectMatch).toBe(false);
  });

  it("fails closed on a max age outside 0-3600, NaN included", async () => {
    // NaN matters most: `ageMs > NaN` is false, so it used to pass every
    // attestation as fresh.
    const signed = await signSignal(signer);
    for (const maxAgeSeconds of [
      3601,
      -1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
    ]) {
      const result = await verifyPredgeSignal(signed, {
        requestedWallet: WALLET,
        expectedKeyId: signer.keyIdHex,
        maxAgeSeconds,
        now: NOW,
      });
      expect(result.verified).toBe(false);
      expect(result.reason).toMatch(/max signal age must be 0-3600 seconds/);
    }
  });

  it("accepts an attestation inside the widest allowed window", async () => {
    const signed = await signSignal(signer, {
      issuedAt: new Date(NOW - 3_599_000).toISOString(),
    });
    const result = await verifyPredgeSignal(signed, {
      requestedWallet: WALLET,
      expectedKeyId: signer.keyIdHex,
      maxAgeSeconds: 3600,
      now: NOW,
    });
    expect(result.verified).toBe(true);
  });

  it("verifies a captured live signal against the default pin, no override", async () => {
    // A real 200 from https://api.predge.io/v1/signal/<wallet>, signed by the
    // production attestation key. This exercises the hardcoded
    // DEFAULT_PINNED_SIGNER (no expectedKeyId passed) against Predge's real
    // bytes, so a wrong keyId form or a canonicalization drift from the real
    // signer would fail here rather than pass invisibly. `now` is pinned near
    // issuedAt so freshness does not reject a stored fixture.
    const LIVE: PredgeSignedAttestation = {
      attestation: {
        scheme: "veri402-ed25519-v1",
        resource: "conviction:0x0224bb9eb0a5c9fd261ac9123a72cbdd5748292a",
        payload: {
          wallet: "0x0224bb9eb0a5c9fd261ac9123a72cbdd5748292a",
          conviction: 100,
          action: "accumulate",
          window: "30d",
        },
        issuedAt: "2026-09-17T08:41:47.097Z",
        nonce: "478637d087a23312fe549b4217cf97ec",
        keyId:
          "13fa3d18a369e6c71bf941563ba47822b30182273d5106a0e8fb61c5016352d9",
      },
      signature:
        "b8e960636ed0badfcb26ca364e91ebaaffce0ccf10bc1364ae00b73497a10493d5ea007b57d27c776e3121ab353492d5e9a731348e7d1b8c1c18848cc609bf05",
    };
    const result = await verifyPredgeSignal(LIVE, {
      requestedWallet: "0x0224bb9eb0a5c9fd261ac9123a72cbdd5748292a",
      now: Date.parse(LIVE.attestation.issuedAt) + 1000,
    });
    expect(result.verified).toBe(true);
    expect(result.signer).toBe(
      "13fa3d18a369e6c71bf941563ba47822b30182273d5106a0e8fb61c5016352d9"
    );
    expect(result.subjectMatch).toBe(true);
  });

  it("returns a clean verified:false on a malformed body instead of throwing", async () => {
    const bad: PredgeSignedAttestation[] = [
      {} as unknown as PredgeSignedAttestation,
      { attestation: {} } as unknown as PredgeSignedAttestation,
      {
        attestation: {
          scheme: SCHEME,
          keyId: 123,
          payload: { wallet: WALLET },
        },
        signature: "00",
      } as unknown as PredgeSignedAttestation,
      {
        attestation: {
          scheme: SCHEME,
          keyId: signer.keyIdHex,
          payload: { wallet: 123 },
        },
        signature: "00",
      } as unknown as PredgeSignedAttestation,
    ];
    for (const b of bad) {
      const result = await verifyPredgeSignal(b, {
        requestedWallet: WALLET,
        now: NOW,
      });
      expect(result.verified).toBe(false);
      expect(result.reason).toMatch(/malformed/i);
    }
  });
});

describe("readSignalStep", () => {
  beforeEach(() => {
    mockFetchCredentials.mockReset();
    safeFetch.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // The step reads the body as text and parses it itself (size cap first), so
  // the mock has to answer the way a real Response does rather than handing
  // back a pre-parsed object.
  function respondWithBody(body: string, headers: Record<string, string> = {}) {
    safeFetch.mockResolvedValue({
      ok: true,
      status: 200,
      statusText: "OK",
      headers: new Headers(headers),
      text: () => Promise.resolve(body),
    });
  }

  function respondWith(signed: PredgeSignedAttestation) {
    respondWithBody(JSON.stringify(signed));
  }

  function respondWithStatus(status: number, statusText = "") {
    safeFetch.mockResolvedValue({
      ok: false,
      status,
      statusText,
      headers: new Headers(),
      text: () => Promise.resolve(""),
    });
  }

  // A correctly signed envelope whose payload carries `body` verbatim, minted
  // with the key the step is told to pin. Signature valid, contents arbitrary:
  // exactly the case the shape checks exist for.
  async function signedPayload(body: Record<string, unknown>) {
    mockFetchCredentials.mockResolvedValue({
      PREDGE_SIGNER_KEY_ID: signer.keyIdHex,
    });
    respondWith(
      await signSignal(signer, {
        payload: body,
        issuedAt: new Date().toISOString(),
      })
    );
  }

  async function runStep() {
    return (await readSignalStep({
      wallet: WALLET,
      integrationId: "int_1",
    } as never)) as {
      success: boolean;
      error?: string;
      errorClass?: string;
      conviction?: unknown;
      action?: unknown;
      window?: unknown;
    };
  }

  it("succeeds with a verified signal when the pin matches", async () => {
    mockFetchCredentials.mockResolvedValue({
      PREDGE_SIGNER_KEY_ID: signer.keyIdHex,
    });
    // Fresh issuedAt so the step's real-clock freshness check passes whenever
    // the suite runs.
    respondWith(
      await signSignal(signer, { issuedAt: new Date().toISOString() })
    );

    const out = (await readSignalStep({
      wallet: WALLET,
      integrationId: "int_1",
    } as never)) as {
      success: boolean;
      conviction: number;
      signer: string;
      wallet: string;
    };

    expect(out.success).toBe(true);
    expect(out.conviction).toBe(82);
    expect(out.signer).toBe(signer.keyIdHex);
    // Normalized, which is the form the outbound read and the binding used.
    expect(out.wallet).toBe(WALLET.toLowerCase());
  });

  it("fails the step, not the data, when verification does not hold", async () => {
    // No credentials, so the default Predge pin applies and the test-key
    // signature is rejected. The step must error rather than return success
    // with an unverified payload beside it.
    mockFetchCredentials.mockResolvedValue({});
    respondWith(
      await signSignal(signer, { issuedAt: new Date().toISOString() })
    );

    const out = (await readSignalStep({
      wallet: WALLET,
      integrationId: "int_1",
    } as never)) as { success: boolean; error: string };

    expect(out.success).toBe(false);
    expect(out.error).toMatch(/did not verify/i);
    expect(out.error).toMatch(/pinned Predge key/i);
  });

  it("fails cleanly on a malformed 200 body rather than throwing", async () => {
    mockFetchCredentials.mockResolvedValue({});
    respondWithBody("{}"); // 200 with an empty body

    const out = (await readSignalStep({
      wallet: WALLET,
      integrationId: "int_1",
    } as never)) as { success: boolean; error: string };

    expect(out.success).toBe(false);
    expect(out.error).toMatch(/malformed/i);
  });

  // Attribution, not retry behaviour: a failure the operator's own config
  // produced should not be filed against Predge's uptime. The same two reasons
  // stay EXTERNAL when the operator configured nothing, because then they are
  // genuinely the upstream's doing.
  it("blames the operator for a pin mismatch only when they set the key id", async () => {
    mockFetchCredentials.mockResolvedValue({
      PREDGE_SIGNER_KEY_ID: "deadbeef",
    });
    respondWith(
      await signSignal(signer, { issuedAt: new Date().toISOString() })
    );

    const out = (await readSignalStep({
      wallet: WALLET,
      integrationId: "int_1",
    } as never)) as { success: boolean; errorClass: string };

    expect(out.success).toBe(false);
    expect(out.errorClass).toBe(ExecutionErrorType.USER);
  });

  it("blames Predge for a pin mismatch when the operator set nothing", async () => {
    mockFetchCredentials.mockResolvedValue({});
    respondWith(
      await signSignal(signer, { issuedAt: new Date().toISOString() })
    );

    const out = (await readSignalStep({
      wallet: WALLET,
      integrationId: "int_1",
    } as never)) as { success: boolean; errorClass: string };

    expect(out.success).toBe(false);
    expect(out.errorClass).toBe(ExecutionErrorType.EXTERNAL);
  });

  it("blames the operator for a malformed body only when they repointed the host", async () => {
    mockFetchCredentials.mockResolvedValue({
      PREDGE_SIGNAL_URL: "https://signals.example.internal",
    });
    respondWithBody("{}");

    const out = (await readSignalStep({
      wallet: WALLET,
      integrationId: "int_1",
    } as never)) as { success: boolean; errorClass: string };

    expect(out.success).toBe(false);
    expect(out.errorClass).toBe(ExecutionErrorType.USER);
  });

  it("blames Predge for a malformed body from the default host", async () => {
    mockFetchCredentials.mockResolvedValue({});
    respondWithBody("{}");

    const out = (await readSignalStep({
      wallet: WALLET,
      integrationId: "int_1",
    } as never)) as { success: boolean; errorClass: string };

    expect(out.success).toBe(false);
    expect(out.errorClass).toBe(ExecutionErrorType.EXTERNAL);
  });

  it("surfaces a wallet-required error before any fetch", async () => {
    mockFetchCredentials.mockResolvedValue({});
    const out = (await readSignalStep({
      wallet: "   ",
      integrationId: "int_1",
    } as never)) as { success: boolean; error: string };

    expect(out.success).toBe(false);
    expect(out.error).toMatch(/wallet address is required/i);
    expect(safeFetch).not.toHaveBeenCalled();
  });

  it("refuses a wallet that is not an EVM address before any fetch", async () => {
    mockFetchCredentials.mockResolvedValue({});
    const notAddresses = [
      "hello",
      "0xhello",
      WALLET.slice(0, -1), // one hex digit short
      WALLET.replace("aF5", "af5"), // mixed case with a broken EIP-55 checksum
    ];
    for (const wallet of notAddresses) {
      const out = (await readSignalStep({
        wallet,
        integrationId: "int_1",
      } as never)) as { success: boolean; error: string; errorClass: string };

      expect(out.success).toBe(false);
      expect(out.error).toMatch(/must be an EVM address/);
      expect(out.errorClass).toBe(ExecutionErrorType.USER);
    }
    expect(safeFetch).not.toHaveBeenCalled();
  });

  it("fetches the normalized address the signal service keys on", async () => {
    mockFetchCredentials.mockResolvedValue({
      PREDGE_SIGNER_KEY_ID: signer.keyIdHex,
    });
    respondWith(
      await signSignal(signer, { issuedAt: new Date().toISOString() })
    );

    // No 0x prefix and checksum case: still this wallet, sent lowercase.
    const out = (await readSignalStep({
      wallet: WALLET.slice(2),
      integrationId: "int_1",
    } as never)) as { success: boolean; wallet: string };

    expect(out.success).toBe(true);
    const [url] = safeFetch.mock.calls[0] as [string];
    expect(url).toBe(`https://api.predge.io/v1/signal/${WALLET.toLowerCase()}`);
    // What a downstream node receives has to be the address the signature was
    // bound to, not the un-prefixed string the author typed.
    expect(out.wallet).toBe(WALLET.toLowerCase());
  });

  it("refuses a max signal age outside 0-3600 before any fetch", async () => {
    // Above the ceiling is the value that switches freshness off; the others
    // used to be ignored, which ran the step on a window nobody chose.
    for (const value of ["3601", "86400", "-5", "abc", "Infinity"]) {
      mockFetchCredentials.mockResolvedValue({
        PREDGE_MAX_SIGNAL_AGE_SECONDS: value,
      });
      const out = await runStep();
      expect(out.success).toBe(false);
      expect(out.error).toMatch(
        /PREDGE_MAX_SIGNAL_AGE_SECONDS must be a number of seconds from 0 to 3600/
      );
      expect(out.errorClass).toBe(ExecutionErrorType.USER);
    }
    expect(safeFetch).not.toHaveBeenCalled();
  });

  it("honors a max signal age at the ceiling", async () => {
    mockFetchCredentials.mockResolvedValue({
      PREDGE_SIGNER_KEY_ID: signer.keyIdHex,
      PREDGE_MAX_SIGNAL_AGE_SECONDS: "3600",
    });
    // Fifty minutes old: stale under the 600s default, fresh under 3600.
    respondWith(
      await signSignal(signer, {
        issuedAt: new Date(Date.now() - 3_000_000).toISOString(),
      })
    );
    expect((await runStep()).success).toBe(true);
  });

  // The four reproductions from review, each run against the real step with the
  // real verifier and a correctly signed envelope. The signature holds in every
  // one of them: what fails is the shape of what it vouches for. Nothing is
  // coerced, and the error names the field, what arrived and what was expected.
  describe("payload shape, on a correctly signed envelope", () => {
    const GOOD = {
      wallet: WALLET,
      conviction: 82,
      action: "accumulate",
      window: "30d",
    };

    it("rejects a conviction that is a numeric string", async () => {
      await signedPayload({ ...GOOD, conviction: "99999" });
      const out = await runStep();

      // "99999" >= 80 coerces true in a template gate, so returning it at all
      // is the bug; the step must not return it as a string or as a number.
      expect(out.success).toBe(false);
      expect(out.conviction).toBeUndefined();
      expect(out.error).toMatch(/conviction/i);
      expect(out.error).toMatch(/finite number in 0-100/i);
      expect(out.error).toMatch(/string "99999"/);
    });

    it("rejects a missing conviction instead of succeeding without one", async () => {
      const { conviction: _omitted, ...withoutConviction } = GOOD;
      await signedPayload(withoutConviction);
      const out = await runStep();

      // The silent case: success with no conviction key renders empty in a
      // template and never fires a `conviction < 30` branch.
      expect(out.success).toBe(false);
      expect(out.error).toMatch(/conviction/i);
      expect(out.error).toMatch(/missing/i);
    });

    it("rejects an action that is an object", async () => {
      await signedPayload({ ...GOOD, action: { evil: 1 } });
      const out = await runStep();

      expect(out.success).toBe(false);
      expect(out.action).toBeUndefined();
      expect(out.error).toMatch(
        /action must be one of accumulate, reduce, hold/i
      );
      expect(out.error).toMatch(/got object/i);
    });

    it("rejects a conviction below the documented range", async () => {
      await signedPayload({ ...GOOD, conviction: -500 });
      const out = await runStep();

      expect(out.success).toBe(false);
      expect(out.error).toMatch(/conviction must be in 0-100/i);
      expect(out.error).toMatch(/got number -500/);
    });

    it("rejects a conviction above the documented range", async () => {
      await signedPayload({ ...GOOD, conviction: 101 });
      const out = await runStep();

      expect(out.success).toBe(false);
      expect(out.error).toMatch(/conviction must be in 0-100/i);
    });

    it("rejects a non-finite conviction", async () => {
      // JSON has no NaN, so this arrives as null from a real host; either way it
      // is not a number the gate can compare.
      await signedPayload({ ...GOOD, conviction: null });
      const out = await runStep();

      expect(out.success).toBe(false);
      expect(out.error).toMatch(/conviction/i);
      expect(out.error).toMatch(/got null/i);
    });

    it("rejects an unrecognised window", async () => {
      await signedPayload({ ...GOOD, window: "90d" });
      const out = await runStep();

      expect(out.success).toBe(false);
      expect(out.error).toMatch(/window must be one of 7d, 30d/i);
      expect(out.error).toMatch(/string "90d"/);
    });

    it("rejects an unrecognised action string", async () => {
      await signedPayload({ ...GOOD, action: "liquidate" });
      const out = await runStep();

      expect(out.success).toBe(false);
      expect(out.error).toMatch(/action must be one of/i);
    });

    it("accepts the documented shape at both ends of the range", async () => {
      for (const conviction of [0, 100]) {
        await signedPayload({ ...GOOD, conviction });
        const out = await runStep();
        expect(out.success).toBe(true);
        expect(out.conviction).toBe(conviction);
      }
    });

    it("still passes a well-formed signed envelope through unchanged", async () => {
      await signedPayload(GOOD);
      const out = await runStep();

      expect(out.success).toBe(true);
      expect(out.conviction).toBe(82);
      expect(typeof out.conviction).toBe("number");
      expect(out.action).toBe("accumulate");
      expect(out.window).toBe("30d");
    });

    it("blames Predge for a bad payload from the default host, the operator for their own", async () => {
      await signedPayload({ ...GOOD, conviction: "99999" });
      expect((await runStep()).errorClass).toBe(ExecutionErrorType.EXTERNAL);

      mockFetchCredentials.mockResolvedValue({
        PREDGE_SIGNER_KEY_ID: signer.keyIdHex,
        PREDGE_SIGNAL_URL: "https://signals.example.com",
      });
      expect((await runStep()).errorClass).toBe(ExecutionErrorType.USER);
    });
  });

  // Domain separation. `resource` is signed and was never read, so the only
  // thing telling a conviction signal apart from another attestation the same
  // key signed about the same wallet was the payload's field names.
  describe("resource binding", () => {
    it("rejects another signed product about the same wallet", async () => {
      mockFetchCredentials.mockResolvedValue({
        PREDGE_SIGNER_KEY_ID: signer.keyIdHex,
      });
      // A track-record envelope: same scheme, same key, same wallet, different
      // product and different payload fields.
      respondWith(
        await signSignal(signer, {
          resource: `track-record:${WALLET.toLowerCase()}`,
          payload: {
            wallet: WALLET,
            conviction_score: 91,
            verdict: "strong",
          },
          issuedAt: new Date().toISOString(),
        })
      );

      const out = await runStep();
      expect(out.success).toBe(false);
      expect(out.error).toMatch(/track-record:/);
      expect(out.error).toMatch(/expected "conviction:/);
    });

    it("rejects a conviction resource naming a different wallet", async () => {
      mockFetchCredentials.mockResolvedValue({
        PREDGE_SIGNER_KEY_ID: signer.keyIdHex,
      });
      respondWith(
        await signSignal(signer, {
          resource: "conviction:0x000000000000000000000000000000000000dead",
          issuedAt: new Date().toISOString(),
        })
      );

      const out = await runStep();
      expect(out.success).toBe(false);
      expect(out.error).toMatch(/expected "conviction:/);
    });

    it("blames the operator for a foreign resource only when they repointed the host", async () => {
      // A real Predge signature over another product is the same mistake as a
      // body that was never a Predge response, one layer in, so it is filed on
      // the same side of the fence.
      mockFetchCredentials.mockResolvedValue({
        PREDGE_SIGNER_KEY_ID: signer.keyIdHex,
      });
      respondWith(
        await signSignal(signer, {
          resource: `track-record:${WALLET.toLowerCase()}`,
          issuedAt: new Date().toISOString(),
        })
      );
      expect((await runStep()).errorClass).toBe(ExecutionErrorType.EXTERNAL);

      mockFetchCredentials.mockResolvedValue({
        PREDGE_SIGNER_KEY_ID: signer.keyIdHex,
        PREDGE_SIGNAL_URL: "https://signals.example.com",
      });
      expect((await runStep()).errorClass).toBe(ExecutionErrorType.USER);
    });
  });

  // Every non-200 branch of fetchSignedSignal, which the suite used to leave
  // unasserted: they did fail closed, nothing held them to it.
  describe("non-200 responses", () => {
    beforeEach(() => {
      mockFetchCredentials.mockResolvedValue({});
    });

    it("reports a 404 as no signal for the wallet, blamed on the caller", async () => {
      respondWithStatus(404, "Not Found");
      const out = await runStep();
      expect(out.success).toBe(false);
      expect(out.error).toMatch(/no predge signal for this wallet/i);
      expect(out.errorClass).toBe(ExecutionErrorType.USER);
    });

    it("reports a 402 as the wrong endpoint for this plugin", async () => {
      respondWithStatus(402, "Payment Required");
      const out = await runStep();
      expect(out.success).toBe(false);
      expect(out.error).toMatch(/requires payment/i);
      expect(out.errorClass).toBe(ExecutionErrorType.USER);
    });

    it("treats a 429 as the upstream's, not the author's configuration", async () => {
      respondWithStatus(429, "Too Many Requests");
      const out = await runStep();
      expect(out.success).toBe(false);
      expect(out.error).toMatch(/rate limiting/i);
      expect(out.errorClass).toBe(ExecutionErrorType.EXTERNAL);
    });

    it("surfaces a 500 as the upstream's", async () => {
      respondWithStatus(500, "Internal Server Error");
      const out = await runStep();
      expect(out.success).toBe(false);
      expect(out.error).toMatch(/HTTP 500/);
      expect(out.errorClass).toBe(ExecutionErrorType.EXTERNAL);
    });

    it("surfaces an unexpected 4xx as the caller's", async () => {
      respondWithStatus(418, "I'm a teapot");
      const out = await runStep();
      expect(out.success).toBe(false);
      expect(out.error).toMatch(/HTTP 418/);
      expect(out.errorClass).toBe(ExecutionErrorType.USER);
    });

    it("fails closed on a body that is not JSON", async () => {
      respondWithBody("<html>proxy error</html>");
      const out = await runStep();
      expect(out.success).toBe(false);
      expect(out.error).toMatch(/not valid JSON/i);
    });

    it("refuses an oversized body on its declared length, before reading it", async () => {
      const text = vi.fn(() => Promise.resolve("{}"));
      safeFetch.mockResolvedValue({
        ok: true,
        status: 200,
        statusText: "OK",
        headers: new Headers({ "content-length": String(10 * 1024 * 1024) }),
        text,
      });

      const out = await runStep();
      expect(out.success).toBe(false);
      expect(out.error).toMatch(/over the .* byte limit/i);
      expect(text).not.toHaveBeenCalled();
    });

    it("refuses an oversized body that did not declare its length", async () => {
      respondWithBody("x".repeat(64 * 1024 + 1));
      const out = await runStep();
      expect(out.success).toBe(false);
      expect(out.error).toMatch(/byte limit/i);
    });

    it("reports a blocked SSRF target as the operator's configuration", async () => {
      mockFetchCredentials.mockResolvedValue({
        PREDGE_SIGNAL_URL: "http://169.254.169.254",
      });
      const safeFetchModule = await import("@/lib/safe-fetch");
      // The mock replaces SsrfBlockedError with a plain Error subclass, so its
      // constructor takes a message where the real one takes a details object.
      const MockSsrfBlockedError =
        safeFetchModule.SsrfBlockedError as unknown as new (
          message: string
        ) => Error;
      vi.mocked(safeFetchModule.assertUrlIsPublic).mockRejectedValueOnce(
        new MockSsrfBlockedError("link-local address")
      );

      const out = await runStep();
      expect(out.success).toBe(false);
      expect(out.error).toMatch(/not allowed/i);
      expect(out.errorClass).toBe(ExecutionErrorType.USER);
      expect(safeFetch).not.toHaveBeenCalled();
    });

    it("blames the operator for a signal URL that does not parse", async () => {
      mockFetchCredentials.mockResolvedValue({
        PREDGE_SIGNAL_URL: "api.predge.io",
      });

      const out = await runStep();
      expect(out.success).toBe(false);
      expect(out.error).toMatch(/not a valid URL/i);
      expect(out.errorClass).toBe(ExecutionErrorType.USER);
      expect(safeFetch).not.toHaveBeenCalled();
    });
  });
});

describe("AI workflow generation", () => {
  it("seeds the wallet with a template reference, not a literal address", () => {
    // Every generated node is prefilled with this, and any literal wallet
    // eventually leaves the re-ranked set and starts returning 404.
    const line = generateAIActionPrompts()
      .split("\n")
      .find((entry) => entry.includes("(predge/read-signal): "));
    if (!line) {
      throw new Error("no prompt line for predge/read-signal");
    }
    const example = JSON.parse(line.slice(line.indexOf("{"))) as Record<
      string,
      unknown
    >;
    expect(example).toEqual({
      actionType: "predge/read-signal",
      wallet: "{{Trigger.wallet}}",
    });
  });
});

// The Test button runs testPredge, which uses the raw fetch global (test.ts is
// client-reachable and cannot import safe-fetch). What keeps it off internal
// addresses is handlePluginTest running assertUrlIsPublic on every url-typed
// form field first, so these run the real Predge plugin definition through it.
describe("Test button guard for the Predge Signal URL", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("refuses a link-local signal URL before testPredge runs", async () => {
    const safeFetchModule = await import("@/lib/safe-fetch");
    const MockSsrfBlockedError =
      safeFetchModule.SsrfBlockedError as unknown as new (
        message: string
      ) => Error;
    vi.mocked(safeFetchModule.assertUrlIsPublic).mockRejectedValueOnce(
      new MockSsrfBlockedError(
        "Outbound request to 169.254.169.254 blocked by SSRF policy (link-local)."
      )
    );
    // Never a real request, even if the guard regresses: on a cloud CI runner
    // this address is the instance metadata service.
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("the network must not be reached"));

    const result = await handlePluginTest("predge", {
      PREDGE_SIGNAL_URL: "http://169.254.169.254",
    });

    expect(result.status).toBe("error");
    expect(result.message).toMatch(/^Predge Signal URL: .*link-local/);
    expect(safeFetchModule.assertUrlIsPublic).toHaveBeenCalledWith(
      "http://169.254.169.254"
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("lets a public signal URL through to testPredge", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          keys: [
            {
              public_key:
                "13fa3d18a369e6c71bf941563ba47822b30182273d5106a0e8fb61c5016352d9",
              active: true,
              role: "attestation",
            },
          ],
        }),
        { status: 200 }
      )
    );

    const result = await handlePluginTest("predge", {
      PREDGE_SIGNAL_URL: "https://signals.example.com",
    });

    expect(result).toEqual({
      status: "success",
      message: "Connection successful",
    });
    const [url] = fetchSpy.mock.calls[0] as [string];
    expect(url).toBe(
      "https://signals.example.com/.well-known/predge-keys.json"
    );
  });
});
