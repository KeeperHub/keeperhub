import {
  AbiCoder,
  decodeRlp,
  encodeRlp,
  type JsonRpcPayload,
  JsonRpcProvider,
  type JsonRpcResult,
  type RlpStructuredData,
  Wallet,
} from "ethers";
import { TxEnvelopeTempo } from "ox/tempo";
import { HttpRequestError } from "viem";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@sentry/nextjs", () => ({
  captureException: vi.fn(),
  captureMessage: vi.fn(),
}));

import { apiError } from "@/lib/api-error";
import { emitLogLine, rawConsole } from "@/lib/log/core";
import { ErrorCategory, logSystemError, logUserError } from "@/lib/logging";
import { resetMetricsCollector } from "@/lib/metrics";
import { consoleMetricsCollector } from "@/lib/metrics/collectors/console";
import {
  redactAllUrls,
  redactSecretUrls,
  scrubErrorText,
  scrubRpcUrls,
} from "@/lib/rpc/scrub-rpc-urls";
import { scrubSentryEvent } from "@/lib/rpc/scrub-sentry-event";
import {
  scrubLogLine,
  scrubSignedTransactions,
  scrubSignedTransactionsInPlace,
} from "@/lib/rpc/scrub-signed-transactions";
import { getErrorMessage } from "@/lib/utils";
import { redactErrorSecrets } from "@/lib/utils/redact";
import { OnChainPendingError } from "@/lib/web3/onchain-revert";

const MARKER = "[REDACTED-SIGNED-TX]";

const raw = rawConsole as unknown as Record<
  "debug" | "info" | "warn" | "error",
  (line: string) => void
>;

const wallet = new Wallet(`0x${"5a".repeat(32)}`);
const TO = `0x${"11".repeat(20)}`;
const HASH = `0x${"ab".repeat(32)}`;
const FAKE_KEY = "FAKE_TEST_KEY_DO_NOT_USE_AAAAAAAAAAAAAAAAAAAA";
const KEYED_URL = `https://lb.drpc.live/ethereum/${FAKE_KEY}`;

// A hex run in the middle of text: the exact-end rule applies.
function removedInText(hex: string): boolean {
  return (
    scrubSignedTransactions(`data="${hex}" end`) === `data="${MARKER}" end`
  );
}

// A hex run that ends the text: the cut-off rule applies.
function removedAtEnd(hex: string): boolean {
  return scrubSignedTransactions(`tx=${hex}`) === `tx=${MARKER}`;
}

// Deterministic PRNG (xorshift32) so a failing case is reproducible.
function makeRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 4_294_967_296;
  };
}

function randomHex(random: () => number, bytes: number): string {
  let out = "";
  for (let i = 0; i < bytes; i += 4) {
    out += Math.floor(random() * 4_294_967_296)
      .toString(16)
      .padStart(8, "0");
  }
  return out.slice(0, bytes * 2);
}

function signType(type: number, data = "0x", nonce = 0): Promise<string> {
  const base = { to: TO, nonce, gasLimit: 21_000, value: 0, data };
  if (type === 0) {
    return wallet.signTransaction({ ...base, type, chainId: 1, gasPrice: 1 });
  }
  if (type === 1) {
    return wallet.signTransaction({ ...base, type, chainId: 1, gasPrice: 1 });
  }
  return wallet.signTransaction({
    ...base,
    type: 2,
    chainId: 1,
    maxFeePerGas: 1,
    maxPriorityFeePerGas: 1,
  });
}

function signBlob(): Promise<string> {
  return wallet.signTransaction({
    type: 3,
    to: TO,
    nonce: 0,
    gasLimit: 21_000,
    chainId: 1,
    maxFeePerGas: 1,
    maxPriorityFeePerGas: 1,
    maxFeePerBlobGas: 1,
    blobVersionedHashes: [`0x01${"cd".repeat(31)}`],
  });
}

// An unsigned legacy tx with a hand-made signature tail; `items` overrides fields.
function legacyRlp(overrides: Record<number, RlpStructuredData> = {}): string {
  const fields: RlpStructuredData[] = [
    "0x",
    "0x01",
    "0x5208",
    TO,
    "0x",
    "0x",
    "0x1b",
    `0x${"22".repeat(32)}`,
    `0x${"33".repeat(32)}`,
  ];
  for (const [index, value] of Object.entries(overrides)) {
    fields[Number(index)] = value;
  }
  return encodeRlp(fields.filter((field) => field !== "DROP"));
}

function tempoTx(signatureBytes = 65): string {
  const envelope = TxEnvelopeTempo.from({
    chainId: 4217,
    calls: [{ to: TO as `0x${string}`, data: `0x${"ab".repeat(68)}` }],
    nonce: BigInt(1),
    nonceKey: BigInt(1),
    gas: BigInt(100_000),
    maxFeePerGas: BigInt(1),
    validBefore: 1_900_000_000,
  });
  const signed = TxEnvelopeTempo.from(envelope, {
    signature: {
      type: "secp256k1",
      signature: {
        r: BigInt(`0x8${"0".repeat(62)}1`),
        s: BigInt(`0x4${"0".repeat(62)}3`),
        yParity: 1,
      },
    },
  });
  const serialized = TxEnvelopeTempo.serialize(signed);
  if (signatureBytes === 65) {
    return serialized;
  }
  const items = decodeRlp(`0x${serialized.slice(4)}`) as RlpStructuredData[];
  items[items.length - 1] = `0x${"44".repeat(signatureBytes)}`;
  return `0x76${encodeRlp(items).slice(2)}`;
}

