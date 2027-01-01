import { describe, expect, it } from "vitest";
import { findActionById, isFieldGroup } from "@/plugins/registry";
import "@/plugins/web3";

/** The form as its parts: each title (or line) with the keys below it. */
function parts(actionType: string): [string, string[]][] {
  const out: [string, string[]][] = [["", []]];
  for (const entry of findActionById(actionType)?.configFields ?? []) {
    if (entry.section) {
      out.push([entry.section === "line" ? "line" : entry.section.title, []]);
    }
    out.at(-1)?.[1].push(isFieldGroup(entry) ? entry.label : entry.key);
  }
  return out;
}

const SEND_AS = ["sendMode"];
const BUNDLE = [
  "bundleBlocks",
  "bundleTipIncreasePercent",
  "bundleBuilders",
  "notBefore",
  "sendAheadBlocks",
  "bundleFallback",
];

describe("the parts of the five write steps", () => {
  it.each([
    [
      "web3/transfer-funds",
      "What to send",
      ["amount", "recipientAddress"],
      SEND_AS,
      ["Advanced"],
    ],
    [
      "web3/transfer-token",
      "What to send",
      ["tokenConfig", "amount", "recipientAddress"],
      SEND_AS,
      ["Advanced"],
    ],
    [
      "web3/approve-token",
      "What to approve",
      ["tokenConfig", "spenderAddress", "amount"],
      SEND_AS,
      ["Advanced"],
    ],
    [
      "web3/write-contract",
      "What to call",
      ["contractAddress", "abi", "abiFunction", "ethValue", "functionArgs"],
      [...SEND_AS, ...BUNDLE],
      ["failOnError", "Advanced"],
    ],
    [
      "web3/batch-write-contract",
      "What to call",
      ["calls", "isolateCallFailures"],
      SEND_AS,
      ["failOnError", "Advanced"],
    ],
  ])(
    "%s: Network, %s, How to send it, then the rest",
    (action, title, what, how, rest) => {
      expect(parts(action)).toEqual([
        ["", ["network"]],
        [title, what],
        ["How to send it", how],
        ["line", rest],
      ]);
    }
  );
});
