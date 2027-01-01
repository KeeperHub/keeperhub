import { ethers } from "ethers";
import { describe, expect, it } from "vitest";
import {
  buildArgConditions,
  MAX_ARG_CONDITIONS,
} from "@/plugins/web3/steps/event-arg-condition-core";

const iface = new ethers.Interface([
  "event Transfer(address indexed from, address indexed to, uint256 value)",
  "event Signed(int256 delta, bool flag, bytes32 tag, string note, string indexed topic, uint256[] list)",
  "event Unnamed(address, uint256)",
]);
const transfer = iface.getEvent("Transfer") as ethers.EventFragment;
const signed = iface.getEvent("Signed") as ethers.EventFragment;
const unnamed = iface.getEvent("Unnamed") as ethers.EventFragment;

const ALICE = "0x1111111111111111111111111111111111111111";
const BOB = "0x2222222222222222222222222222222222222222";

function keepFor(raw: unknown, fragment: ethers.EventFragment = transfer) {
  const result = buildArgConditions(raw, fragment);
  if (!result.success) {
    throw new Error(result.error);
  }
  return result;
}

function errorFor(
  raw: unknown,
  fragment: ethers.EventFragment = transfer
): string {
  const result = buildArgConditions(raw, fragment);
  if (result.success) {
    throw new Error("expected a configuration error");
  }
  return result.error;
}

describe("buildArgConditions", () => {
  it.each([undefined, null, "", "   ", "[]", []])(
    "applies no filter for %j",
    (raw) => {
      const result = keepFor(raw);
      expect(result.keep).toBeNull();
      expect(result.applied).toEqual([]);
    }
  );

  it("keeps transfers at or above a threshold beyond 2^53", () => {
    const { keep, applied } = keepFor(
      '[{"arg": "value", "op": ">=", "value": "500000000000000000000"}]'
    );
    expect(applied).toEqual(["value >= 500000000000000000000"]);
    expect(
      keep?.({ from: ALICE, to: BOB, value: "500000000000000000000" })
    ).toBe(true);
    expect(
      keep?.({ from: ALICE, to: BOB, value: "500000000000000000001" })
    ).toBe(true);
    expect(
      keep?.({ from: ALICE, to: BOB, value: "499999999999999999999" })
    ).toBe(false);
  });

  it.each([
    ["==", "10", true],
    ["!=", "10", false],
    [">", "9", true],
    ["<", "11", true],
    ["<=", "9", false],
  ])("compares integers with %s %s", (op, value, expected) => {
    const { keep } = keepFor([{ arg: "value", op, value }]);
    expect(keep?.({ value: "10" })).toBe(expected);
  });

  it("accepts a whole number given as a JSON number", () => {
    const { keep } = keepFor([{ arg: "value", op: ">", value: 5 }]);
    expect(keep?.({ value: "6" })).toBe(true);
  });

  it("compares signed integers, including negatives", () => {
    const { keep } = keepFor([{ arg: "delta", op: "<", value: "-5" }], signed);
    expect(keep?.({ delta: "-6" })).toBe(true);
    expect(keep?.({ delta: "-5" })).toBe(false);
  });

  it("matches addresses regardless of letter case", () => {
    const { keep } = keepFor([
      {
        arg: "to",
        op: "==",
        value: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
      },
    ]);
    expect(keep?.({ to: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48" })).toBe(
      true
    );
    expect(keep?.({ to: BOB })).toBe(false);
  });

  it("requires every condition to match", () => {
    const { keep } = keepFor([
      { arg: "from", op: "!=", value: ALICE },
      { arg: "value", op: ">", value: "100" },
    ]);
    expect(keep?.({ from: BOB, value: "101" })).toBe(true);
    expect(keep?.({ from: ALICE, value: "101" })).toBe(false);
    expect(keep?.({ from: BOB, value: "100" })).toBe(false);
  });

  it("matches bools, bytes32 and strings by equality", () => {
    const tag = `0x${"ab".repeat(32)}`;
    const { keep } = keepFor(
      [
        { arg: "flag", op: "==", value: "true" },
        { arg: "tag", op: "==", value: tag.toUpperCase().replace("0X", "0x") },
        { arg: "note", op: "!=", value: "skip" },
      ],
      signed
    );
    expect(keep?.({ flag: true, tag, note: "keep" })).toBe(true);
    expect(keep?.({ flag: false, tag, note: "keep" })).toBe(false);
    expect(keep?.({ flag: true, tag, note: "skip" })).toBe(false);
  });

  it("addresses unnamed parameters by their argN key", () => {
    const { keep } = keepFor([{ arg: "arg1", op: ">", value: "1" }], unnamed);
    expect(keep?.({ arg0: ALICE, arg1: "2" })).toBe(true);
  });

  it("drops an event whose decoded value is missing or not comparable", () => {
    const { keep } = keepFor([{ arg: "value", op: ">=", value: "1" }]);
    expect(keep?.({})).toBe(false);
    expect(keep?.({ value: "not-a-number" })).toBe(false);
  });

  it.each([
    ["{", "must be valid JSON"],
    ['{"arg": "value"}', "must be a JSON array"],
    [42, "must be a JSON array"],
    [["value"], "must be an object with arg, op and value"],
    [[{ op: ">", value: "1" }], "needs an arg"],
    [[{ arg: "amount", op: ">", value: "1" }], 'no parameter named "amount"'],
    [[{ arg: "value", op: "=>", value: "1" }], 'op for "value" must be one of'],
    [[{ arg: "value", op: ">", value: "" }], '"value" needs a value'],
    [[{ arg: "value", op: ">", value: "1.5" }], "must be a whole number"],
    [[{ arg: "to", op: ">", value: BOB }], "only supports == and !="],
    [[{ arg: "to", op: "==", value: "bob" }], "must be a 0x address"],
  ])("refuses %j", (raw, message) => {
    const error = errorFor(raw);
    expect(error).toContain("Keep Events Where:");
    expect(error).toContain(message);
  });

  it("refuses types a condition cannot compare", () => {
    expect(
      errorFor([{ arg: "flag", op: "==", value: "yes" }], signed)
    ).toContain("must be true or false");
    expect(errorFor([{ arg: "tag", op: "==", value: "zz" }], signed)).toContain(
      "must be a 0x hex string"
    );
    expect(
      errorFor([{ arg: "topic", op: "==", value: "x" }], signed)
    ).toContain("Use Filter by Indexed Arguments");
    expect(errorFor([{ arg: "list", op: "==", value: "1" }], signed)).toContain(
      "cannot be used in a condition"
    );
  });

  it(`refuses more than ${MAX_ARG_CONDITIONS} conditions`, () => {
    const many = Array.from({ length: MAX_ARG_CONDITIONS + 1 }, () => ({
      arg: "value",
      op: ">",
      value: "1",
    }));
    expect(errorFor(many)).toContain(`at most ${MAX_ARG_CONDITIONS}`);
  });
});
