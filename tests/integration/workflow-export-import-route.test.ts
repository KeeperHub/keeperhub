import { NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SENDER_NOT_CHOSEN } from "@/lib/safe/sender-not-chosen";

// The nested-loop check loads the executor's loop reader, which is server-only.
vi.mock("server-only", () => ({}));

import { sanitizeWorkflowData } from "@/lib/workflow/editor/sanitize-nodes";
import {
  buildWorkflowExportV1,
  WORKFLOW_EXPORT_VERSION,
} from "@/lib/workflow/export-schema";
import type { WorkflowEdge, WorkflowNode } from "@/lib/workflow/store";
import {
  formatActionConfigValidationResponse,
  type WorkflowNodeForValidation,
} from "@/lib/workflow/validation/action-config";
import {
  bundleStep,
  NESTED_LOOP,
  NOT_TURNED_ON,
  nestedBundleWorkflow,
} from "@/tests/utils/bundle-save-fixtures";

const UNSUPPORTED_VERSION_REGEX = /Unsupported workflow export version/;
const SIGN_IN_TO_IMPORT_REGEX = /Sign in to import/;

const ownerId = "user-export-test";
const orgId = "org-export-test";

const sessionForOwner = {
  user: { id: ownerId, email: "owner@example.com", name: "Owner" },
};

const storedWorkflow = {
  id: "wf-export-1",
  userId: ownerId,
  organizationId: orgId,
  isAnonymous: false,
  name: "My Test Workflow",
  description: "exportable",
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
      position: { x: 200, y: 0 },
      data: {
        label: "Send Discord",
        type: "action",
        config: {
          actionType: "send-discord-message",
          integrationId: "secret-integration-uuid",
          integrationType: "discord",
          message: "hi",
        },
        status: "idle",
      },
    },
    // A leftover UI placeholder. The export must drop this and any edges
    // referencing it.
    {
      id: "add-1",
      type: "action",
      position: { x: 400, y: 0 },
      data: {
        label: "Add Step",
        type: "add",
        status: "idle",
      },
    },
  ],
  edges: [
    { id: "e1", source: "trigger-1", target: "action-1", type: "animated" },
    { id: "e2", source: "action-1", target: "add-1", type: "animated" },
  ],
  createdAt: new Date(),
  updatedAt: new Date(),
};

const validImportActionNode = {
  id: "action-1",
  type: "action",
  position: { x: 200, y: 0 },
  data: {
    label: "Send Webhook",
    type: "action",
    config: {
      actionType: "webhook/send-webhook",
      webhookUrl: "https://example.com/webhook",
      webhookMethod: "POST",
    },
    status: "idle",
  },
};

const paidRequestImportNode = {
  id: "action-2",
  type: "action",
  position: { x: 200, y: 0 },
  data: {
    label: "Paid Request",
    type: "action",
    config: {
      actionType: "web3/paid-request",
      url: "https://api.example.com/paid-endpoint",
      maxPriceUsdc: "0.25",
      expectedPayTo: "0x1111111111111111111111111111111111111111",
    },
    status: "idle",
  },
};

const insertedRows: Record<string, unknown>[] = [];

const mockDbQuery = {
  workflows: {
    findFirst: vi.fn(),
  },
};

const mockMemberLimit = vi.fn();
const mockIncrementCounter = vi.fn();
// The importing organization's Safes among those the steps name.
const mockOwnedSafes = vi.fn();
const isSafeWallets = (table: unknown): boolean =>
  (table as Record<symbol, unknown> | undefined)?.[
    Symbol.for("drizzle:Name")
  ] === "safe_wallets";

// The copy's first version; the real writer pulls in server-only modules.
const { mockRecordSnapshot } = vi.hoisted(() => ({
  mockRecordSnapshot: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/workflow/history", () => ({
  recordWorkflowSnapshot: mockRecordSnapshot,
}));

