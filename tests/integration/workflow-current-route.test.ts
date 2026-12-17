import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  mockGetSession,
  mockGetOrgContext,
  mockValidateWorkflowIntegrations,
  mockSelect,
  mockCoverageResponse,
  mockUpdate,
  mockInsert,
} = vi.hoisted(() => ({
  mockCoverageResponse: vi.fn(),
  mockGetSession: vi.fn(),
  mockGetOrgContext: vi.fn(),
  mockValidateWorkflowIntegrations: vi.fn(),
  mockSelect: vi.fn(),
  mockUpdate: vi.fn(),
  mockInsert: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({
  auth: {
    api: {
      getSession: mockGetSession,
    },
  },
}));

vi.mock("@/lib/db", () => ({
  db: {
    select: mockSelect,
    update: mockUpdate,
    insert: mockInsert,
  },
}));

vi.mock("@/lib/db/schema", () => ({
  workflows: {
    id: "id",
    name: "name",
    userId: "user_id",
    updatedAt: "updated_at",
  },
}));

vi.mock("@/lib/db/integrations", () => ({
  validateWorkflowIntegrations: mockValidateWorkflowIntegrations,
}));

vi.mock("@/lib/features/route-guard", () => ({
  enforceWorkflowFeatures: vi.fn().mockResolvedValue({ blocked: false }),
  FEATURE_UPGRADE_REQUIRED_ERROR:
    "This workflow uses features that require a paid plan.",
}));

vi.mock("@/lib/rpc/engine/org/http", () => ({
  workflowCoverageResponse: mockCoverageResponse,
}));
// The draft keeps its own coverage check above; the save gates load the service.
vi.mock("@/lib/rpc/engine/org/service", () => ({
  workflowCoverageRefusal: () => Promise.resolve(null),
}));

vi.mock("@/lib/middleware/org-context", () => ({
  getOrgContext: mockGetOrgContext,
}));

vi.mock("@/lib/logging", () => ({
  ErrorCategory: { DATABASE: "DATABASE" },
  logSystemError: vi.fn(),
}));

import { NextResponse } from "next/server";
import { POST } from "@/app/api/workflows/current/route";
import { db } from "@/lib/db";

vi.mock("server-only", () => ({}));
// The draft save asks for the caller's role before it writes. Stubbed because
// this file's schema mock carries only the workflow tables.
vi.mock("@/lib/security/org-role", () => ({
  getOrgRole: () => Promise.resolve("owner"),
}));

// Policy has its own suites, including one against a real database. Here it
// must not stand between the request and the behaviour under test.
vi.mock("@/lib/policy/control-plane", () => ({
  enforceControlPlane: async () => null,
  decideControlPlane: async () => ({ blocked: false, reason: "unmanaged" }),
}));

function request(nodes: unknown[]): Request {
  return new Request("http://localhost:3000/api/workflows/current", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ nodes, edges: [] }),
  });
}

describe("POST /api/workflows/current action config validation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetSession.mockResolvedValue({
      user: { id: "user-123", email: "user@example.com" },
    });
    mockGetOrgContext.mockResolvedValue({
      organization: { id: "org-123" },
    });
    mockValidateWorkflowIntegrations.mockResolvedValue({ valid: true });
    mockCoverageResponse.mockResolvedValue(null);
  });

  it("refuses an autosave that would leave a step without an RPC route", async () => {
    const storedNodes = [{ id: "old" }];
    mockSelect.mockReturnValue({
      from: () => ({
        where: () => ({
          limit: () =>
            Promise.resolve([{ id: "wf-current", nodes: storedNodes }]),
        }),
      }),
    });
    mockCoverageResponse.mockResolvedValue(
      NextResponse.json({ error: "not covered" }, { status: 409 })
    );

    const response = await POST(request([]));

    expect(response.status).toBe(409);
    expect(mockCoverageResponse).toHaveBeenCalledWith(
      "org-123",
      expect.objectContaining({ id: "wf-current", nodes: [] }),
      storedNodes
    );
    expect(db.update).not.toHaveBeenCalled();
  });

  it("rejects invalid action config before autosaving current workflow", async () => {
    // The stored draft is read first: its unchanged nodes are let through.
    mockSelect.mockReturnValueOnce({
      from: () => ({ where: () => ({ limit: () => Promise.resolve([]) }) }),
    });
    const response = await POST(
      request([
        {
          id: "node-1",
          type: "action",
          data: {
            type: "action",
            config: {
              actionType: "discord/send-message",
              Message: "hello",
            },
          },
        },
      ])
    );

    const body = await response.json();

    expect(response.status).toBe(422);
    expect(body.error).toBe("INVALID_ACTION_CONFIG");
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(mockInsert).not.toHaveBeenCalled();
  });

  it("validates integration ownership after sanitizer moves misplaced config fields", async () => {
    mockValidateWorkflowIntegrations.mockResolvedValue({
      valid: false,
      invalidIds: ["foreign-integration"],
    });

    const response = await POST(
      request([
        {
          id: "node-1",
          type: "action",
          data: {
            type: "action",
            actionType: "discord/send-message",
            integrationId: "foreign-integration",
            discordMessage: "hello",
          },
        },
      ])
    );

    expect(response.status).toBe(403);
    expect(mockValidateWorkflowIntegrations).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          data: expect.objectContaining({
            config: expect.objectContaining({
              integrationId: "foreign-integration",
            }),
          }),
        }),
      ],
      "org-123"
    );
    expect(mockSelect).not.toHaveBeenCalled();
  });

  it("rejects with 409 when there is no active org", async () => {
    mockGetOrgContext.mockResolvedValue({ organization: null });

    const response = await POST(
      request([
        {
          id: "node-1",
          type: "action",
          data: {
            type: "action",
            config: {
              actionType: "discord/send-message",
              integrationId: "foreign-integration",
              discordMessage: "hello",
            },
          },
        },
      ])
    );

    expect(response.status).toBe(409);
    expect(mockValidateWorkflowIntegrations).not.toHaveBeenCalled();
  });
});

