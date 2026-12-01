import { beforeEach, describe, expect, it, vi } from "vitest";
import { bundleStep } from "@/tests/utils/bundle-save-fixtures";

const mockSession = {
  user: { id: "user-dup-test", email: "test@example.com", name: "Test User" },
};

const sourceWorkflow = {
  id: "source-wf-1",
  userId: "other-user",
  name: "Source Workflow",
  description: "Has template refs",
  visibility: "public" as const,
  organizationId: "org-1",
  isAnonymous: false,
  nodes: [
    {
      id: "trigger-1",
      type: "trigger",
      position: { x: 0, y: 0 },
      data: {
        label: "Manual Trigger",
        type: "trigger",
        config: { triggerType: "Manual" },
        status: "idle",
      },
    },
    {
      id: "action-1",
      type: "action",
      position: { x: 0, y: 100 },
      data: {
        label: "Condition",
        type: "action",
        config: {
          actionType: "Condition",
          condition: "{{@trigger-1:Manual Trigger.value}} > 100",
        },
        status: "idle",
      },
    },
  ],
  edges: [{ id: "e1", source: "trigger-1", target: "action-1" }],
  createdAt: new Date(),
  updatedAt: new Date(),
};

const mockDbQuery = {
  workflows: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
  },
};

const mockDbDelete = vi.fn().mockResolvedValue(undefined);
const mockMemberLimit = vi.fn();
// Rows a plain awaited select returns, such as the save check's chains read.
const mockChainRows = vi.fn().mockResolvedValue([]);

vi.mock("@/lib/db", () => ({
  db: {
    query: mockDbQuery,
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        innerJoin: vi.fn(() => ({
          where: vi.fn(() => ({ limit: mockMemberLimit })),
        })),
        leftJoin: vi.fn(() => ({
          where: vi.fn(() => ({ limit: mockMemberLimit })),
        })),
        where: vi.fn(() =>
          Object.assign(mockChainRows(), { limit: mockMemberLimit })
        ),
      })),
    })),
    insert: vi.fn().mockReturnValue({
      values: vi.fn().mockImplementation((v: unknown) => ({
        returning: vi.fn().mockResolvedValue([
          {
            ...(v as object),
            id: "new-wf-id",
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        ]),
      })),
    }),
    delete: vi.fn().mockReturnValue({ where: mockDbDelete }),
  },
}));

vi.mock("@/lib/auth", () => ({
  auth: {
    api: {
      getSession: vi.fn().mockResolvedValue(mockSession),
    },
  },
}));

vi.mock("@/lib/middleware/org-context", () => ({
  getOrgContext: vi.fn().mockResolvedValue({
    organization: { id: "org-1" },
    isAnonymous: false,
  }),
}));

vi.mock("@/lib/features/route-guard", () => ({
  enforceWorkflowFeatures: vi.fn().mockResolvedValue({ blocked: false }),
  FEATURE_UPGRADE_REQUIRED_ERROR:
    "This workflow uses features that require a paid plan.",
}));

const workflowWithArrayConfig = {
  ...sourceWorkflow,
  id: "source-wf-array",
  nodes: [
    {
      id: "trigger-1",
      type: "trigger",
      position: { x: 0, y: 0 },
      data: {
        label: "Manual Trigger",
        type: "trigger",
        config: { triggerType: "Manual" },
        status: "idle",
      },
    },
    {
      id: "action-1",
      type: "action",
      position: { x: 0, y: 100 },
      data: {
        label: "Multi Input",
        type: "action",
        config: {
          actionType: "MultiInput",
          inputs: [
            "{{@trigger-1:Manual Trigger.value}}",
            "static value",
            "{{@trigger-1:Manual Trigger.other}}",
          ],
          nested: {
            refs: ["{{@trigger-1:Manual Trigger.nested}}"],
          },
        },
        status: "idle",
      },
    },
  ],
};