vi.mock("@/lib/db", () => ({
  db: {
    query: mockDbQuery,
    select: vi.fn(() => ({
      from: vi.fn((table: unknown) => ({
        innerJoin: vi.fn(() => {
          const joined = {
            where: vi.fn(() => ({ limit: mockMemberLimit })),
          };
          return { ...joined, innerJoin: vi.fn(() => joined) };
        }),
        where: vi.fn(() => ({
          limit: isSafeWallets(table) ? mockOwnedSafes : mockMemberLimit,
        })),
      })),
    })),
    insert: vi.fn().mockReturnValue({
      values: vi.fn().mockImplementation((v: Record<string, unknown>) => ({
        returning: vi.fn().mockImplementation(() => {
          const row = {
            ...v,
            createdAt: new Date(),
            updatedAt: new Date(),
          };
          insertedRows.push(row);
          return Promise.resolve([row]);
        }),
      })),
    }),
    // The route registers the imported schedule after the insert; a non-schedule
    // import takes the delete branch of syncWorkflowSchedule.
    delete: vi.fn(() => ({
      where: vi.fn().mockResolvedValue(undefined),
    })),
  },
}));

vi.mock("@/lib/db/integrations", () => ({
  validateWorkflowIntegrations: vi.fn().mockResolvedValue({ valid: true }),
}));

const { mockUsableIds } = vi.hoisted(() => ({
  mockUsableIds: vi.fn(),
}));
vi.mock("@/lib/integrations/authorization", () => ({
  filterUsableIntegrationIds: mockUsableIds,
}));

vi.mock("@/lib/features/route-guard", () => ({
  enforceWorkflowFeatures: vi.fn().mockResolvedValue({ blocked: false }),
  FEATURE_UPGRADE_REQUIRED_ERROR:
    "This workflow uses features that require a paid plan.",
}));

vi.mock("@/lib/auth", () => ({
  auth: {
    api: {
      getSession: vi.fn().mockResolvedValue(sessionForOwner),
    },
  },
}));

vi.mock("@/lib/middleware/auth-helpers", () => ({
  getDualAuthContext: vi.fn().mockResolvedValue({
    userId: ownerId,
    organizationId: orgId,
    authMethod: "session",
    apiKeyId: null,
    isAnonymous: false,
  }),
  auditFromAuth: vi.fn().mockReturnValue({ authMethod: "session" }),
  authFailureResponse: (
    failure: { error: string; code: string; status: number },
    _headers: Headers
  ) =>
    NextResponse.json(
      { error: failure.code, detail: failure.error, request_id: "test" },
      { status: failure.status }
    ),
  UNAUTHENTICATED_AUDIT: { authMethod: "unknown" },
}));

vi.mock("@/lib/middleware/org-context", () => ({
  getOrgContext: vi.fn().mockResolvedValue({
    organization: { id: orgId },
    isAnonymous: false,
  }),
}));

vi.mock("@/lib/metrics", () => ({
  getMetricsCollector: () => ({
    incrementCounter: mockIncrementCounter,
    recordHistogram: vi.fn(),
    setGauge: vi.fn(),
    recordError: vi.fn(),
  }),
}));

