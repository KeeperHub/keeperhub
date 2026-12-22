import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db", () => ({ db: {} }));

const { mockRefusal } = vi.hoisted(() => ({ mockRefusal: vi.fn() }));
vi.mock("@/lib/rpc/engine/org/service", () => ({
  workflowCoverageRefusal: (...args: unknown[]) => mockRefusal(...args),
}));

import {
  collectDefinitionFailures,
  createGates,
  importGates,
  updateSaveGates,
} from "@/lib/workflow/definition-gates";

const NODES = [{ id: "n1", data: { type: "action", config: {} } }];
const GAP = {
  workflowId: "wf_1",
  workflowName: "Payout",
  nodeId: "n1",
  nodeLabel: "Transfer",
  chainId: 1,
  purpose: "write",
  code: "NOT_COVERED_UNDER_OWN_RPC_ONLY",
  message: "No RPC config covers this network.",
};

function coverageGate(
  gates: ReturnType<typeof createGates>
): (typeof gates)[number] | undefined {
  return gates.find((gate) => gate.gate === "rpcCoverage");
}

describe("rpc coverage save gate", () => {
  beforeEach(() => {
    mockRefusal.mockReset();
  });

  it("runs on create, import and update saves", () => {
    expect(
      coverageGate(
        createGates({
          nodes: NODES,
          sentNodes: NODES,
          edges: [],
          organizationId: "org_1",
          enabled: false,
          projectId: undefined,
          tagId: undefined,
          editorSession: true,
          name: "Payout",
        })
      )
    ).toMatchObject({ organizationId: "org_1", workflowName: "Payout" });
    expect(
      coverageGate(
        importGates({ nodes: NODES, edges: [], organizationId: "org_1" })
      )
    ).toBeDefined();
    expect(
      coverageGate(
        updateSaveGates({
          nodes: NODES,
          organizationId: "org_1",
          actionConfigOptions: {},
          workflow: { id: "wf_1", name: "Payout", storedNodes: [] },
        })
      )
    ).toMatchObject({ workflowId: "wf_1", previousNodes: [] });
  });

  it("refuses a save that leaves a step without a route, naming the step", async () => {
    mockRefusal.mockResolvedValue({
      ok: false,
      status: 409,
      code: "COVERAGE_GAPS",
      message: "Some steps would have no RPC endpoint to use.",
      gaps: [GAP],
    });
    const [refusal] = await collectDefinitionFailures([
      {
        gate: "rpcCoverage",
        nodes: NODES,
        organizationId: "org_1",
        workflowId: "wf_1",
        workflowName: "Payout",
        previousNodes: [],
      },
    ]);
    expect(mockRefusal).toHaveBeenCalledWith(
      "org_1",
      { id: "wf_1", name: "Payout", nodes: NODES },
      []
    );
    expect(refusal).toMatchObject({
      status: 409,
      body: { code: "COVERAGE_GAPS", gaps: [GAP] },
      issues: [{ path: "nodes.n1", code: GAP.code, message: GAP.message }],
    });
  });

  it("passes a covered save and skips one with no organization", async () => {
    mockRefusal.mockResolvedValue(null);
    expect(
      await collectDefinitionFailures([
        { gate: "rpcCoverage", nodes: NODES, organizationId: "org_1" },
        { gate: "rpcCoverage", nodes: NODES, organizationId: null },
      ])
    ).toEqual([]);
    expect(mockRefusal).toHaveBeenCalledTimes(1);
  });
});