// Tempo with a key authorization: 15 fields, the list before the signature.
function tempoWithKeyAuthorization(): string {
  const items = decodeRlp(`0x${tempoTx().slice(4)}`) as RlpStructuredData[];
  items.splice(13, 0, ["0x01", TO, "0x"]);
  return `0x76${encodeRlp(items).slice(2)}`;
}

async function signSetCode(): Promise<string> {
  const authorization = await wallet.authorize({
    address: `0x${"22".repeat(20)}`,
    nonce: 0,
    chainId: 1,
  });
  return wallet.signTransaction({
    type: 4,
    to: TO,
    nonce: 0,
    gasLimit: 50_000,
    chainId: 1,
    maxFeePerGas: 1,
    maxPriorityFeePerGas: 1,
    authorizationList: [authorization],
  });
}

// A JsonRpcProvider whose node refuses eth_sendRawTransaction with `message`,
// so the error comes from ethers' own getRpcError.
class RefusingProvider extends JsonRpcProvider {
  readonly refusal: string;

  constructor(refusal: string) {
    super("http://127.0.0.1:1", 1, { staticNetwork: true });
    this.refusal = refusal;
  }

  override _send(
    payload: JsonRpcPayload | JsonRpcPayload[]
  ): Promise<JsonRpcResult[]> {
    const list = Array.isArray(payload) ? payload : [payload];
    return Promise.resolve(
      list.map((request) =>
        request.method === "eth_sendRawTransaction"
          ? ({
              id: request.id,
              error: { code: -32_000, message: this.refusal },
            } as unknown as JsonRpcResult)
          : { id: request.id, result: "0x1" }
      )
    );
  }
}

async function refusedSend(
  refusal: string,
  signed: string
): Promise<Error & Record<string, unknown>> {
  const provider = new RefusingProvider(refusal);
  try {
    await provider.broadcastTransaction(signed);
  } catch (error) {
    return error as Error & Record<string, unknown>;
  } finally {
    provider.destroy();
  }
  throw new Error("expected the send to be refused");
}

const REFUSALS = [
  ["insufficient funds for gas * price + value", "INSUFFICIENT_FUNDS"],
  ["nonce too low", "NONCE_EXPIRED"],
  ["replacement transaction underpriced", "REPLACEMENT_UNDERPRICED"],
  [
    "only replay-protected (EIP-155) transactions allowed over RPC",
    "UNSUPPORTED_OPERATION",
  ],
  ["something the node made up", "UNKNOWN_ERROR"],
] as const;