describe("GET /api/workflows/[workflowId]/download", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    insertedRows.length = 0;
    mockDbQuery.workflows.findFirst.mockResolvedValue(storedWorkflow);
    mockMemberLimit.mockResolvedValue([{ id: "member-1" }]);
  });

  it("returns a v1 JSON export attachment for the owner", async () => {
    const { GET } = await import(
      "@/app/api/workflows/[workflowId]/download/route"
    );

    const request = new Request(
      "http://localhost/api/workflows/wf-export-1/download"
    );
    const response = await GET(request, {
      params: Promise.resolve({ workflowId: "wf-export-1" }),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toContain("application/json");
    const disposition = response.headers.get("Content-Disposition") ?? "";
    expect(disposition).toContain("attachment");
    expect(disposition).toContain('filename="my-test-workflow.workflow.json"');
    expect(disposition).toContain(
      "filename*=UTF-8''my-test-workflow.workflow.json"
    );

    const body = await response.json();
    expect(body.version).toBe(WORKFLOW_EXPORT_VERSION);
    expect(body.workflow).toEqual({
      name: "My Test Workflow",
      description: "exportable",
    });

    // integrationId is stripped, integrationType is recorded as a binding.
    const action = body.nodes.find((n: { id: string }) => n.id === "action-1");
    expect(action.data.config.integrationId).toBeUndefined();
    expect(action.data.config.actionType).toBe("send-discord-message");
    expect(body.integrationBindings).toEqual([
      { nodeId: "action-1", integrationType: "discord" },
    ]);

    // "add" placeholder node and its edge are filtered out.
    expect(body.nodes.map((n: { id: string }) => n.id)).not.toContain("add-1");
    expect(body.edges.map((e: { id: string }) => e.id)).not.toContain("e2");

    expect(mockIncrementCounter).toHaveBeenCalledWith("workflow.exports.total");
  });

  it("does not increment the export counter on a 404", async () => {
    mockDbQuery.workflows.findFirst.mockResolvedValue({
      ...storedWorkflow,
      userId: "someone-else",
      organizationId: "other-org",
    });

    const { GET } = await import(
      "@/app/api/workflows/[workflowId]/download/route"
    );
    const request = new Request(
      "http://localhost/api/workflows/wf-export-1/download"
    );
    const response = await GET(request, {
      params: Promise.resolve({ workflowId: "wf-export-1" }),
    });

    expect(response.status).toBe(404);
    expect(mockIncrementCounter).not.toHaveBeenCalledWith(
      "workflow.exports.total"
    );
  });

  it("returns 404 when the caller does not own the workflow and is not in the org", async () => {
    mockDbQuery.workflows.findFirst.mockResolvedValue({
      ...storedWorkflow,
      userId: "someone-else",
      organizationId: "other-org",
    });

    const { GET } = await import(
      "@/app/api/workflows/[workflowId]/download/route"
    );
    const request = new Request(
      "http://localhost/api/workflows/wf-export-1/download"
    );
    const response = await GET(request, {
      params: Promise.resolve({ workflowId: "wf-export-1" }),
    });

    expect(response.status).toBe(404);
  });

  it("returns 401 when getDualAuthContext rejects the request", async () => {
    const { getDualAuthContext } = await import(
      "@/lib/middleware/auth-helpers"
    );
    vi.mocked(getDualAuthContext).mockResolvedValueOnce({
      error: "Unauthorized",
      code: "unauthorized",
      status: 401,
    });

    const { GET } = await import(
      "@/app/api/workflows/[workflowId]/download/route"
    );
    const request = new Request(
      "http://localhost/api/workflows/wf-export-1/download"
    );
    const response = await GET(request, {
      params: Promise.resolve({ workflowId: "wf-export-1" }),
    });

    expect(response.status).toBe(401);
  });
});