describe("Workflow duplicate API", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDbQuery.workflows.findFirst.mockResolvedValue(sourceWorkflow);
    mockDbQuery.workflows.findMany.mockResolvedValue([]);
    mockMemberLimit.mockResolvedValue([{ id: "member-1" }]);
  });

  it("refuses to copy another org's public workflow once that org is deactivated", async () => {
    mockDbQuery.workflows.findFirst.mockResolvedValue({
      ...sourceWorkflow,
      organizationId: "org-other",
      orgDeactivated: true,
    });
    const { POST } = await import(
      "@/app/api/workflows/[workflowId]/duplicate/route"
    );
    const response = await POST(
      new Request("http://localhost/api/workflows/source-wf-1/duplicate", {
        method: "POST",
      }),
      { params: Promise.resolve({ workflowId: "source-wf-1" }) }
    );

    expect(response.status).toBe(404);
  });

  it("duplicates workflow and remaps template references to new node IDs", async () => {
    const { POST } = await import(
      "@/app/api/workflows/[workflowId]/duplicate/route"
    );
    const request = new Request(
      "http://localhost/api/workflows/source-wf-1/duplicate",
      {
        method: "POST",
      }
    );
    const response = await POST(request, {
      params: Promise.resolve({ workflowId: "source-wf-1" }),
    });

    expect(response.status).toBe(200);
    const body = await response.json();

    const nodeIds = body.nodes.map((n: { id: string }) => n.id);
    expect(nodeIds).not.toContain("trigger-1");
    expect(nodeIds).not.toContain("action-1");

    const conditionNode = body.nodes.find(
      (n: { data?: { config?: { condition?: string } } }) =>
        n.data?.config?.condition
    );
    const condition = conditionNode?.data?.config?.condition as string;
    const triggerNode = body.nodes.find(
      (n: { data?: { type: string } }) => n.data?.type === "trigger"
    );
    expect(triggerNode).toBeDefined();
    expect(condition).toContain(triggerNode.id);
    expect(condition).not.toContain("trigger-1");

    expect(body.edges).toHaveLength(1);
    expect(nodeIds).toContain(body.edges[0].source);
    expect(nodeIds).toContain(body.edges[0].target);
  });

  // Pins the invariant the MCP deploy_template annotation rests on. That tool
  // is annotated destructiveHint: false on the grounds that a cloned workflow
  // is inert until a separate call arms it, which is true only because this
  // insert omits `enabled` and the column defaults false in lib/db/schema.ts.
  // Nothing else couples the two: if this route ever starts arming the clone,
  // the annotation silently becomes a promise that a deploy_template call is
  // safe to auto-approve when it can immediately start executing. Breaking
  // here is the loud version of that.
  it("blocks duplicating a paid node, including a malformed one, when the plan gate rejects it", async () => {
    const { enforceWorkflowFeatures } = await import(
      "@/lib/features/route-guard"
    );
    const blockedResponse = new Response(null, { status: 403 });
    vi.mocked(enforceWorkflowFeatures).mockResolvedValueOnce({
      blocked: true,
      response: blockedResponse as never,
      violations: [],
    });
    mockDbQuery.workflows.findFirst.mockResolvedValue({
      ...sourceWorkflow,
      nodes: [
        sourceWorkflow.nodes[0],
        {
          id: "action-1",
          type: "action",
          position: { x: 0, y: 100 },
          data: {
            label: "Code",
            type: "action",
            config: { actionType: ["code/run-code"], code: "return 1;" },
            status: "idle",
          },
        },
      ],
    });
    const { db } = await import("@/lib/db");
    const { POST } = await import(
      "@/app/api/workflows/[workflowId]/duplicate/route"
    );

    const response = await POST(
      new Request("http://localhost/api/workflows/source-wf-1/duplicate", {
        method: "POST",
      }),
      { params: Promise.resolve({ workflowId: "source-wf-1" }) }
    );

    expect(response.status).toBe(403);
    expect(vi.mocked(enforceWorkflowFeatures).mock.calls[0]?.[0]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ actionType: "code/run-code" }),
      ])
    );
    expect(db.insert).not.toHaveBeenCalled();
  });

  it("creates the clone disabled so deploy_template stays non-destructive", async () => {
    const { POST } = await import(
      "@/app/api/workflows/[workflowId]/duplicate/route"
    );
    const request = new Request(
      "http://localhost/api/workflows/source-wf-1/duplicate",
      { method: "POST" }
    );
    const response = await POST(request, {
      params: Promise.resolve({ workflowId: "source-wf-1" }),
    });

    expect(response.status).toBe(200);
    const body = await response.json();

    // The db mock echoes the inserted values straight back, so an absent key
    // here means the route never set it and the schema default (false) stands.
    expect(body.enabled).toBeUndefined();
  });

  it("remaps template references inside arrays in config", async () => {
    mockDbQuery.workflows.findFirst.mockResolvedValue(workflowWithArrayConfig);

    const { POST } = await import(
      "@/app/api/workflows/[workflowId]/duplicate/route"
    );
    const request = new Request(
      "http://localhost/api/workflows/source-wf-array/duplicate",
      { method: "POST" }
    );
    const response = await POST(request, {
      params: Promise.resolve({ workflowId: "source-wf-array" }),
    });

    expect(response.status).toBe(200);
    const body = await response.json();

    const triggerNode = body.nodes.find(
      (n: { data?: { type: string } }) => n.data?.type === "trigger"
    );
    const actionNode = body.nodes.find(
      (n: { data?: { label: string } }) => n.data?.label === "Multi Input"
    );

    expect(triggerNode).toBeDefined();
    expect(actionNode).toBeDefined();

    const { inputs, nested } = actionNode.data.config as {
      inputs: string[];
      nested: { refs: string[] };
    };

    expect(inputs[0]).toContain(triggerNode.id);
    expect(inputs[0]).not.toContain("trigger-1");
    expect(inputs[1]).toBe("static value");
    expect(inputs[2]).toContain(triggerNode.id);
    expect(inputs[2]).not.toContain("trigger-1");

    expect(nested.refs[0]).toContain(triggerNode.id);
    expect(nested.refs[0]).not.toContain("trigger-1");
  });
});