describe("scrubSignedTransactions: what is removed", () => {
  it("removes every envelope type KeeperHub can send", async () => {
    const preEip155 = await wallet.signTransaction({
      type: 0,
      to: TO,
      nonce: 0,
      gasLimit: 21_000,
      gasPrice: 1,
    });
    const authorization = await wallet.authorize({
      address: `0x${"22".repeat(20)}`,
      nonce: 0,
      chainId: 1,
    });
    const setCode = await wallet.signTransaction({
      type: 4,
      to: TO,
      nonce: 0,
      gasLimit: 50_000,
      chainId: 1,
      maxFeePerGas: 1,
      maxPriorityFeePerGas: 1,
      authorizationList: [authorization],
    });
    const txs = [
      preEip155,
      await signType(0),
      await signType(1),
      await signType(2),
      await signBlob(),
      setCode,
      tempoTx(),
      tempoWithKeyAuthorization(),
    ];
    for (const tx of txs) {
      expect(removedInText(tx)).toBe(true);
      expect(removedInText(tx.slice(2))).toBe(true);
      expect(removedInText(tx.toUpperCase().replace("0X", "0x"))).toBe(true);
    }
  });

  it("removes the blob network wrapper, with or without a version item", async () => {
    const blob = await signBlob();
    const body = decodeRlp(`0x${blob.slice(4)}`);
    const sidecar = [
      [`0x${"aa".repeat(1000)}`],
      [`0x${"bb".repeat(48)}`],
      [`0x${"cc".repeat(48)}`],
    ];
    const fourItems = `0x03${encodeRlp([body, ...sidecar]).slice(2)}`;
    const fiveItems = `0x03${encodeRlp([body, "0x01", ...sidecar]).slice(2)}`;
    expect(removedInText(fourItems)).toBe(true);
    expect(removedInText(fiveItems)).toBe(true);
    // Cut right after a whole body: the signed body is all there.
    const bodyHex = encodeRlp(body).slice(2);
    const wrapperLength = bodyHex.length / 2 + 4;
    const wrapperHeader =
      wrapperLength < 256
        ? `f8${wrapperLength.toString(16)}`
        : `f9${wrapperLength.toString(16).padStart(4, "0")}`;
    expect(removedAtEnd(`0x03${wrapperHeader}${bodyHex}`)).toBe(true);
    // A wrapper of 3 items is not a network form.
    const threeItems = `0x03${encodeRlp([body, ...sidecar.slice(1)]).slice(2)}`;
    expect(removedInText(threeItems)).toBe(false);
  });

  it("property: random signed transactions are always removed", async () => {
    const random = makeRandom(7);
    for (let i = 0; i < 60; i += 1) {
      const type = i % 3;
      const data = `0x${randomHex(random, Math.floor(random() * 400))}`;
      const signed = await signType(type, data, Math.floor(random() * 1e6));
      expect(scrubSignedTransactions(`tx=${signed}.`)).toBe(`tx=${MARKER}.`);
    }
  });

  it("property: a transaction cut off by the end of the text is removed", async () => {
    const random = makeRandom(5);
    const fixed = [await signBlob(), await signSetCode(), tempoTx()];
    fixed.push(tempoWithKeyAuthorization());
    for (let i = 0; i < 80; i += 1) {
      const data = `0x${randomHex(random, Math.floor(random() * 300))}`;
      const signed =
        i % 5 === 4
          ? (fixed[i % fixed.length] as string)
          : await signType(i % 3, data, i * 977);
      // Up to 32 bytes missing (within s or the signature), half bytes too.
      const missingNibbles = 1 + Math.floor(random() * 64);
      const truncated = signed.slice(0, -missingNibbles);
      expect(removedAtEnd(truncated)).toBe(true);
      // The same cut in the middle of text is not a whole transaction.
      expect(removedInText(truncated)).toBe(false);
    }
  });

  it("removes a cut of up to 97 bytes and keeps a longer one", () => {
    // A P256-sized Tempo signature (130 bytes): a 98-byte cut leaves all
    // fields, so only the byte bound decides.
    const p256 = tempoTx(130);
    expect(removedAtEnd(p256.slice(0, -194))).toBe(true);
    expect(removedAtEnd(p256.slice(0, -196))).toBe(false);
  });

  it("keeps a cut that leaves more than the last field missing", async () => {
    const signed = await signType(2, `0x${"cd".repeat(40)}`);
    // 40 bytes: s gone and r cut, so only the last two fields are touched.
    expect(removedAtEnd(signed.slice(0, -80))).toBe(true);
    // 70 bytes: s and r gone, within the byte bound but too few fields.
    expect(removedAtEnd(signed.slice(0, -140))).toBe(false);
  });

  it("removes a blob wrapper cut anywhere after its blobs", async () => {
    const body = decodeRlp(`0x${(await signBlob()).slice(4)}`);
    const commitments = Array.from({ length: 4 }, () => `0x${"bb".repeat(48)}`);
    const proofs = Array.from({ length: 4 }, () => `0x${"cc".repeat(48)}`);
    const wrapper = `0x03${encodeRlp([body, [`0x${"aa".repeat(1000)}`], commitments, proofs]).slice(2)}`;
    // Commitments and proofs are 2 x 197 bytes: cut 300 bytes, blobs whole.
    expect(removedAtEnd(wrapper.slice(0, -600))).toBe(true);
    // Cut inside the blobs, past the byte bound: not rebuildable.
    expect(removedAtEnd(wrapper.slice(0, -1400))).toBe(false);
  });
});