describe("POST /api/workflows/current Web3 Connection", () => {
  const TARGET = "0x6B175474E89094C44Da98b954EedeAC495271d0F";
  const mockValues = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetSession.mockResolvedValue({
      user: { id: "user-123", email: "user@example.com" },
    });
    mockGetOrgContext.mockResolvedValue({
      organization: { id: "org-123" },
    });
    mockValidateWorkflowIntegrations.mockResolvedValue({ valid: true });
    // No current workflow yet, so the route inserts one.
    mockSelect.mockReturnValue({
      from: () => ({ where: () => ({ limit: () => Promise.resolve([]) }) }),
    });
    mockValues.mockImplementation((row: Record<string, unknown>) => ({
      returning: () => Promise.resolve([{ id: "wf-1", ...row }]),
    }));
    vi.mocked(db.insert).mockReturnValue({
      values: mockValues,
    } as unknown as ReturnType<typeof db.insert>);
  });

  function step(config: Record<string, unknown>): Record<string, unknown> {
    return {
      id: "node-1",
      type: "action",
      data: { type: "action", config },
    };
  }

  function storedConfig(): Record<string, unknown> {
    const { nodes } = mockValues.mock.calls[0][0] as {
      nodes: { data: { config: Record<string, unknown> } }[];
    };
    return nodes[0].data.config;
  }

  it("keeps one picked on a Write Contract step", async () => {
    const response = await POST(
      request([
        step({
          actionType: "web3/write-contract",
          network: "1",
          contractAddress: TARGET,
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
        }),
      ])
    );
    expect(response.status).toBe(200);
    expect(storedConfig().web3Connection).toBe("safe:safe-1");
  });

  it("refuses needs-sender, which only a copy or an import writes", async () => {
    const response = await POST(
      request([
        step({
          actionType: "web3/write-contract",
          network: "1",
          contractAddress: TARGET,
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
          web3Connection: "needs-sender",
        }),
      ])
    );
    expect(response.status).toBe(422);
    const body = (await response.json()) as { invalidFields: unknown[] };
    expect(body.invalidFields).toEqual([
      expect.objectContaining({
        field: "web3Connection",
        received: "needs-sender",
      }),
    ]);
    expect(mockValues).not.toHaveBeenCalled();
  });

  const AAVE = {
    actionType: "aave-v3/supply",
    network: "1",
    asset: TARGET,
    amount: "1",
    onBehalfOf: TARGET,
  };

  it("drops a new one on an Aave step, which would ignore it", async () => {
    // Only an editor session reaches this route, so it is stripped, not refused.
    const response = await POST(
      request([step({ ...AAVE, web3Connection: "safe:safe-1" })])
    );
    expect(response.status).toBe(200);
    expect(storedConfig()).not.toHaveProperty("web3Connection");
  });

  it("drops a stale eoa the editor still holds on an Aave step, not refuses it", async () => {
    const response = await POST(
      request([step({ ...AAVE, web3Connection: "eoa" })])
    );
    expect(response.status).toBe(200);
    expect(storedConfig()).toEqual(AAVE);
  });

  it("drops one the stored draft already holds on an Aave step", async () => {
    const mockSet = vi.fn((row: Record<string, unknown>) => ({
      where: () => ({
        returning: () => Promise.resolve([{ id: "wf-1", ...row }]),
      }),
    }));
    mockSelect.mockReturnValue({
      from: () => ({
        where: () => ({
          limit: () =>
            Promise.resolve([
              {
                id: "wf-1",
                nodes: [step({ ...AAVE, web3Connection: "safe:safe-1" })],
              },
            ]),
        }),
      }),
    });
    vi.mocked(db.update).mockReturnValue({
      set: mockSet,
    } as unknown as ReturnType<typeof db.update>);

    const response = await POST(
      request([step({ ...AAVE, web3Connection: "safe:safe-1" })])
    );
    expect(response.status).toBe(200);
    const { nodes } = mockSet.mock.calls[0][0] as {
      nodes: { data: { config: Record<string, unknown> } }[];
    };
    expect(nodes[0].data.config).not.toHaveProperty("web3Connection");
  });
});