describe("POST /api/workflows/import", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    insertedRows.length = 0;
    mockDbQuery.workflows.findFirst.mockResolvedValue(storedWorkflow);
    mockMemberLimit.mockResolvedValue([{ id: "member-1" }]);
    mockOwnedSafes.mockResolvedValue([]);
  });

  it("leaves a step on a Safe not in this organization's wallets with no sender", async () => {
    const transferOn = (id: string, web3Connection: string) => ({
      id,
      type: "action",
      position: { x: 200, y: 0 },
      data: {
        label: `Pay from ${id}`,
        type: "action",
        config: {
          actionType: "web3/transfer-funds",
          network: "1",
          amount: "0.1",
          recipientAddress: "0x1111111111111111111111111111111111111111",
          web3Connection,
        },
        status: "idle",
      },
    });
    mockOwnedSafes.mockResolvedValue([{ id: "own-safe" }]);
    const exportPayload = buildWorkflowExportV1({
      name: "imported wf",
      description: null,
      nodes: [
        storedWorkflow.nodes[0] as unknown as WorkflowNode,
        transferOn("foreign", "safe:foreign-safe") as unknown as WorkflowNode,
        transferOn("own", "safe:own-safe") as unknown as WorkflowNode,
      ],
      edges: [],
    });

    const { POST } = await import("@/app/api/workflows/import/route");
    const response = await POST(
      new Request("http://localhost/api/workflows/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(exportPayload),
      })
    );

    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      stepsNeedingSender: Array<{ nodeId: string; label: string }>;
    };
    expect(body.stepsNeedingSender).toEqual([
      { nodeId: "foreign", label: "Pay from foreign" },
    ]);
    const stored = insertedRows[0].nodes as Array<{
      id: string;
      data: { config?: Record<string, unknown> };
    }>;
    const connection = (id: string): unknown =>
      stored.find((node) => node.id === id)?.data.config?.web3Connection;
    expect(connection("foreign")).toBe(SENDER_NOT_CHOSEN);
    expect(connection("own")).toBe("safe:own-safe");
    // Checked even when the export may come from this same organization.
    expect(mockOwnedSafes).toHaveBeenCalledWith(2);
    // Recorded as the import's first version, mark included.
    expect(mockRecordSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({
        workflowId: insertedRows[0].id,
        before: null,
        source: "create",
        after: expect.objectContaining({ nodes: stored }),
      })
    );
  });

  it("drops a protocol step's foreign Safe instead of marking it", async () => {
    const target = "0x6B175474E89094C44Da98b954EedeAC495271d0F";
    const exportPayload = buildWorkflowExportV1({
      name: "imported wf",
      description: null,
      nodes: [
        storedWorkflow.nodes[0] as unknown as WorkflowNode,
        {
          id: "supply",
          type: "action",
          position: { x: 200, y: 0 },
          data: {
            label: "Supply USDC",
            type: "action",
            config: {
              actionType: "aave-v3/supply",
              network: "1",
              asset: target,
              amount: "1",
              onBehalfOf: target,
              web3Connection: "safe:foreign-safe",
            },
            status: "idle",
          },
        } as unknown as WorkflowNode,
      ],
      edges: [],
    });

    const { POST } = await import("@/app/api/workflows/import/route");
    const response = await POST(
      new Request("http://localhost/api/workflows/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(exportPayload),
      })
    );

    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      stepsNeedingSender: Array<{ nodeId: string; label: string }>;
    };
    expect(body.stepsNeedingSender).toEqual([]);
    const stored = insertedRows[0].nodes as Array<{
      id: string;
      data: { config?: Record<string, unknown> };
    }>;
    const supply = stored.find((node) => node.id === "supply");
    expect(supply?.data.config).not.toHaveProperty("web3Connection");
    expect(mockOwnedSafes).not.toHaveBeenCalled();
  });

  it("creates a new workflow row owned by the caller", async () => {
    const exportPayload = buildWorkflowExportV1({
      name: "imported wf",
      description: "imported description",
      nodes: [
        storedWorkflow.nodes[0] as unknown as WorkflowNode,
        validImportActionNode as unknown as WorkflowNode,
      ],
      edges: storedWorkflow.edges.slice(0, 1) as WorkflowEdge[],
    });

    const { POST } = await import("@/app/api/workflows/import/route");
    const request = new Request("http://localhost/api/workflows/import", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(exportPayload),
    });
    const response = await POST(request);

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.userId).toBe(ownerId);
    expect(body.organizationId).toBe(orgId);
    expect(body.name).toBe("imported wf");
    expect(body.integrationBindings).toEqual(exportPayload.integrationBindings);

    expect(insertedRows).toHaveLength(1);
    expect(insertedRows[0].userId).toBe(ownerId);
    expect(insertedRows[0].organizationId).toBe(orgId);

    expect(mockIncrementCounter).toHaveBeenCalledWith("workflow.imports.total");
  });

  it("imports a workflow with a Paid Request step, its payee cleared", async () => {
    const exportPayload = buildWorkflowExportV1({
      name: "paid request import",
      description: null,
      nodes: [
        storedWorkflow.nodes[0] as unknown as WorkflowNode,
        paidRequestImportNode as unknown as WorkflowNode,
      ],
      edges: storedWorkflow.edges.slice(0, 1) as WorkflowEdge[],
    });

    const { POST } = await import("@/app/api/workflows/import/route");
    const request = new Request("http://localhost/api/workflows/import", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(exportPayload),
    });
    const response = await POST(request);

    // The payee is required, but the import itself clears it, so the
    // import must save with the field unset rather than answer 422.
    expect(response.status).toBe(200);
    expect(insertedRows).toHaveLength(1);
    const nodes = insertedRows[0].nodes as {
      id: string;
      data: { config: Record<string, unknown> };
    }[];
    const paidRequest = nodes.find((n) => n.id === "action-2");
    expect(paidRequest?.data.config.expectedPayTo).toBeUndefined();
    expect(paidRequest?.data.config.url).toBe(
      "https://api.example.com/paid-endpoint"
    );
    expect(paidRequest?.data.config.maxPriceUsdc).toBe("0.25");
  });

  it("marks a Safe not in the importer's wallets and drops eoa, so no step falls back to another sender", async () => {
    const target = "0x6B175474E89094C44Da98b954EedeAC495271d0F";
    const writeNode = {
      id: "action-2",
      type: "action",
      position: { x: 400, y: 0 },
      data: {
        label: "Write",
        type: "action",
        config: {
          actionType: "web3/write-contract",
          network: "1",
          contractAddress: target,
          abi: JSON.stringify([
            {
              inputs: [],
              name: "run",
              outputs: [],
              stateMutability: "nonpayable",
              type: "function",
            },
          ]),
          abiFunction: "run",
          web3Connection: "safe:safe-1",
        },
        status: "idle",
      },
    };
    const exportPayload = buildWorkflowExportV1({
      name: "sender import",
      description: null,
      nodes: [
        storedWorkflow.nodes[0],
        writeNode,
        {
          ...writeNode,
          id: "action-3",
          data: {
            ...writeNode.data,
            config: {
              actionType: "aave-v3/supply",
              network: "1",
              asset: target,
              amount: "1",
              onBehalfOf: target,
              web3Connection: "eoa",
            },
          },
        },
        {
          ...writeNode,
          id: "action-4",
          data: {
            ...writeNode.data,
            config: { ...writeNode.data.config, web3Connection: "eoa" },
          },
        },
      ] as WorkflowNode[],
      edges: [],
    });
    // The export file itself keeps every value; the import decides what each becomes.
    expect(exportPayload.nodes[1].data.config).toHaveProperty(
      "web3Connection",
      "safe:safe-1"
    );

    const { POST } = await import("@/app/api/workflows/import/route");
    const response = await POST(
      new Request("http://localhost/api/workflows/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(exportPayload),
      })
    );

    expect(response.status).toBe(200);
    const nodes = insertedRows[0].nodes as {
      data: { config: Record<string, unknown> };
    }[];
    expect(nodes[1].data.config.actionType).toBe("web3/write-contract");
    expect(nodes[1].data.config.web3Connection).toBe(SENDER_NOT_CHOSEN);
    // Aave never reads it, so it is dropped as on save.
    expect(nodes[2].data.config).not.toHaveProperty("web3Connection");
    expect(nodes[3].data.config.actionType).toBe("web3/write-contract");
    expect(nodes[3].data.config).not.toHaveProperty("web3Connection");
  });

  it("rejects invalid action configs before importing workflow", async () => {
    const exportPayload = buildWorkflowExportV1({
      name: "invalid import",
      description: null,
      nodes: [
        storedWorkflow.nodes[0],
        {
          ...validImportActionNode,
          data: {
            ...validImportActionNode.data,
            config: {
              actionType: "discord/send-message",
              Message: "hello",
            },
          },
        },
      ] as WorkflowNode[],
      edges: storedWorkflow.edges.slice(0, 1) as WorkflowEdge[],
    });

    const { POST } = await import("@/app/api/workflows/import/route");
    const request = new Request("http://localhost/api/workflows/import", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(exportPayload),
    });
    const response = await POST(request);

    expect(response.status).toBe(422);
    const body = await response.json();
    expect(body.error).toBe("INVALID_ACTION_CONFIG");
    expect(insertedRows).toHaveLength(0);
    expect(mockIncrementCounter).not.toHaveBeenCalledWith(
      "workflow.imports.total"
    );
  });

  it("rejects an unsupported version", async () => {
    const exportPayload = buildWorkflowExportV1({
      name: "x",
      description: null,
      nodes: storedWorkflow.nodes.filter(
        (n) => n.data.type !== "add"
      ) as WorkflowNode[],
      edges: [],
    });

    const tampered = { ...exportPayload, version: 99 };

    const { POST } = await import("@/app/api/workflows/import/route");
    const request = new Request("http://localhost/api/workflows/import", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(tampered),
    });
    const response = await POST(request);

    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error).toMatch(UNSUPPORTED_VERSION_REGEX);
    expect(insertedRows).toHaveLength(0);
  });

  it("rejects a body that is not a JSON object", async () => {
    const { POST } = await import("@/app/api/workflows/import/route");
    const request = new Request("http://localhost/api/workflows/import", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify("not an object"),
    });
    const response = await POST(request);

    expect(response.status).toBe(400);
    expect(insertedRows).toHaveLength(0);
  });

  it("rejects a payload whose integrationBindings reference unknown nodes", async () => {
    const exportPayload = buildWorkflowExportV1({
      name: "x",
      description: null,
      nodes: storedWorkflow.nodes.filter(
        (n) => n.data.type !== "add"
      ) as WorkflowNode[],
      edges: [],
    });

    const tampered = {
      ...exportPayload,
      integrationBindings: [
        { nodeId: "ghost-node", integrationType: "discord" },
      ],
    };

    const { POST } = await import("@/app/api/workflows/import/route");
    const request = new Request("http://localhost/api/workflows/import", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(tampered),
    });
    const response = await POST(request);

    expect(response.status).toBe(400);
    expect(insertedRows).toHaveLength(0);
    expect(mockIncrementCounter).not.toHaveBeenCalledWith(
      "workflow.imports.total"
    );
  });

  it("rejects a payload that fails strict schema validation", async () => {
    const malformed = {
      version: WORKFLOW_EXPORT_VERSION,
      exportedAt: new Date().toISOString(),
      workflow: { name: "x" },
      // nodes/edges/integrationBindings missing entirely
    };

    const { POST } = await import("@/app/api/workflows/import/route");
    const request = new Request("http://localhost/api/workflows/import", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(malformed),
    });
    const response = await POST(request);

    expect(response.status).toBe(400);
    expect(insertedRows).toHaveLength(0);
  });

  it("returns 403 for an anonymous session", async () => {
    const { auth } = await import("@/lib/auth");
    vi.mocked(auth.api.getSession).mockResolvedValueOnce({
      user: { id: ownerId, email: "temp-abc@http://anon", name: "Anonymous" },
    } as Awaited<ReturnType<typeof auth.api.getSession>>);

    const exportPayload = buildWorkflowExportV1({
      name: "x",
      description: null,
      nodes: storedWorkflow.nodes.filter(
        (n) => n.data.type !== "add"
      ) as WorkflowNode[],
      edges: [],
    });

    const { POST } = await import("@/app/api/workflows/import/route");
    const request = new Request("http://localhost/api/workflows/import", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(exportPayload),
    });
    const response = await POST(request);

    expect(response.status).toBe(403);
    const body = await response.json();
    expect(body.error).toMatch(SIGN_IN_TO_IMPORT_REGEX);
    expect(insertedRows).toHaveLength(0);
    expect(mockIncrementCounter).not.toHaveBeenCalledWith(
      "workflow.imports.total"
    );
  });

  it("returns 401 when getDualAuthContext yields no userId", async () => {
    const { getDualAuthContext } = await import(
      "@/lib/middleware/auth-helpers"
    );
    vi.mocked(getDualAuthContext).mockResolvedValueOnce({
      userId: null,
      organizationId: null,
      authMethod: "session",
      apiKeyId: null,
      isAnonymous: false,
    });

    const exportPayload = buildWorkflowExportV1({
      name: "x",
      description: null,
      nodes: storedWorkflow.nodes.filter(
        (n) => n.data.type !== "add"
      ) as WorkflowNode[],
      edges: [],
    });

    const { POST } = await import("@/app/api/workflows/import/route");
    const request = new Request("http://localhost/api/workflows/import", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(exportPayload),
    });
    const response = await POST(request);

    expect(response.status).toBe(401);
    expect(insertedRows).toHaveLength(0);
  });
});