describe("scrubSignedTransactions: what is kept", () => {
  it("keeps hashes, addresses, selectors and ordinary revert data", () => {
    const coder = AbiCoder.defaultAbiCoder();
    const values = [
      HASH,
      TO,
      "0x08c379a0",
      `0x08c379a0${coder.encode(["string"], ["Ownable: caller is not the owner"]).slice(2)}`,
      `0x4e487b71${coder.encode(["uint256"], [17]).slice(2)}`,
      `0xe450d38c${coder.encode(["address", "uint256"], [TO, 5]).slice(2)}`,
      // Selectors whose first bytes look like an RLP list header.
      `0x12f84000${coder.encode(["uint256", "uint256", "uint256"], [1, 2, 3]).slice(2)}`,
      `0xf9010000${coder.encode(["uint256[]"], [[1, 2, 3, 4, 5, 6]]).slice(2)}`,
      `0xf8400001${coder.encode(["uint256", "uint256"], [7, 8]).slice(2)}`,
    ];
    for (const value of values) {
      const text = `execution reverted (data="${value}", hash=${HASH})`;
      expect(scrubSignedTransactions(text)).toBe(text);
    }
  });

  it("property: 200k ABI blobs and 20k Safe signature blobs are all kept", () => {
    const random = makeRandom(11);
    let removed = 0;
    for (let i = 0; i < 200_000; i += 1) {
      const words = 2 + Math.floor(random() * 12);
      const abi = `0x${randomHex(random, 4 + 32 * words)}`;
      // In the middle of text and at its end (the cut-off rule).
      if (
        scrubSignedTransactions(`data="${abi}"`) !== `data="${abi}"` ||
        scrubSignedTransactions(`data=${abi}`) !== `data=${abi}`
      ) {
        removed += 1;
      }
    }
    for (let i = 0; i < 20_000; i += 1) {
      const signatures = 1 + Math.floor(random() * 4);
      const blob = `0x${randomHex(random, 65 * signatures)}`;
      if (scrubSignedTransactions(`sigs=${blob}`) !== `sigs=${blob}`) {
        removed += 1;
      }
    }
    expect(removed).toBe(0);
  }, 60_000);

  it("property: blobs behind an exact list header still fail the item rules", () => {
    const random = makeRandom(23);
    const types = ["", "01", "02", "03", "04", "76"];
    const header = (type: string, length: number) =>
      `${type}${length < 256 ? `f8${length.toString(16).padStart(2, "0")}` : `f9${length.toString(16).padStart(4, "0")}`}`;
    // ABI-shaped words: addresses, small integers and full words.
    const word = () => {
      const pick = random();
      if (pick < 0.4) {
        return `${"00".repeat(12)}${randomHex(random, 20)}`;
      }
      return pick < 0.8
        ? `${"00".repeat(30)}${randomHex(random, 2)}`
        : randomHex(random, 32);
    };
    let removed = 0;
    for (let i = 0; i < 60_000; i += 1) {
      const type = types[i % types.length] as string;
      // Body kind and extra bytes drawn at random, so every type meets both
      // kinds and odd and even counts.
      const body =
        random() < 0.5
          ? randomHex(random, 60 + Math.floor(random() * 300))
          : `${randomHex(random, 4)}${Array.from({ length: 2 + Math.floor(random() * 10) }, word).join("")}`;
      const bytes = body.length / 2;
      const whole = `0x${header(type, bytes)}${body}`;
      // Header states 1 to 400 more bytes than the text holds: past the
      // 97-byte bound too, where only a blob wrapper with whole blobs counts.
      const extra = 1 + Math.floor(random() * 400);
      const cut = `0x${header(type, bytes + extra)}${body}`;
      if (removedInText(whole) || removedAtEnd(cut)) {
        removed += 1;
      }
    }
    expect(removed).toBe(0);
  }, 60_000);

  it("keeps a whole envelope followed by more hex in the same run", async () => {
    const signed = await signType(2);
    expect(removedInText(`${signed}00`)).toBe(false);
  });

  it("checks each rule of the envelope", () => {
    expect(removedInText(legacyRlp())).toBe(true);
    // Items that do not fill the list exactly: a stated length one too long.
    const tiled = legacyRlp();
    const broken = `${tiled.slice(0, 6)}${tiled.slice(6, 8) === "80" ? "81" : "80"}${tiled.slice(8)}`;
    expect(removedInText(broken)).toBe(false);
    // Wrong field count for the type.
    expect(removedInText(legacyRlp({ 4: "DROP" }))).toBe(false);
    // r or s longer than 32 bytes.
    expect(removedInText(legacyRlp({ 7: `0x${"22".repeat(33)}` }))).toBe(false);
    // r as a list.
    expect(removedInText(legacyRlp({ 7: [`0x${"22".repeat(32)}`] }))).toBe(
      false
    );
    // A type byte no transaction uses.
    expect(removedInText(`0x05${legacyRlp().slice(2)}`)).toBe(false);
    // Tempo signatures are at least 65 bytes.
    expect(removedInText(tempoTx(64))).toBe(false);
    expect(removedInText(tempoTx(66))).toBe(true);
  });

  it("checks the list header", () => {
    const filler = "ab".repeat(80);
    // Length bytes with a leading zero are not valid RLP.
    expect(removedAtEnd(`0xf90050${filler}`)).toBe(false);
    // A long-form header must state more than 55 bytes.
    expect(removedAtEnd(`0xf837${filler}`)).toBe(false);
    // Headers past 0xfb state a length over 4 GiB.
    expect(removedAtEnd(`0xfc0100000000${filler}`)).toBe(false);
    // Short-form list header.
    expect(removedAtEnd(`0xf7${filler}`)).toBe(false);
  });
});

// A long-form list around `payload` (hex, no 0x); `header` overrides it.
function relist(payload: string, header?: string): string {
  const length = payload.length / 2;
  return `0x${header ?? `f8${length.toString(16).padStart(2, "0")}`}${payload}`;
}

// The payload of an encoded long-form list with a one-byte length.
function payloadOf(list: string): string {
  return list.slice(6);
}