describe("Workflow duplicate API with a stray toggle value", () => {
  const TEMPLATE = "{{@trigger-1:Manual Trigger.flag}}";
  const withStray = (organizationId: string) => ({
    ...sourceWorkflow,
    organizationId,
    nodes: [
      sourceWorkflow.nodes[0],
      {
        id: "http-1",
        type: "action",
        position: { x: 0, y: 100 },
        data: {
          label: "Fetch",
          type: "action",
          config: {
            actionType: "HTTP Request",
            endpoint: "https://example.com",
            httpMethod: "GET",
            failOnError: TEMPLATE,
          },
          status: "idle",
        },
      },
    ],
  });

  async function duplicate(): Promise<Record<string, unknown>> {
    const { POST } = await import(
      "@/app/api/workflows/[workflowId]/duplicate/route"
    );
    const response = await POST(
      new Request("http://localhost/api/workflows/source-wf-1/duplicate", {
        method: "POST",
      }),
      { params: Promise.resolve({ workflowId: "source-wf-1" }) }
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    const http = body.nodes.find(
      (node: { data?: { config?: { actionType?: string } } }) =>
        node.data?.config?.actionType === "HTTP Request"
    );
    return http.data.config;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockDbQuery.workflows.findMany.mockResolvedValue([]);
    mockMemberLimit.mockResolvedValue([{ id: "member-1" }]);
  });

  it("unsets it in a copy of another organization's workflow", async () => {
    mockDbQuery.workflows.findFirst.mockResolvedValue(withStray("org-other"));
    const config = await duplicate();
    expect(config).not.toHaveProperty("failOnError");
    expect(config.endpoint).toBe("https://example.com");
  });

  it("keeps it in a copy within the same organization", async () => {
    mockDbQuery.workflows.findFirst.mockResolvedValue(withStray("org-1"));
    // Kept, with the reference remapped to the copy's node ids.
    const kept = (await duplicate()).failOnError;
    expect(kept).toMatch(/^\{\{@.+:Manual Trigger\.flag\}\}$/);
    expect(kept).not.toBe(TEMPLATE);
  });
});