describe("import: connection ids", () => {
  const connectedNode = (id: string, integrationId: string): WorkflowNode =>
    ({
      id,
      type: "action",
      position: { x: 200, y: 0 },
      data: {
        label: id,
        type: "action",
        config: {
          actionType: "webhook/send-webhook",
          webhookUrl: "https://example.com/webhook",
          webhookMethod: "POST",
          integrationId,
        },
      },
    }) as unknown as WorkflowNode;

  const triggerNode = storedWorkflow.nodes[0] as unknown as WorkflowNode;

  const importFile = async (
    payload: unknown
  ): Promise<{ status: number; body: Record<string, unknown> }> => {
    const { POST } = await import("@/app/api/workflows/import/route");
    const response = await POST(
      new Request("http://localhost/api/workflows/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      })
    );
    return { status: response.status, body: await response.json() };
  };

  const insertedConfig = (id: string): Record<string, unknown> => {
    const nodes = insertedRows[0].nodes as {
      id: string;
      data: { config: Record<string, unknown> };
    }[];
    return nodes.find((n) => n.id === id)?.data.config ?? {};
  };

  beforeEach(() => {
    vi.clearAllMocks();
    insertedRows.length = 0;
    mockMemberLimit.mockResolvedValue([{ id: "member-1" }]);
    mockOwnedSafes.mockResolvedValue([]);
  });

  it("keeps an own-organization id from a file that kept its ids", async () => {
    mockUsableIds.mockResolvedValue(new Set(["int-own"]));
    const file = buildWorkflowExportV1(
      {
        name: "kept",
        description: null,
        nodes: [triggerNode, connectedNode("send", "int-own")],
        edges: [],
      },
      { keepConnectionIds: true }
    );

    const { status, body } = await importFile(file);

    expect(status).toBe(200);
    expect(mockUsableIds).toHaveBeenCalledWith(["int-own"], {
      organizationId: orgId,
    });
    expect(insertedConfig("send").integrationId).toBe("int-own");
    expect(body.stepsNeedingConnection).toBe(0);
  });

  it("drops a foreign id and reports the step", async () => {
    mockUsableIds.mockResolvedValue(new Set(["int-own"]));
    const file = buildWorkflowExportV1(
      {
        name: "kept",
        description: null,
        nodes: [
          triggerNode,
          connectedNode("mine", "int-own"),
          connectedNode("theirs", "int-foreign"),
        ],
        edges: [],
      },
      { keepConnectionIds: true }
    );

    const { status, body } = await importFile(file);

    expect(status).toBe(200);
    expect(insertedConfig("mine").integrationId).toBe("int-own");
    expect(insertedConfig("theirs").integrationId).toBeUndefined();
    expect(body.stepsNeedingConnection).toBe(1);
  });

  it("imports a file with an unknown marker as stripped", async () => {
    for (const marker of ["future-mode", null]) {
      insertedRows.length = 0;
      mockUsableIds.mockClear();
      const file = {
        ...buildWorkflowExportV1({
          name: "unknown marker",
          description: null,
          nodes: [triggerNode, connectedNode("send", "int-own")],
          edges: [],
        }),
        connectionIds: marker,
      };
      (file.nodes[1].data.config as Record<string, unknown>).integrationId =
        "int-own";

      const { status, body } = await importFile(file);

      expect(status).toBe(200);
      expect(mockUsableIds).not.toHaveBeenCalled();
      expect(insertedConfig("send").integrationId).toBeUndefined();
      expect("stepsNeedingConnection" in body).toBe(false);
    }
  });

  it("treats a stripped file as today and never checks connections", async () => {
    const file = buildWorkflowExportV1({
      name: "stripped",
      description: null,
      nodes: [triggerNode, connectedNode("send", "int-own")],
      edges: [],
    });
    // A hand-edited id in a file without the marker is not trusted.
    (file.nodes[1].data.config as Record<string, unknown>).integrationId =
      "int-own";

    const { status, body } = await importFile(file);

    expect(status).toBe(200);
    expect(mockUsableIds).not.toHaveBeenCalled();
    expect(insertedConfig("send").integrationId).toBeUndefined();
    expect("stepsNeedingConnection" in body).toBe(false);
  });
});

describe("download: connection ids", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDbQuery.workflows.findFirst.mockResolvedValue(storedWorkflow);
    mockMemberLimit.mockResolvedValue([{ id: "member-1" }]);
  });

  const download = async (query: string): Promise<Record<string, unknown>> => {
    const { GET } = await import(
      "@/app/api/workflows/[workflowId]/download/route"
    );
    const response = await GET(
      new Request(
        `http://localhost/api/workflows/wf-export-1/download${query}`
      ),
      { params: Promise.resolve({ workflowId: "wf-export-1" }) }
    );
    return response.json();
  };

  it("keeps ids and marks the file with keepConnectionIds=true", async () => {
    const body = (await download("?keepConnectionIds=true")) as {
      connectionIds?: string;
      nodes: { id: string; data: { config: Record<string, unknown> } }[];
    };
    expect(body.connectionIds).toBe("kept");
    expect(
      body.nodes.find((n) => n.id === "action-1")?.data.config.integrationId
    ).toBe("secret-integration-uuid");
  });

  it("strips ids and adds no marker by default or for any other value", async () => {
    for (const query of [
      "",
      "?keepConnectionIds=false",
      "?keepConnectionIds=1",
    ]) {
      const body = await download(query);
      expect("connectionIds" in body).toBe(false);
      expect(JSON.stringify(body)).not.toContain("secret-integration-uuid");
    }
  });
});