describe("scrubSignedTransactions: one rule at a time", () => {
  // Each case passes every rule but the one it names, so each rule decides.
  const legacy = payloadOf(legacyRlp());

  it("needs the items to fill the list", () => {
    expect(removedInText(relist(legacy))).toBe(true);
    // A tenth item whose header runs past the list end.
    expect(removedInText(relist(`${legacy}b9`))).toBe(false);
    // The last item (s) claims one byte more than the list holds.
    expect(removedInText(relist(legacy.slice(0, -2)))).toBe(false);
  });

  it("needs canonical integers", () => {
    // gasPrice is the second field: "01" right after the nonce "80".
    expect(legacy.slice(0, 4)).toBe("8001");
    const rest = legacy.slice(4);
    expect(removedInText(relist(`808105${rest}`))).toBe(false);
    expect(removedInText(relist(`80820001${rest}`))).toBe(false);
    expect(removedInText(relist(`8000${rest}`))).toBe(false);
    expect(removedInText(relist(`808180${rest}`))).toBe(true);
  });

  it("needs `to` to be empty or 20 bytes", () => {
    expect(removedInText(legacyRlp({ 3: `0x${"11".repeat(19)}` }))).toBe(false);
    expect(removedInText(legacyRlp({ 3: `0x${"11".repeat(21)}` }))).toBe(false);
    // Contract creation: an empty `to`.
    expect(removedInText(legacyRlp({ 3: "0x" }))).toBe(true);
  });

  it("needs lists and strings where the type puts them", () => {
    const type1 = (access: RlpStructuredData) =>
      `0x01${encodeRlp([
        "0x01",
        "0x",
        "0x01",
        "0x5208",
        TO,
        "0x",
        `0x${"ab".repeat(8)}`,
        access,
        "0x01",
        `0x${"22".repeat(32)}`,
        `0x${"33".repeat(32)}`,
      ]).slice(2)}`;
    expect(removedInText(type1([]))).toBe(true);
    expect(removedInText(type1("0x"))).toBe(false);
    expect(removedInText(legacyRlp({ 5: [] }))).toBe(false);
  });

  it("needs a canonical long-form length", () => {
    expect(
      removedInText(relist(legacy, `f900${(legacy.length / 2).toString(16)}`))
    ).toBe(false);
    // Over 4 GiB stated: no real transaction, even cut off at the text end.
    expect(removedAtEnd(`0xfc0100000000${legacy}`)).toBe(false);
    // A 55-byte payload must use the short form, so the long form is not RLP.
    const fields = (data: string) =>
      encodeRlp([
        "0x01",
        "0x",
        "0x",
        "0x",
        "0x",
        TO,
        "0x",
        data,
        [],
        "0x",
        "0x01",
        "0x01",
      ]);
    const short = fields(`0x${"ab".repeat(23)}`);
    expect(short.slice(2, 4)).toBe("f7");
    expect(removedInText(`0x02f837${short.slice(4)}`)).toBe(false);
    const long = fields(`0x${"ab".repeat(24)}`);
    expect(removedInText(`0x02${long.slice(2)}`)).toBe(true);
  });

  it("needs Tempo's field count and the blob wrapper's shapes", async () => {
    const tempo = decodeRlp(`0x${tempoTx().slice(4)}`) as RlpStructuredData[];
    const unsigned = tempo.slice(0, -1);
    unsigned[12] = [[`0x${"55".repeat(70)}`]];
    expect(removedInText(`0x76${encodeRlp(unsigned).slice(2)}`)).toBe(false);

    const body = decodeRlp(`0x${(await signBlob()).slice(4)}`);
    const wrapper = (blobs: RlpStructuredData) =>
      `0x03${encodeRlp([body, blobs, [`0x${"bb".repeat(48)}`], [`0x${"cc".repeat(48)}`]]).slice(2)}`;
    expect(removedInText(wrapper([`0x${"aa".repeat(100)}`]))).toBe(true);
    expect(removedInText(wrapper(`0x${"aa".repeat(100)}`))).toBe(false);
  });
});

