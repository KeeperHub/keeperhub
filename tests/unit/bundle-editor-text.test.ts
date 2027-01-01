import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { transformPluginAction } from "@/lib/action-schemas/builder";
import { preparePinDataForWorkflow } from "@/lib/mcp/prepare-test-pin-data";
import { bundleTipsText } from "@/lib/web3/bundles/editor-text";
import { bundleLoopRefusal } from "@/lib/web3/bundles/loop-rule";
import { readInteger, readNameList } from "@/lib/web3/bundles/settings";
import {
  notIncludedReasonText,
  STEP_OUTCOME_TEXT,
  stepOutcomeOf,
  stepOutcomeTitle,
} from "@/lib/workflow/executor/run-outcome-keys";
import { canvasNodeStatus } from "@/lib/workflow/store";
import { validateWorkflowActionConfigs } from "@/lib/workflow/validation/action-config";
import { getIntegration } from "@/plugins/registry";

describe("bundleTipsText", () => {
  const text = (over: Partial<Parameters<typeof bundleTipsText>[0]>): string =>
    bundleTipsText({
      blocks: 3,
      increasePercent: 20,
      priorityFeeGwei: "3",
      maxFeeGwei: "",
      ...over,
    });

  it("lists what each block offers", () => {
    expect(text({})).toBe("3, then 3.6, then 4.32 gwei.");
    expect(text({ blocks: 2, priorityFeeGwei: 5 })).toBe("5, then 6 gwei.");
  });

  it("says when nothing rises", () => {
    expect(text({ increasePercent: 0 })).toBe(
      "Every block gets the same offer."
    );
    expect(text({ blocks: 1 })).toBe(
      "Only one block, so there is no later offer to raise."
    );
  });

  it("gives the rule when Priority Fee is empty or a template", () => {
    for (const priorityFeeGwei of ["", undefined, "{{@n:N.tip}}"]) {
      expect(text({ priorityFeeGwei })).toBe(
        "Each later block offers 20% more, up to the network's tip limit."
      );
    }
    expect(text({ priorityFeeGwei: "", tipLimitGwei: 50 })).toBe(
      "Each later block offers 20% more, up to the network's tip limit of 50 gwei."
    );
  });

  it("stops at Max Fee, or at the highest fee a step can use", () => {
    expect(text({ priorityFeeGwei: "5", maxFeeGwei: "6.5" })).toBe(
      "5, then 6, then 6.5 gwei. Max Fee stops it there. Max Fee also covers the network fee, so the tip paid can be lower."
    );
    expect(text({ increasePercent: 100, priorityFeeGwei: "4000" })).toBe(
      "4000, then 8000, then 10000 gwei. That is the highest fee a step can use."
    );
  });

  it("stops at the network's tip limit, as the step plans them", () => {
    expect(
      text({ increasePercent: 100, priorityFeeGwei: "1", tipLimitGwei: 3 })
    ).toBe(
      "1, then 2, then 3 gwei. It stops at the network's tip limit of 3 gwei."
    );
    expect(text({ priorityFeeGwei: "8", tipLimitGwei: 5 })).toBe(
      "8, then 8, then 8 gwei. It does not rise, because Priority Fee is above the network's tip limit of 5 gwei."
    );
    expect(text({ priorityFeeGwei: "5", tipLimitGwei: 5 })).toContain(
      "It stops at the network's tip limit of 5 gwei."
    );
  });
});

describe("the shared readers", () => {
  it("reads whole numbers in range only", () => {
    expect(readInteger("3", { min: 1, max: 5 })).toBe(3);
    expect(readInteger(5, { min: 1, max: 5 })).toBe(5);
    for (const value of ["0", "6", "2.5", "x", "", " ", -1, 1.5]) {
      expect(readInteger(value, { min: 1, max: 5 }), String(value)).toBe(
        undefined
      );
    }
  });

  it("reads a name list trimmed, each once, no templates; empty means all", () => {
    expect(readNameList([" titan", "titan", "quasar"], 16)).toEqual([
      "titan",
      "quasar",
    ]);
    expect(readNameList('["titan"]', 16)).toEqual(["titan"]);
    expect(readNameList([], 16)).toBeUndefined();
    for (const bad of ["titan", [""], [1], ["{{@n:N.name}}"], ["a", "b"]]) {
      expect(readNameList(bad, 1), JSON.stringify(bad)).toBeNull();
    }
  });

  it("takes names shaped as operators label builders: lowercase, digits and hyphens, up to 32", () => {
    const longest = `a${"b".repeat(31)}`;
    expect(readNameList([longest, "9titan", "my-builder-2"], 16)).toEqual([
      longest,
      "9titan",
      "my-builder-2",
    ]);
    for (const bad of [
      `${longest}c`,
      "Titan",
      "x".repeat(100_000),
      "-lead",
      "two words",
      "a.b",
      "bad\u202e",
      "<b>",
    ]) {
      expect(readNameList([bad], 16), bad.slice(0, 20)).toBeNull();
    }
  });
});

