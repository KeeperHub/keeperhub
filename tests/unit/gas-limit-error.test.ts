import { ethers } from "ethers";
import { describe, expect, it } from "vitest";
import {
  assertGasLimitFits,
  hasOutOfGasEvidence,
  isRevertAnswer,
} from "@/lib/web3/gas-limit-error";

const SEPOLIA = 11_155_111;
const BASE = 8453;
const CAP = BigInt(2 ** 24);
const BLOCK = BigInt(30_000_000);
const HYPEREVM = 999;
const HUGE = BigInt(10) ** BigInt(12);

describe("network gas limit", () => {
  it("accepts a limit exactly at the 2^24 cap or the block gas limit", () => {
    expect(() => assertGasLimitFits(CAP, SEPOLIA, BLOCK)).not.toThrow();
    expect(() => assertGasLimitFits(BLOCK, BASE, BLOCK)).not.toThrow();
  });

  it("refuses one gas above either", () => {
    expect(() => assertGasLimitFits(CAP + BigInt(1), SEPOLIA, BLOCK)).toThrow(
      `Gas Limit ${CAP + BigInt(1)} is above the network's limit of ${CAP}.`
    );
    expect(() => assertGasLimitFits(BLOCK + BigInt(1), BASE, BLOCK)).toThrow(
      `above the network's limit of ${BLOCK}`
    );
  });

  it("applies no 2^24 cap on a chain without it", () => {
    expect(() =>
      assertGasLimitFits(BigInt(20_000_000), BASE, BLOCK)
    ).not.toThrow();
  });

  it("reads a missing or zero block gas limit as unknown", () => {
    expect(() =>
      assertGasLimitFits(CAP + BigInt(1), SEPOLIA, BigInt(0))
    ).toThrow(`above the network's limit of ${CAP}`);
    expect(() => assertGasLimitFits(HUGE, BASE, BigInt(0))).not.toThrow();
    expect(() => assertGasLimitFits(HUGE, BASE, undefined)).not.toThrow();
  });

  it("does not take a small latest block's limit as the cap where block sizes mix", () => {
    // HyperEVM: small fast blocks of about 2 to 3M gas, a 30M block about once a minute.
    expect(() =>
      assertGasLimitFits(BigInt(10_000_000), HYPEREVM, BigInt(3_000_000))
    ).not.toThrow();
  });
});

describe("out-of-gas evidence", () => {
  const nodeError = (message: string, data: string | null = null) => ({
    data,
    info: { error: { message } },
  });

  it.each([
    "out of gas",
    "EVM error OutOfGas",
    "OOG",
    "ReentrancySentryOOG",
    "intrinsic gas too low",
    "gas required exceeds allowance (30000)",
  ])("counts %s", (message) => {
    expect(hasOutOfGasEvidence(nodeError(message))).toBe(true);
  });

  it("counts revert data nested under .error or .info.error", () => {
    expect(
      hasOutOfGasEvidence({
        message: "call failed",
        error: { message: "execution reverted", data: "0xdeadbeef" },
      })
    ).toBe(true);
    expect(
      hasOutOfGasEvidence({
        info: { error: { message: "execution reverted", data: "0xdeadbeef" } },
      })
    ).toBe(true);
  });

  it("counts revert data, but not empty data or other words", () => {
    expect(
      hasOutOfGasEvidence(nodeError("execution reverted", "0xdeadbeef"))
    ).toBe(true);
    expect(hasOutOfGasEvidence(nodeError("execution reverted", "0x"))).toBe(
      false
    );
    expect(hasOutOfGasEvidence(nodeError("rate limit reached"))).toBe(false);
  });
});

describe("revert answer", () => {
  /** An eth_call error as ethers v6 builds it from a node's JSON-RPC error answer. */
  const nodeCallError = (answer: {
    code: number;
    message: string;
    data?: string;
  }): Error => {
    const provider = new ethers.JsonRpcProvider("http://127.0.0.1:1", 1, {
      staticNetwork: true,
    });
    try {
      return provider.getRpcError(
        {
          method: "eth_call",
          params: [{ to: `0x${"cc".repeat(20)}`, data: "0x" }],
          id: 1,
          jsonrpc: "2.0",
        },
        { id: 1, error: answer }
      );
    } finally {
      provider.destroy();
    }
  };
  const ERROR_STRING = `0x08c379a0${"0".repeat(62)}20${"0".repeat(62)}0141${"0".repeat(62)}`;

  it.each([
    ["revert words", { code: -32_000, message: "execution reverted" }],
    [
      "revert data with no words",
      { code: -32_000, message: "call failed", data: "0xdeadbeef" },
    ],
    [
      "an error string with an empty message",
      { code: 3, message: "", data: ERROR_STRING },
    ],
    ["JSON-RPC code 3 alone", { code: 3, message: "" }],
    [
      "Nethermind's older VM execution error",
      { code: -32_015, message: "VM execution error.", data: "Reverted 0x" },
    ],
    [
      "a text revert in non-hex data",
      { code: -32_000, message: "call failed", data: "Reverted" },
    ],
    ["out-of-gas words", { code: -32_000, message: "out of gas" }],
  ])("counts %s", (_name, answer) => {
    expect(isRevertAnswer(nodeCallError(answer))).toBe(true);
  });

  it.each([
    ["header not found", { code: -32_000, message: "header not found" }],
    [
      "header not found with empty data",
      { code: -32_000, message: "header not found", data: "0x" },
    ],
    ["a rate limit", { code: -32_005, message: "rate limit exceeded" }],
    [
      "non-hex data with no revert words",
      { code: -32_000, message: "call failed", data: "busy" },
    ],
  ])("does not count %s", (_name, answer) => {
    expect(isRevertAnswer(nodeCallError(answer))).toBe(false);
  });

  it("counts empty revert data only beside revert words", () => {
    expect(
      isRevertAnswer(
        nodeCallError({
          code: -32_000,
          message: "execution reverted",
          data: "0x",
        })
      )
    ).toBe(true);
  });

  it("does not read ethers' own missing revert data as the node's revert", () => {
    // No node answer kept: only ethers' words are left.
    const error = ethers.makeError("missing revert data", "CALL_EXCEPTION", {
      action: "call",
      data: null,
      reason: null,
      transaction: { to: null, data: "0x" },
      invocation: null,
      revert: null,
    });
    expect(isRevertAnswer(error)).toBe(false);
  });
});
