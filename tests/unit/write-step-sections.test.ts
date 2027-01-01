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

describe("the parts of the five write steps", () => {
  it.each([
    ["web3/transfer-funds", "What to send"],
    ["web3/transfer-token", "What to send"],
    ["web3/approve-token", "What to approve"],
    ["web3/write-contract", "What to call"],
    ["web3/batch-write-contract", "What to call"],
  ])("%s: Network, %s, How to send it, then the rest", (action, first) => {
    const found = parts(action);
    expect(found.map(([title]) => title)).toEqual([
      "",
      first,
      "How to send it",
      "line",
    ]);
    expect(found[0][1]).toContain("network");
    expect(found[1][1]).not.toContain("sendMode");
    expect(found[2][1][0]).toBe("sendMode");
    expect(found[3][1].at(-1)).toBe("Advanced");
  });
});
