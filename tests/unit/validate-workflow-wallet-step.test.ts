import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { validateWorkflow } from "@/lib/mcp/validate-workflow";
import {
  actionNode,
  edge,
  makeWorkflow,
  triggerNode,
} from "./fixtures/validate-workflow";

const codesOf = async (workflow: Record<string, unknown>) => {
  const result = await validateWorkflow(
    makeWorkflow({
      nodes: [
        triggerNode(),
        actionNode("a1", { actionType: "Transfer Funds" }),
      ],
      edges: [edge("e1", "trigger-1", "a1")],
      ...workflow,
    })
  );
  return result.errors.map((error) => error.code);
};

describe("validateWorkflow - wallet step in a listed read workflow", () => {
  const CODE = "wallet-step-in-read-listing";

  it("reports it only when listed as read", async () => {
    expect(await codesOf({ isListed: true, workflowType: "read" })).toContain(
      CODE
    );
    expect(
      await codesOf({ isListed: false, workflowType: "read" })
    ).not.toContain(CODE);
    expect(
      await codesOf({ isListed: true, workflowType: "write" })
    ).not.toContain(CODE);
  });
});