describe("scrubSignedTransactions: robustness", () => {
  it("handles a 10M-character hex run without throwing", () => {
    const huge = `0x${"a".repeat(10_000_000)}`;
    const started = performance.now();
    expect(scrubSignedTransactions(huge)).toBe(huge);
    expect(scrubRpcUrls(` ${huge} `)).toBe(` ${huge} `);
    expect(performance.now() - started).toBeLessThan(5000);
  });

  it("runs in linear time on 200k-character inputs", () => {
    const inputs = [
      `0x${"a".repeat(200_000)}`,
      `0x02f9ffff${"a".repeat(200_000)}`,
      `0x${"b".repeat(115)} `.repeat(1700),
      "0x".repeat(100_000),
      "0".repeat(200_000),
      `${"f8".repeat(60)}g`.repeat(1600),
      `0x${"f8".repeat(100_000)}`,
    ];
    for (const input of inputs) {
      const started = performance.now();
      scrubSignedTransactions(input);
      scrubRpcUrls(input);
      expect(performance.now() - started).toBeLessThan(500);
    }
  });

  it("stays fast on 1 MB of hash-dense JSON and of 115-digit runs", () => {
    const random = makeRandom(3);
    const entry = () =>
      `{"hash":"0x${randomHex(random, 32)}","to":"0x${randomHex(random, 20)}","topics":["0x${randomHex(random, 32)}"]},`;
    const hashes = `[${Array.from({ length: 5500 }, entry).join("")}]`;
    const shortRuns = `${"b".repeat(115)}g`.repeat(8000);
    for (const input of [hashes, shortRuns]) {
      expect(input.length).toBeGreaterThan(900_000);
      const started = performance.now();
      expect(scrubSignedTransactions(input)).toBe(input);
      // A prefilter that retries inside each run took about 200-350 ms here.
      expect(performance.now() - started).toBeLessThan(150);
    }
  });

  it("stops walking a list after the most fields a transaction has", () => {
    // A whole long-form list of 2M one-byte items: valid RLP, not a tx.
    const items = "01".repeat(2_000_000);
    const run = `0x02fa1e8480${items}`;
    const started = performance.now();
    expect(scrubSignedTransactions(`data="${run}"`)).toBe(`data="${run}"`);
    expect(performance.now() - started).toBeLessThan(150);
  });

  it("fails closed when the check itself throws", () => {
    const hostile = {
      length: 500,
      toString: () => "a".repeat(500),
      replace: () => {
        throw new RangeError("Maximum call stack size exceeded");
      },
    } as unknown as string;
    expect(scrubSignedTransactions(hostile)).toBe("[REDACTED-UNCHECKED-TEXT]");
    // A log line keeps its JSON shape.
    const line = JSON.parse(scrubLogLine(hostile, "error")) as Record<
      string,
      string
    >;
    expect(line.level).toBe("error");
    expect(line.msg).toBe("[REDACTED-UNCHECKED-TEXT]");
    expect(typeof line.ts).toBe("string");
  });
});

describe("real ethers and viem send errors", () => {
  let signed: string;

  beforeAll(async () => {
    signed = await signType(2, `0x${"cd".repeat(68)}`);
  });

  it.each(REFUSALS)("removes the signed tx from %s", async (refusal, code) => {
    const error = await refusedSend(refusal, signed);
    expect(error.code).toBe(code);
    // Sanity: ethers did copy the signed bytes into the error.
    expect(error.message).toContain(signed.slice(2));

    for (const scrub of [
      scrubSignedTransactions,
      scrubRpcUrls,
      redactAllUrls,
      redactSecretUrls,
      redactErrorSecrets,
      scrubErrorText,
    ]) {
      const out = scrub(error.message);
      expect(out).not.toContain(signed.slice(2));
      expect(out).toContain(code);
    }
    expect(getErrorMessage(error)).not.toContain(signed.slice(2));
    expect(scrubErrorText(error)).not.toContain(signed.slice(2));

    scrubSignedTransactionsInPlace(error);
    expect(error.message).not.toContain(signed.slice(2));
    expect(String(error.stack)).not.toContain(signed.slice(2));
    expect(JSON.stringify(error)).not.toContain(signed.slice(2));
    expect(error.code).toBe(code);
  });

  it("removes the signed tx from a viem request error body", () => {
    const error = new HttpRequestError({
      body: { method: "eth_sendRawTransaction", params: [signed] },
      url: KEYED_URL,
      status: 500,
    });
    expect(error.message).toContain(signed.slice(2));
    const out = scrubErrorText(error);
    expect(out).not.toContain(signed.slice(2));
    expect(out).not.toContain(FAKE_KEY);
    expect(getErrorMessage(error)).not.toContain(signed.slice(2));
  });

  it("keeps the RPC node's reason, hashes and addresses next to a removed tx", () => {
    const text = `insufficient funds: balance 0, tx cost 42 (hash=${HASH}, to=${TO}, transaction="${signed}")`;
    const out = scrubSignedTransactions(text);
    expect(out).toBe(
      `insufficient funds: balance 0, tx cost 42 (hash=${HASH}, to=${TO}, transaction="${MARKER}")`
    );
    expect(scrubSignedTransactions(out)).toBe(out);
  });

  it("removes it from errors KeeperHub builds around a send error", async () => {
    const error = await refusedSend(REFUSALS[0][0], signed);
    const pending = new OnChainPendingError({
      message: `Transaction send outcome could not be determined (${error.message})`,
      transactionHash: HASH,
    });
    expect(pending.message).not.toContain(signed.slice(2));
    expect(pending.message).toContain("could not be determined");
  });
});

