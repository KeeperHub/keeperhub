import { describe, expect, it } from "vitest";
import {
  amountText,
  amountToSend,
  judgeCoin,
  judgeToken,
  type Price,
  tokenPrice,
} from "@/lib/org/delete-money-rules";

const coin = (chainId: number, amount: number) => ({
  chainId,
  decimals: 9,
  raw: BigInt(Math.round(amount * 1e9)),
});
const token = (amount: number) => ({
  chainId: 1,
  tokenAddress: "0xabc",
  decimals: 6,
  raw: BigInt(Math.round(amount * 1e6)),
});
const usd = (value: number): Price => ({ kind: "known", usd: value });

describe("money that stops a delete", () => {
  it("accepts a rest of the coin below the fixed limit", () => {
    expect(judgeCoin(coin(1, 0.0031), 0)).toBe("accepted");
    expect(judgeCoin(coin(1, 0.0032), 0)).toBe("blocks");
  });

  it.each([
    [1, 0.0032],
    [10, 0.0032],
    [56, 0.011],
    [101, 0.085],
    [130, 0.0032],
    [137, 90],
    [999, 0.07],
    [4663, 0.0032],
    [5031, 32],
    [5042, 5],
    [8453, 0.0032],
    [9745, 215],
    [16_661, 75],
    [42_161, 0.0032],
    [43_114, 0.9],
  ])("on chain %i the fixed limit is %d", (chainId, limit) => {
    expect(judgeCoin(coin(chainId, limit * 0.99), 0)).toBe("accepted");
    expect(judgeCoin(coin(chainId, limit), 0)).toBe("blocks");
  });

  it("writes amounts exactly", () => {
    expect(amountText(BigInt(1_500_000), 6)).toBe("1.5");
    expect(amountText(BigInt(100), 0)).toBe("100");
    expect(amountText(BigInt(2_000_000), 6)).toBe("2");
    expect(amountText(BigInt(1), 255)).toHaveLength(257);
  });

  it.each([
    [0.000_000_17, "0.00000017"],
    [0.000_000_171, "0.00000018"],
    [0.004, "0.0040"],
    [1.21, "1.3"],
    [123.4, "124"],
  ])("rounds %d up to %s", (amount, text) => {
    expect(amountToSend(amount)).toBe(text);
  });

  it("accepts more of it while withdrawing is expensive", () => {
    expect(judgeCoin(coin(1, 0.009), 0.002)).toBe("accepted");
    expect(judgeCoin(coin(1, 0.01), 0.002)).toBe("blocks");
  });

  it("knows only the fee rule on a network without a fixed limit", () => {
    expect(judgeCoin(coin(123_456, 0.001), 0)).toBe("blocks");
    expect(judgeCoin(coin(123_456, 0.001), 0.001)).toBe("accepted");
    expect(judgeCoin(coin(123_456, 0), 0)).toBe("accepted");
  });

  it("compares a priced token with 5 dollars or five fees", () => {
    expect(judgeToken(token(4.99), usd(1), 0)).toBe("accepted");
    expect(judgeToken(token(5), usd(1), 0)).toBe("blocks");
    expect(judgeToken(token(2), usd(3), 0)).toBe("blocks");
    expect(judgeToken(token(9), usd(1), 2)).toBe("accepted");
    expect(judgeToken(token(10), usd(1), 2)).toBe("blocks");
  });

  it("asks about a token without a price, however little there is", () => {
    expect(judgeToken(token(0.01), { kind: "none" }, 100)).toBe("confirm");
    expect(judgeToken(token(0), { kind: "none" }, 0)).toBe("accepted");
  });

  it("blocks while a price that should be there is missing", () => {
    expect(judgeToken(token(1), { kind: "unreadable" }, 0)).toBe("unreadable");
  });
});

describe("the price a token counts with", () => {
  const base = {
    usd: undefined,
    answered: true,
    covered: true,
    onOurList: true,
    isStablecoin: false,
  };

  it.each([
    ["the source's own", { ...base, usd: 3 }, usd(3)],
    [
      "one dollar for a dollar coin on our list",
      { ...base, isStablecoin: true, answered: false },
      usd(1),
    ],
    ["missing for one on our list", base, { kind: "unreadable" }],
    [
      "none for one on our list where the source has nothing",
      { ...base, covered: false },
      { kind: "none" },
    ],
    [
      "none for one the source does not know",
      { ...base, onOurList: false },
      { kind: "none" },
    ],
    [
      "missing when the source did not answer",
      { ...base, onOurList: false, answered: false },
      { kind: "unreadable" },
    ],
    [
      "never one dollar for somebody's own token",
      { ...base, onOurList: false, isStablecoin: true },
      { kind: "none" },
    ],
  ])("%s", (_, input, expected) => {
    expect(tokenPrice(input)).toEqual(expected);
  });
});