describe("bundleLoopRefusal", () => {
  it("allows the top level and one For Each, not a nested one", () => {
    expect(bundleLoopRefusal(0)).toBeUndefined();
    expect(bundleLoopRefusal(1)).toBeUndefined();
    expect(bundleLoopRefusal(2)).toContain("inside another For Each");
  });
});

describe("step outcomes in run views", () => {
  const WRITE = "web3/write-contract";
  const step = (output: unknown, nodeType = WRITE, status = "success") => ({
    nodeId: "write",
    nodeType,
    status,
    output,
  });
  const missed = {
    route: "bundle",
    included: false,
    notIncludedReason: "not-checked",
  };

  it("reads a Write Contract step as the finalizer does", () => {
    expect(stepOutcomeOf(step(missed))).toBe("not-included");
    expect(stepOutcomeOf(step({ route: "skipped-in-flight" }))).toBe(
      "skipped-in-flight"
    );
    expect(stepOutcomeOf(step({ route: "bundle", included: true }))).toBe(
      undefined
    );
    expect(stepOutcomeOf(step(null))).toBeUndefined();
    expect(stepOutcomeOf(step(missed, WRITE, "error"))).toBeUndefined();
  });

  it("ignores the same keys on any other step, such as a webhook body", () => {
    for (const nodeType of ["Webhook", "Code", "web3/batch-write-contract"]) {
      expect(stepOutcomeOf(step(missed, nodeType))).toBeUndefined();
      expect(
        stepOutcomeOf(step({ route: "skipped-in-flight" }, nodeType))
      ).toBeUndefined();
    }
  });

  it("shows a missed step whose run re-settled as landed late", () => {
    const late = { status: "success", transactionHashes: [] };
    expect(stepOutcomeOf(step(missed), late)).toBe("landed-late");
    const mined = {
      status: "error",
      transactionHashes: [{ nodeId: "write", receiptStatus: "success" }],
    };
    expect(stepOutcomeOf(step(missed), mined)).toBe("landed-late");
    // A loop's other iteration, or another step, does not count.
    const other = {
      status: "not_landed",
      transactionHashes: [
        { nodeId: "write", iterationIndex: 1 },
        { nodeId: "other" },
      ],
    };
    expect(stepOutcomeOf({ ...step(missed), iterationIndex: 0 }, other)).toBe(
      "not-included"
    );
    expect(stepOutcomeOf({ ...step(missed), iterationIndex: 1 }, other)).toBe(
      "landed-late"
    );
    // A run that failed later keeps the miss.
    expect(
      stepOutcomeOf(step(missed), { status: "error", transactionHashes: [] })
    ).toBe("not-included");
  });

  it("shows a late landing that reverted as reverted, not landed", () => {
    const reverted = {
      status: "error",
      transactionHashes: [
        { nodeId: "write", iterationIndex: 0, receiptStatus: "reverted" },
      ],
    };
    expect(
      stepOutcomeOf({ ...step(missed), iterationIndex: 0 }, reverted)
    ).toBe("landed-late-reverted");
    // Another iteration's reverted landing leaves this one's miss.
    expect(
      stepOutcomeOf({ ...step(missed), iterationIndex: 1 }, reverted)
    ).toBe("not-included");
    // Two steps landed late in one run, one reverted: each shows its own.
    const mixed = {
      status: "error",
      transactionHashes: [
        { nodeId: "a", receiptStatus: "success" },
        { nodeId: "b", receiptStatus: "reverted" },
      ],
    };
    expect(stepOutcomeOf({ ...step(missed), nodeId: "a" }, mixed)).toBe(
      "landed-late"
    );
    expect(stepOutcomeOf({ ...step(missed), nodeId: "b" }, mixed)).toBe(
      "landed-late-reverted"
    );
    expect(
      canvasNodeStatus({ status: "success", outcome: "landed-late-reverted" })
    ).toBe("landed-late-reverted");
    expect(stepOutcomeTitle("landed-late-reverted")).toBe(
      "Reverted late: this step's bundle was not seen in its target blocks; its transaction was mined later, reverted, and still paid gas."
    );
  });

  it("builds every view's title from one map", () => {
    expect(stepOutcomeTitle("not-included", "Why.", undefined, "More.")).toBe(
      `${STEP_OUTCOME_TEXT["not-included"].label}: ${STEP_OUTCOME_TEXT["not-included"].sentence} Why. More.`
    );
  });

  it("says each reason in plain words", () => {
    expect(notIncludedReasonText({ notIncludedReason: "not-checked" })).toBe(
      "It could not be checked yet, and it may still land within about a day."
    );
    expect(
      notIncludedReasonText({ notIncludedReason: "not-picked" })
    ).toContain("no gas was paid");
    expect(notIncludedReasonText({ notIncludedReason: "other" })).toBe(
      undefined
    );
  });

  it("never draws a missed or skipped step green on the canvas", () => {
    expect(
      canvasNodeStatus({ status: "success", outcome: "not-included" })
    ).toBe("not-included");
    expect(
      canvasNodeStatus({ status: "success", outcome: "skipped-in-flight" })
    ).toBe("skipped");
    expect(
      canvasNodeStatus({ status: "success", outcome: "landed-late" })
    ).toBe("landed-late");
    expect(canvasNodeStatus({ status: "success" })).toBe("success");
    expect(canvasNodeStatus({ status: "cancelled" })).toBe("idle");
  });
});

