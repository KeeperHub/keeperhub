import type { ethers } from "ethers";
import { AbiCoder, id } from "ethers";
import { describe, expect, it, vi } from "vitest";
import {
  drainAmount,
  drainTokenAmount,
  extraNetworkFee,
  paysFeeInToken,
} from "@/lib/web3/drain-amount";

const TOKEN = `0x${"ab".repeat(20)}`;
const ARC_USDC = "0x3600000000000000000000000000000000000000";
const GWEI = BigInt(10) ** BigInt(9);

const oracle = (l1Fee: number, operatorFee: number) => {
  const call = vi.fn(async ({ data }: { data: string }) =>
    AbiCoder.defaultAbiCoder().encode(
      ["uint256"],
      [
        data.startsWith(id("getOperatorFee(uint256)").slice(0, 10))
          ? operatorFee
          : l1Fee,
      ]
    )
  );
  return { call, runner: { call } as unknown as ethers.ContractRunner };
};

describe("what stays behind for the fee", () => {
  it.each([10, 130, 1301, 8453, 84_532, 11_155_420])(
    "keeps the Ethereum fee back on chain %i, twice, and the operator's",
    async (chainId) => {
      const { runner } = oracle(700, 5);
      expect(await extraNetworkFee(runner, chainId, BigInt(21_000))).toBe(
        BigInt(1405)
      );
    }
  );

  it("asks nothing on other chains", async () => {
    const { call, runner } = oracle(700, 5);
    expect(await extraNetworkFee(runner, 1, BigInt(21_000))).toBe(BigInt(0));
    expect(call).not.toHaveBeenCalled();
  });

  it("refuses rather than guess when that fee cannot be read", async () => {
    const runner = {
      call: () => Promise.reject(new Error("down")),
    } as unknown as ethers.ContractRunner;
    await expect(extraNetworkFee(runner, 8453, BigInt(21_000))).rejects.toThrow(
      "down"
    );
  });

  it("knows the tokens that pay their own fee", () => {
    expect(paysFeeInToken(4217, TOKEN)).toBe(true);
    expect(paysFeeInToken(42_431, TOKEN)).toBe(true);
    expect(paysFeeInToken(5042, ARC_USDC)).toBe(true);
    expect(paysFeeInToken(5042, TOKEN)).toBe(false);
    expect(paysFeeInToken(1, TOKEN)).toBe(false);
  });

  it("takes the fee out of the token there, rounded up", () => {
    const balance = BigInt(5_000_000);
    // 50,000 gas at 12 gwei is 600 millionths of a dollar.
    const fee = BigInt(50_000) * BigInt(12) * GWEI;
    expect(drainTokenAmount(balance, fee, 4217, TOKEN)).toBe(BigInt(4_999_400));
    expect(drainTokenAmount(balance, fee + BigInt(1), 4217, TOKEN)).toBe(
      BigInt(4_999_399)
    );
    expect(drainTokenAmount(balance, fee, 1, TOKEN)).toBe(balance);
  });

  it("refuses when nothing is left to send", () => {
    expect(() => drainAmount(BigInt(10), BigInt(10))).toThrow(
      "Balance is too low to cover network fee"
    );
    expect(drainAmount(BigInt(11), BigInt(10))).toBe(BigInt(1));
  });

  it("says so when there is nothing", () => {
    expect(() => drainAmount(BigInt(0), BigInt(0))).toThrow(
      "Nothing to withdraw"
    );
  });
});
