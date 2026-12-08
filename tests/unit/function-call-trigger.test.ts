import { ethers } from "ethers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { validateWorkflow } from "@/lib/mcp/validate-workflow";
import { deserializeTriggerInput } from "@/lib/utils";
import { resolveFunctionCallTrigger } from "@/lib/workflow/function-call-trigger";
import type { WorkflowNode } from "@/lib/workflow/store";
import { WorkflowTriggerEnum } from "@/lib/workflow/store";
import { validateWorkflowActionConfigs } from "@/lib/workflow/validation/action-config";

vi.mock("server-only", () => ({}));

vi.mock("@/lib/internal-service-auth", () => ({
  authenticateInternalService: () => ({
    authenticated: true,
    service: "scheduler" as const,
  }),
}));

type Row = Record<string, unknown>;

const rows = vi.hoisted(() => ({
  workflows: [] as Row[],
  chains: [] as Row[],
}));

vi.mock("@/lib/db", async () => {
  const schema =
    await vi.importActual<typeof import("@/lib/db/schema")>("@/lib/db/schema");
  return {
    db: {
      select: () => ({
        from: (table: unknown) => ({
          where: () =>
            Promise.resolve(
              table === schema.chains ? rows.chains : rows.workflows
            ),
        }),
      }),
    },
  };
});

const { GET: callWorkflowsGET } = await import(
  "@/app/api/internal/call-workflows/route"
);

