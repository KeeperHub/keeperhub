import { ethers } from "ethers";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import {
  decoderNameFor,
  decodeSigningIntent,
  SigningIntentDecoderName,
} from "@/lib/policy/signing-intent";

/**
 * The signing check judges a target, a selector and a value. A caller that
 * hands over an encoded blob is asking for the same signature, so the blob has
 * to be opened before the question can be answered.
 */

const TO = "0x1111111111111111111111111111111111111111";
const FROM_KEY =
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";

function signedTransferTx(): Promise<string> {
  const wallet = new ethers.Wallet(FROM_KEY);
  return wallet.signTransaction({
    to: TO,
    value: BigInt(1000),
    chainId: 8453,
    nonce: 0,
    gasLimit: BigInt(21_000),
    maxFeePerGas: BigInt(1_000_000_000),
    maxPriorityFeePerGas: BigInt(1_000_000_000),
  });
}

describe("reading an intent out of a serialized transaction", () => {
  it("recovers the target, the value and the sender from signed hex", async () => {
    const raw = await signedTransferTx();

    const intent = decodeSigningIntent(raw);

    expect(intent).not.toBeNull();
    expect(intent?.to?.toLowerCase()).toBe(TO);
    expect(intent?.value).toBe(BigInt(1000));
    expect(intent?.chainId).toBe(8453);
    // The sender is the whole point: a pre-signed blob names whose account it
    // spends from only in its signature.
    expect(intent?.from).toBe(new ethers.Wallet(FROM_KEY).address);
  });

  it("reads the same transaction when it arrives as base64", async () => {
    const raw = await signedTransferTx();
    const base64 = Buffer.from(raw.slice(2), "hex").toString("base64");

    const intent = decodeSigningIntent(base64);

    expect(decoderNameFor(base64)).toBe(
      SigningIntentDecoderName.BASE64_TRANSACTION
    );
    expect(intent?.to?.toLowerCase()).toBe(TO);
    expect(intent?.from).toBe(new ethers.Wallet(FROM_KEY).address);
  });

  it("carries the calldata so a rule about a selector still binds", async () => {
    const wallet = new ethers.Wallet(FROM_KEY);
    const data = `0xa9059cbb${"0".repeat(128)}`;
    const raw = await wallet.signTransaction({
      to: TO,
      data,
      chainId: 8453,
      nonce: 0,
      gasLimit: BigInt(100_000),
      maxFeePerGas: BigInt(1_000_000_000),
      maxPriorityFeePerGas: BigInt(1_000_000_000),
    });

    expect(decodeSigningIntent(raw)?.data).toBe(data);
  });
});

describe("reading an intent out of typed data", () => {
  it("names the holder and the recipient of an EIP-3009 authorization", () => {
    const payload = {
      domain: { chainId: 8453, verifyingContract: TO, name: "USDC" },
      primaryType: "TransferWithAuthorization",
      types: {},
      message: {
        from: "0x2222222222222222222222222222222222222222",
        to: "0x3333333333333333333333333333333333333333",
        value: "5000000",
      },
    };

    const intent = decodeSigningIntent(payload);

    expect(intent?.from).toBe("0x2222222222222222222222222222222222222222");
    expect(intent?.to).toBe("0x3333333333333333333333333333333333333333");
    expect(intent?.value).toBe(BigInt(5_000_000));
    expect(intent?.chainId).toBe(8453);
  });

  it("names the owner and the spender of a permit", () => {
    const intent = decodeSigningIntent({
      domain: { chainId: 1, verifyingContract: TO },
      primaryType: "Permit",
      types: {},
      message: {
        owner: "0x4444444444444444444444444444444444444444",
        spender: "0x5555555555555555555555555555555555555555",
        value: "1",
      },
    });

    expect(intent?.from).toBe("0x4444444444444444444444444444444444444444");
    expect(intent?.to).toBe("0x5555555555555555555555555555555555555555");
  });
});

describe("a payload nothing here recognises", () => {
  it.each([
    ["an empty string", ""],
    ["prose", "please sign this"],
    ["a bare hex word", "0xdead"],
    ["an object with no transaction in it", { note: "hello" }],
    ["null", null],
  ])("reads as unknown rather than as empty: %s", (_label, payload) => {
    // Null is what the caller must not treat as permission. Returning a blank
    // intent instead would read as "nothing to object to".
    expect(decodeSigningIntent(payload)).toBeNull();
  });
});

describe("a transaction already in field form", () => {
  it("is taken as it stands, sender included", () => {
    const intent = decodeSigningIntent({
      from: "0x6666666666666666666666666666666666666666",
      to: TO,
      value: BigInt(7),
      data: "0x",
      chainId: 10,
    });

    expect(decoderNameFor({ to: TO })).toBe(
      SigningIntentDecoderName.TRANSACTION_REQUEST
    );
    expect(intent?.from).toBe("0x6666666666666666666666666666666666666666");
    expect(intent?.value).toBe(BigInt(7));
    expect(intent?.chainId).toBe(10);
  });
});

describe("what the decoders refuse to read", () => {
  it("leaves an address that is not one absent", () => {
    // Passing junk on would put it in front of the ownership lookup and the
    // identifier builder as though it were an account.
    expect(decodeSigningIntent({ to: "not-an-address" })).toBeNull();
  });

  it("refuses hex that does not carry whole bytes", () => {
    expect(decodeSigningIntent("0xabc")).toBeNull();
  });

  it("refuses a string that merely looks like base64", () => {
    // Buffer.from drops what it cannot read, so without a round trip this
    // decoded to bytes and was judged as though it were a transaction.
    expect(decodeSigningIntent("////////")).toBeNull();
  });

  it("keeps a chain id only when it is a real one", () => {
    const intent = decodeSigningIntent({ to: TO, chainId: 0 });

    expect(intent?.chainId).toBeNull();
  });

  it("reads calldata only when it is hex", () => {
    const intent = decodeSigningIntent({ to: TO, data: "pay the invoice" });

    expect(intent?.data).toBeNull();
  });

  it("names no decoder for a payload nothing recognises", () => {
    expect(decoderNameFor({ nothing: "here" })).toBeNull();
  });
});