describe("scrubErrorText", () => {
  it("masks provider keys and removes signed txs from errors, strings and values", async () => {
    const signed = await signType(0);
    const text = `refused ${signed} at ${KEYED_URL}`;
    for (const value of [new Error(text), text, { toString: () => text }]) {
      const out = scrubErrorText(value);
      expect(out).toContain("refused");
      expect(out).toContain(MARKER);
      expect(out).not.toContain(FAKE_KEY);
    }
  });

  it("keeps a provider's reason after a host:port URL in a JSON body", () => {
    const body =
      'HTTP 422: {"callback":"https://hooks.example.com:8443/in","status":"rejected","reason":"recipient_not_allowed:ops@example.com"}';
    expect(scrubErrorText(new Error(body))).toBe(body);
  });

  it("keeps an address or tx hash in an explorer link", async () => {
    const hash = `0x${"ab".repeat(32)}`;
    const tx = `https://etherscan.io/tx/${hash}`;
    const address = `https://etherscan.io/address/0x${"Cd".repeat(20)}`;
    const block = `https://etherscan.io/block/${hash}`;
    const tenderly = `https://dashboard.tenderly.co/tx/mainnet/${hash}`;
    const text = `reverted, see ${tx} and ${address}/ and ${block} or ${tenderly}`;
    expect(scrubErrorText(new Error(text))).toBe(text);
    expect(redactSecretUrls(text)).toBe(text);
    const body = (await apiError(new Error(text), "Failed").json()) as {
      error: string;
    };
    expect(body.error).toBe(text);
  });

  it("masks a 0x + 64 hex path segment outside an explorer route", () => {
    const hex = `0x${"ab".repeat(32)}`;
    const sign = `https://api.example.com/sign/${hex}`;
    const node = `https://node.example.com/${hex}/rpc`;
    // "op" is also an RPC path segment (Optimism), not an explorer route.
    expect(scrubRpcUrls(`https://rpc.example.com/op/${hex}`)).toBe(
      "https://rpc.example.com/op/[REDACTED]"
    );
    expect(scrubRpcUrls(sign)).toBe("https://api.example.com/sign/[REDACTED]");
    expect(scrubErrorText(new Error(node))).toBe(
      "https://node.example.com/[REDACTED]/rpc"
    );
    expect(redactSecretUrls(`${sign} ${node}`)).toBe(
      "[REDACTED-URL] [REDACTED-URL]"
    );
  });

  it("still masks other 32+ character path segments", () => {
    const token = "FAKE_TEST_TOKEN_DO_NOT_USE_0123456789";
    expect(scrubErrorText(`see https://h.example/k/${token}`)).toBe(
      "see https://h.example/k/[REDACTED]"
    );
    for (const digits of [63, 65]) {
      const hex = `0x${"a".repeat(digits)}`;
      expect(scrubErrorText(`see https://h.example/tx/${hex}/x`)).toBe(
        "see https://h.example/tx/[REDACTED]/x"
      );
    }
    // Only a whole segment is exempt.
    const glued = `0x${"ab".repeat(32)}${"c".repeat(8)}`;
    expect(scrubErrorText(`https://h.example/tx/${glued}`)).toBe(
      "https://h.example/tx/[REDACTED]"
    );
  });
});

describe("scrubSignedTransactionsInPlace", () => {
  let signed: string;

  beforeAll(async () => {
    signed = await signType(1);
  });

  it("scrubs cause, AggregateError.errors, Map and Set values", () => {
    const inner = new Error(`refused ${signed}`);
    const aggregate = new AggregateError([inner, signed], "all failed");
    const withCause = new Error("outer", { cause: signed });
    const map = new Map<string, unknown>([
      ["tx", signed],
      [signed, "as a key"],
    ]);
    const set = new Set<unknown>([signed, { raw: signed }]);
    const holder = { aggregate, withCause, map, set };
    scrubSignedTransactionsInPlace(holder);
    expect(inner.message).toBe(`refused ${MARKER}`);
    expect(aggregate.errors[1]).toBe(MARKER);
    expect(withCause.cause).toBe(MARKER);
    expect(map.get("tx")).toBe(MARKER);
    expect(map.get(MARKER)).toBe("as a key");
    expect(map.has(signed)).toBe(false);
    expect([...set][0]).not.toBe(signed);
    expect(JSON.stringify([...set])).not.toContain(signed.slice(2));
  });

  it("never throws on throwing getters, Proxy traps or frozen objects", () => {
    const getter = {
      get boom(): string {
        throw new Error("boom");
      },
      tx: signed,
    };
    const trap = new Proxy(
      {},
      {
        ownKeys: () => {
          throw new Error("trap");
        },
      }
    );
    const frozen = Object.freeze({ tx: signed, nested: { tx: signed } });
    expect(() =>
      scrubSignedTransactionsInPlace({ getter, trap, frozen })
    ).not.toThrow();
    expect(getter.tx).toBe(MARKER);
    expect(frozen.tx).toBe(signed);
    expect(frozen.nested.tx).toBe(MARKER);
  });

  it("skips binary buffers and stops after a bounded walk", () => {
    const buffer = Buffer.alloc(2_000_000, 0xab);
    const started = performance.now();
    scrubSignedTransactionsInPlace({ buffer, bytes: new Uint8Array(buffer) });
    expect(performance.now() - started).toBeLessThan(200);

    const wide = Array.from({ length: 30_000 }, () => ({ tx: signed }));
    scrubSignedTransactionsInPlace(wide);
    expect(wide[0].tx).toBe(MARKER);
    expect(wide.at(-1)?.tx).toBe(signed);
  });

  it("counts every key and entry against the walk budget", () => {
    const numbers = new Array<number>(1_000_000).fill(1);
    const strings = Array.from(
      { length: 200_000 },
      () => `0x${"ab".repeat(70)}`
    );
    const holder = { first: signed, numbers, strings, last: signed };
    const started = performance.now();
    // false: the walk stopped early, so a caller can fall back to text.
    expect(scrubSignedTransactionsInPlace(holder)).toBe(false);
    expect(performance.now() - started).toBeLessThan(250);
    expect(holder.first).toBe(MARKER);
    // The budget ran out inside `numbers`, before the last key.
    expect(holder.last).toBe(signed);
    expect(scrubSignedTransactionsInPlace({ tx: signed })).toBe(true);
  });

  it("reports a field it could not write", () => {
    const details = Object.freeze({ raw: signed });
    // false: the caller must fall back to scrubbing text.
    expect(
      scrubSignedTransactionsInPlace({ success: false, error: "x", details })
    ).toBe(false);
    expect(details.raw).toBe(signed);
  });

  it("reports a write that did not take without throwing (sloppy mode, as the executor runs)", () => {
    // A set trap that reports success but stores nothing is what a frozen field does in sloppy mode.
    const target = { raw: signed };
    const silent = new Proxy(target, { set: () => true });
    expect(scrubSignedTransactionsInPlace({ details: silent })).toBe(false);
    expect(target.raw).toBe(signed);
  });

  it("reports a branch cut off by the depth limit", () => {
    const deep: Record<string, unknown> = { tx: signed };
    let top = deep;
    for (let i = 0; i < 40; i += 1) {
      top = { next: top };
    }
    expect(scrubSignedTransactionsInPlace(top)).toBe(false);
    expect(deep.tx).toBe(signed);
  });
});