const CONTRACT = "0x6B175474E89094C44Da98b954EedeAC495271d0F";
const ABI = [
  {
    type: "function",
    name: "transfer",
    stateMutability: "nonpayable",
    inputs: [
      { name: "to", type: "address" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [{ name: "", type: "bool" }],
  },
  {
    type: "function",
    name: "mint",
    stateMutability: "nonpayable",
    inputs: [{ name: "amount", type: "uint256" }],
    outputs: [],
  },
  {
    type: "function",
    name: "mint",
    stateMutability: "nonpayable",
    inputs: [
      { name: "to", type: "address" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [],
  },
];

function config(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    triggerType: WorkflowTriggerEnum.FUNCTION_CALL,
    network: "1",
    contractAddress: CONTRACT,
    contractABI: JSON.stringify(ABI),
    functionName: "transfer",
    ...overrides,
  };
}

function triggerNode(triggerConfig: Record<string, unknown>): WorkflowNode {
  return {
    id: "trigger-1",
    type: "trigger",
    position: { x: 0, y: 0 },
    data: { label: "Trigger", type: "trigger", config: triggerConfig },
  };
}

describe("resolveFunctionCallTrigger", () => {
  it("resolves the selector, lowercases the address and parses filters", () => {
    const { spec, issues } = resolveFunctionCallTrigger(
      config({ functionArgs: '["", "100"]' })
    );
    expect(issues).toEqual([]);
    expect(spec).toEqual({
      network: "1",
      contractAddress: CONTRACT.toLowerCase(),
      selector: ethers.id("transfer(address,uint256)").slice(0, 10),
      functionAbi: ABI[0],
      argFilters: ["", "100"],
    });
  });

  it("resolves an overload by its full signature", () => {
    const { spec } = resolveFunctionCallTrigger(
      config({ functionName: "mint(address,uint256)" })
    );
    expect(spec?.selector).toBe(
      ethers.id("mint(address,uint256)").slice(0, 10)
    );
  });

  it("treats all-empty filters as no filter", () => {
    expect(
      resolveFunctionCallTrigger(config({ functionArgs: '["", ""]' })).spec
        ?.argFilters
    ).toBeNull();
  });

  it("marks empty fields as missing, so a draft can still save", () => {
    const { spec, issues } = resolveFunctionCallTrigger({
      triggerType: WorkflowTriggerEnum.FUNCTION_CALL,
    });
    expect(spec).toBeNull();
    expect(issues.map((issue) => [issue.field, issue.missing])).toEqual([
      ["network", true],
      ["contractAddress", true],
      ["contractABI", true],
    ]);
  });

  it("reports values the dispatcher could never match on", () => {
    const fields = (overrides: Record<string, unknown>): string[] =>
      resolveFunctionCallTrigger(config(overrides)).issues.map(
        (issue) => `${issue.field}:${issue.missing}`
      );
    expect(fields({ contractAddress: "{{@n:Node.address}}" })).toEqual([
      "contractAddress:false",
    ]);
    expect(fields({ functionName: "mint" })).toEqual(["functionName:false"]);
    expect(fields({ functionName: "burn" })).toEqual(["functionName:false"]);
    expect(fields({ contractABI: "{}" })).toEqual(["contractABI:false"]);
    expect(fields({ functionArgs: "not json" })).toEqual([
      "functionArgs:false",
    ]);
    expect(fields({ functionArgs: '["a","b","c"]' })).toEqual([
      "functionArgs:false",
    ]);
    expect(fields({ scope: "any" })).toEqual(["scope:false"]);
    expect(fields({ scope: "direct" })).toEqual([]);
  });
});

describe("Function Call trigger validation", () => {
  it("save refuses an invalid value but not a missing one", () => {
    const draft = validateWorkflowActionConfigs([
      triggerNode(config({ contractABI: "", functionName: "" })),
    ]);
    expect(draft.issues).toEqual([]);

    const invalid = validateWorkflowActionConfigs([
      triggerNode(config({ functionName: "burn" })),
    ]);
    expect(invalid.issues).toMatchObject([
      {
        code: "INVALID_FIELD_VALUE",
        path: "nodes[0].data.config.functionName",
        field: "functionName",
      },
    ]);
  });

  it("validate_workflow reports missing and invalid fields, and a chain with no WebSocket", () => {
    const result = validateWorkflow(
      {
        id: "wf",
        nodes: [triggerNode(config({ functionName: "", network: "8453" }))],
        edges: [],
        inputSchema: null,
        outputMapping: null,
        isListed: false,
        workflowType: "read",
      },
      { chainWebsockets: new Map([[8453, null]]) }
    );
    expect(result.errors.map((issue) => issue.code)).toEqual(
      expect.arrayContaining([
        "trigger-missing-function-name",
        "trigger-chain-has-no-websocket",
      ])
    );
  });
});

describe("GET /api/internal/call-workflows", () => {
  beforeEach(() => {
    rows.chains = [
      { chainId: 1, chainType: "evm", name: "Ethereum" },
      { chainId: 101, chainType: "solana", name: "Solana" },
    ];
    rows.workflows = [
      { id: "ok", config: config() },
      { id: "incomplete", config: config({ functionName: "" }) },
      { id: "unknown-chain", config: config({ network: "8453" }) },
    ].map(({ id, config: triggerConfig }) => ({
      id,
      name: id,
      userId: "user-1",
      organizationId: "org-1",
      enabled: true,
      nodes: [triggerNode(triggerConfig)],
    }));
  });

  it("returns resolved Function Call workflows on enabled EVM chains", async () => {
    const response = await callWorkflowsGET(
      new Request("http://localhost/api/internal/call-workflows?active=true")
    );
    const body = (await response.json()) as {
      workflows: { id: string; call: { selector: string } }[];
      networks: Record<string, unknown>;
    };
    expect(body.workflows.map((workflow) => workflow.id)).toEqual(["ok"]);
    expect(body.workflows[0].call.selector).toBe(
      ethers.id("transfer(address,uint256)").slice(0, 10)
    );
    expect(Object.keys(body.networks)).toEqual(["1"]);
  });
});

describe("deserializeTriggerInput for Function Call", () => {
  it("unwraps args at the top level and in every match", () => {
    const args = {
      to: { value: CONTRACT, type: "address" },
      amount: { value: "5", type: "uint256" },
    };
    const data = deserializeTriggerInput(WorkflowTriggerEnum.FUNCTION_CALL, {
      functionName: "transfer",
      args,
      matches: [{ functionName: "transfer", args }],
    });
    expect(data.args).toEqual({ to: CONTRACT, amount: BigInt(5) });
    expect((data.matches as { args: unknown }[])[0].args).toEqual({
      to: CONTRACT,
      amount: BigInt(5),
    });
  });
});