describe("import: Send as Bundle checks and run states", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    // Bundles are offered only with a usable searcher key.
    vi.stubEnv("BUNDLE_SEARCHER_PRIVATE_KEY", `0x${"33".repeat(32)}`);
    insertedRows.length = 0;
    mockMemberLimit.mockResolvedValue([{ id: "member-1" }]);
  });

  async function importPayload(payload: unknown): Promise<Response> {
    const { POST } = await import("@/app/api/workflows/import/route");
    return POST(
      new Request("http://localhost/api/workflows/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      })
    );
  }

  const exportOf = (
    nodes: Record<string, unknown>[],
    edges: Record<string, unknown>[] = []
  ) =>
    buildWorkflowExportV1({
      name: "bundle wf",
      description: null,
      nodes: nodes as unknown as WorkflowNode[],
      edges: edges as unknown as WorkflowEdge[],
    });

  it("checks the rollout for the importing organization, and the edges", async () => {
    vi.stubEnv("BUNDLE_SEND_ROLLOUT", `orgs:${orgId}`);
    expect((await importPayload(exportOf([bundleStep()]))).status).toBe(200);

    const { nodes, edges } = nestedBundleWorkflow();
    const nested = await importPayload(exportOf(nodes, edges));
    expect(nested.status).toBe(422);
    expect(JSON.stringify(await nested.json())).toContain(NESTED_LOOP);

    vi.stubEnv("BUNDLE_SEND_ROLLOUT", "orgs:someone-else");
    const outside = await importPayload(exportOf([bundleStep()]));
    expect(outside.status).toBe(422);
    expect(JSON.stringify(await outside.json())).toContain(NOT_TURNED_ON);
  });

  it("answers a refused bundle import with the validator's own body", async () => {
    vi.stubEnv("BUNDLE_SEND_ROLLOUT", `orgs:${orgId}`);
    const { nodes, edges } = nestedBundleWorkflow();
    const sanitized = sanitizeWorkflowData(nodes, edges);
    const { validateWorkflowNodesForSave } = await import(
      "@/lib/workflow/validation/save"
    );
    const expected = formatActionConfigValidationResponse(
      await validateWorkflowNodesForSave(
        sanitized.nodes as WorkflowNodeForValidation[],
        {
          keepLegacy: true,
          organizationId: orgId,
          edges: sanitized.edges,
          fromImport: true,
        }
      )
    );
    const response = await importPayload(exportOf(nodes, edges));
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual(expected);
  });

  it("exports no run state, and imports a file that still carries one", async () => {
    const shown = {
      ...validImportActionNode,
      data: { ...validImportActionNode.data, status: "not-included" },
    };
    const exported = exportOf([shown]);
    expect("status" in exported.nodes[0].data).toBe(false);
    expect((await importPayload(exported)).status).toBe(200);

    // A file exported before run states were stripped.
    const older = {
      ...exported,
      nodes: [{ ...exported.nodes[0], data: shown.data }],
    };
    expect((await importPayload(older)).status).toBe(200);
    const saved = insertedRows.at(-1)?.nodes as {
      data: { status?: string };
    }[];
    expect(saved[0].data.status).toBe("idle");
  });
});