describe("the Block builders field (multi-select)", () => {
  const action = getIntegration("web3")?.actions.find(
    (entry) => entry.slug === "write-contract"
  );

  it("is an array of names in both MCP schemas", () => {
    if (!(action && getIntegration("web3"))) {
      throw new Error("Write Contract not registered");
    }
    const plugin = getIntegration("web3");
    const schema = transformPluginAction(
      plugin as NonNullable<typeof plugin>,
      action
    );
    expect(schema.optionalFields.bundleBuilders).toMatch(
      /^array of strings \(up to 16 names, duplicates are dropped, no templates\) - Block builders/
    );
    const [pin] = preparePinDataForWorkflow([
      {
        id: "n",
        type: "action",
        data: { type: "action", config: { actionType: "web3/write-contract" } },
      },
    ]);
    expect(pin.pinSchema.properties.bundleBuilders).toMatchObject({
      type: "array",
      items: { type: "string" },
      maxItems: 16,
    });
    // Duplicates are dropped, not refused.
    expect(pin.pinSchema.properties.bundleBuilders).not.toHaveProperty(
      "uniqueItems"
    );
  });

  it("leaves the Block builders value to the Send as check, so it gets one issue", () => {
    const issues = validateWorkflowActionConfigs([
      {
        id: "n",
        data: {
          type: "action",
          config: {
            actionType: "web3/write-contract",
            network: "1",
            sendMode: "bundle",
            contractAddress: "0x000000000000000000000000000000000000dEaD",
            abi: '[{"type":"function","name":"run","inputs":[],"outputs":[],"stateMutability":"nonpayable"}]',
            abiFunction: "run",
            bundleBuilders: ["{{@n:N.name}}"],
            bundleBlocks: "{{@n:N.blocks}}",
          },
        },
      },
    ]).issues.filter((issue) => issue.field?.startsWith("bundle"));
    expect(issues).toEqual([]);
  });
});

describe("very small tips", () => {
  it.each([
    ["0.000000001", "0.000000001, then 0.000000001, then 0.000000001 gwei."],
    ["0.0000001", "0.0000001, then 0.00000012, then 0.000000144 gwei."],
    ["0.05", "0.05, then 0.06, then 0.072 gwei."],
  ])("%s is written out, never as 1e-9", (priorityFeeGwei, says) => {
    expect(
      bundleTipsText({
        blocks: 3,
        increasePercent: 20,
        priorityFeeGwei,
        maxFeeGwei: "",
      })
    ).toBe(says);
  });
});