describe("Workflow duplicate API with a bundle step", () => {
  const withBundle = {
    ...sourceWorkflow,
    organizationId: "org-other",
    nodes: [sourceWorkflow.nodes[0], bundleStep()],
    edges: [{ id: "e1", source: "trigger-1", target: "write-1" }],
  };

  async function duplicate(): Promise<Response> {
    const { POST } = await import(
      "@/app/api/workflows/[workflowId]/duplicate/route"
    );
    return POST(
      new Request("http://localhost/api/workflows/source-wf-1/duplicate", {
        method: "POST",
      }),
      { params: Promise.resolve({ workflowId: "source-wf-1" }) }
    );
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    // Bundles are offered only with a usable searcher key.
    vi.stubEnv("BUNDLE_SEARCHER_PRIVATE_KEY", `0x${"33".repeat(32)}`);
    mockDbQuery.workflows.findFirst.mockResolvedValue(withBundle);
    mockDbQuery.workflows.findMany.mockResolvedValue([]);
    mockMemberLimit.mockResolvedValue([{ id: "member-1" }]);
    mockChainRows.mockResolvedValue([]);
  });

  it("checks the copy's bundle step for the copy's organization, not as saved before", async () => {
    vi.stubEnv("BUNDLE_SEND_ROLLOUT", "orgs:org-other");
    const refused = await duplicate();
    expect(refused.status).toBe(422);
    const body = (await refused.json()) as { error: string; message: string };
    expect(body.error).toBe("INVALID_ACTION_CONFIG");
    // Names the step and why, and says nothing was copied.
    expect(body.message).toMatch(
      /^This workflow cannot be copied into your organization\. Invalid node\(s\): "Write": /
    );
    expect(body.message).toContain(
      "cannot run in your organization: bundles are not turned on for it yet."
    );
    // The copier cannot change the template's step, so no advice to.
    expect(body.message).not.toContain("Normal transaction");
    expect(body.message).toMatch(/Nothing was copied\.$/);
    const { db } = await import("@/lib/db");
    expect(db.insert).not.toHaveBeenCalled();

    vi.stubEnv("BUNDLE_SEND_ROLLOUT", "orgs:org-1");
    expect((await duplicate()).status).toBe(200);
  });

  it("copies a step whose network still lists one of its builders, and refuses one with none listed", async () => {
    vi.stubEnv("BUNDLE_SEND_ROLLOUT", "orgs:org-1");
    const onEthereum = (bundleBuilders: string[]) => {
      const step = bundleStep();
      const data = step.data as { config: Record<string, unknown> };
      return {
        ...withBundle,
        nodes: [
          sourceWorkflow.nodes[0],
          {
            ...step,
            data: {
              ...data,
              config: { ...data.config, network: "1", bundleBuilders },
            },
          },
        ],
      };
    };
    mockChainRows.mockResolvedValue([
      {
        chainId: 1,
        name: "Ethereum",
        builderRpcUrls: {
          flashbots: {
            url: "https://relay.flashbots.example",
            methods: ["bundle"],
          },
        },
      },
    ]);
    mockDbQuery.workflows.findFirst.mockResolvedValue(
      onEthereum(["flashbots", "titan"])
    );
    expect((await duplicate()).status).toBe(200);
    mockDbQuery.workflows.findFirst.mockResolvedValue(onEthereum(["titan"]));
    const refused = await duplicate();
    expect(refused.status).toBe(422);
    expect(JSON.stringify(await refused.json())).toContain(
      "lists none of its builders"
    );
  });
});

describe("Workflow duplicate API with a picked Web3 Connection", () => {
  const withSender = (organizationId: string) => ({
    ...sourceWorkflow,
    organizationId,
    nodes: [
      sourceWorkflow.nodes[0],
      {
        id: "write-1",
        type: "action",
        position: { x: 0, y: 100 },
        data: {
          label: "Write",
          type: "action",
          config: {
            actionType: "web3/write-contract",
            network: "1",
            web3Connection: "safe:safe-1",
          },
          status: "idle",
        },
      },
      {
        id: "aave-1",
        type: "action",
        position: { x: 0, y: 200 },
        data: {
          label: "Supply",
          type: "action",
          config: {
            actionType: "aave-v3/supply",
            network: "1",
            web3Connection: "eoa",
          },
          status: "idle",
        },
      },
      {
        id: "write-2",
        type: "action",
        position: { x: 0, y: 300 },
        data: {
          label: "Write EOA",
          type: "action",
          config: {
            actionType: "web3/write-contract",
            network: "1",
            web3Connection: "eoa",
          },
          status: "idle",
        },
      },
    ],
  });

  async function duplicateConfigs(): Promise<Record<string, unknown>[]> {
    const { POST } = await import(
      "@/app/api/workflows/[workflowId]/duplicate/route"
    );
    const response = await POST(
      new Request("http://localhost/api/workflows/source-wf-1/duplicate", {
        method: "POST",
      }),
      { params: Promise.resolve({ workflowId: "source-wf-1" }) }
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    return body.nodes
      .slice(1)
      .map(
        (node: { data: { config: Record<string, unknown> } }) =>
          node.data.config
      );
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockDbQuery.workflows.findMany.mockResolvedValue([]);
    mockMemberLimit.mockResolvedValue([{ id: "member-1" }]);
  });

  it("keeps it on Write Contract and drops it on Aave in a same-org copy", async () => {
    mockDbQuery.workflows.findFirst.mockResolvedValue(withSender("org-1"));
    const [write, aave, writeEoa] = await duplicateConfigs();
    expect(write.web3Connection).toBe("safe:safe-1");
    expect(aave).not.toHaveProperty("web3Connection");
    expect(writeEoa.web3Connection).toBe("eoa");
  });

  it("keeps a Safe and drops eoa in a copy into another organization", async () => {
    mockDbQuery.workflows.findFirst.mockResolvedValue(withSender("org-other"));
    const [write, aave, writeEoa] = await duplicateConfigs();
    // A Safe fails closed at run there instead of falling back to a sender.
    expect(write.web3Connection).toBe("safe:safe-1");
    expect(aave).not.toHaveProperty("web3Connection");
    expect(writeEoa).not.toHaveProperty("web3Connection");
    expect(writeEoa.actionType).toBe("web3/write-contract");
  });
});