describe("logging layer", () => {
  let signed: string;

  beforeAll(async () => {
    signed = await signType(0, `0x${"ef".repeat(40)}`);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetMetricsCollector();
  });

  function captureLines(): string[] {
    const lines: string[] = [];
    for (const level of ["debug", "info", "warn", "error"] as const) {
      vi.spyOn(raw, level).mockImplementation((line: string) => {
        lines.push(line);
      });
    }
    return lines;
  }

  it("emitLogLine removes signed txs from any field, nested or not", () => {
    const lines = captureLines();
    emitLogLine("error", {
      msg: `[Send] refused ${signed}`,
      info: { payload: { params: [signed] } },
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain(signed.slice(2));
    expect(JSON.parse(lines[0]).info.payload.params[0]).toBe(MARKER);
  });

  it("logUserError and logSystemError lines carry no signed tx or key", async () => {
    const lines = captureLines();
    const error = await refusedSend(REFUSALS[4][0], signed);
    const withUrl = new Error(`${error.message} at ${KEYED_URL}`);
    logUserError(ErrorCategory.TRANSACTION, "[Send] refused", error);
    logSystemError(ErrorCategory.TRANSACTION, "[Send] refused", withUrl);
    // Structured line plus the console metrics collector line, per call.
    expect(lines.length).toBeGreaterThanOrEqual(4);
    for (const line of lines) {
      expect(line).not.toContain(signed.slice(2));
      expect(line).not.toContain(FAKE_KEY);
    }
  });

  it("console metrics collector scrubs the error and labels it records", () => {
    const lines = captureLines();
    consoleMetricsCollector.recordError(
      "errors_total",
      new Error(`refused ${signed} via ${KEYED_URL}`, { cause: signed }),
      { detail: signed }
    );
    consoleMetricsCollector.recordWarning("warnings_total", {
      message: `refused ${signed}`,
      cause: signed,
    });
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(line).not.toContain(signed.slice(2));
      expect(line).not.toContain(FAKE_KEY);
    }
  });

  it("scrubSentryEvent removes signed txs from every part of the event", () => {
    const sdkInternals = { tx: signed };
    const event = {
      message: `refused ${signed}`,
      exception: { values: [{ value: `refused ${signed}` }] },
      breadcrumbs: [
        { message: `console ${signed}`, data: { arguments: [signed] } },
      ],
      extra: { payload: { params: [signed] } },
      contexts: { tx: { raw: signed } },
      request: { data: JSON.stringify({ signedTransaction: signed }) },
      sdkProcessingMetadata: sdkInternals,
    };
    scrubSentryEvent(event);
    const { sdkProcessingMetadata: _skipped, ...sent } = event;
    expect(JSON.stringify(sent)).not.toContain(signed.slice(2));
    // Never sent, so never walked.
    expect(sdkInternals.tx).toBe(signed);
  });

  it("apiError responses carry no signed tx or provider key", async () => {
    captureLines();
    const error = await refusedSend(REFUSALS[0][0], signed);
    const response = apiError(
      new Error(`${error.message} at ${KEYED_URL}`),
      "Failed to withdraw"
    );
    const body = (await response.json()) as { error: string };
    expect(body.error).not.toContain(signed.slice(2));
    expect(body.error).not.toContain(FAKE_KEY);
    expect(body.error).toContain("insufficient funds");

    const wrapped = new Error("Withdraw failed", { cause: error });
    const wrappedBody = (await apiError(wrapped, "Failed").json()) as {
      error: string;
    };
    expect(wrappedBody.error).not.toContain(signed.slice(2));
  });
});
